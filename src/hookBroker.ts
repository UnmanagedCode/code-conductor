// Per-instance answerer for the tool-hook http callbacks, plus the JSON
// response helpers. It reaches the Instance only through what it is constructed
// with, keeping the dependency arrow one-way. The response bodies per event are
// tabled in docs/protocol/subprocess.md.
//
// On a conductor it also answers the read-nudge tools (src/conductorReadNudge.ts)
// — with NO permission decision, because an explicit `allow` skips the CLI's own
// permission flow, plan mode included. Neither those tools nor the tool-result
// nudge tools (src/toolResultNudges.ts) reach the redirect.
//
// Every answer carrying `additionalContext` is reported through `onHookContext`,
// so the user sees what the model was given (src/hookContext.ts).

import type { Response } from 'express';
import type { RedirectDecision } from './systems/toolRedirect.ts';
import type { ConductorReadNudge } from './conductorReadNudge.ts';
import { isToolResultNudgeTool, type PendingToolNudges } from './toolResultNudges.ts';

interface PreToolUseOutput {
  hookEventName: 'PreToolUse';
  permissionDecision?: string;
  additionalContext?: string;
  permissionDecisionReason?: string;
  // The rewritten tool input. Returned ALONGSIDE the allow, in one response:
  // the CLI runs the tool with this input in place of the worker's own.
  updatedInput?: Record<string, unknown>;
}

function hookResponseBody(
  decision: 'allow' | 'deny',
  reason?: string,
  updatedInput?: Record<string, unknown>,
): { hookSpecificOutput: PreToolUseOutput } {
  const out: { hookSpecificOutput: PreToolUseOutput } = {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision },
  };
  if (reason) out.hookSpecificOutput.permissionDecisionReason = reason;
  if (updatedInput) out.hookSpecificOutput.updatedInput = updatedInput;
  return out;
}

function respondAllow(res: Response, updatedInput?: Record<string, unknown>): void {
  if (!res || res.headersSent) return;
  res.status(200).json(hookResponseBody('allow', undefined, updatedInput));
}

function respondDeny(res: Response, reason: string): void {
  if (!res || res.headersSent) return;
  res.status(200).json(hookResponseBody('deny', reason));
}

// The worker-tools entry's answer (`?policy=worker-tools`, src/settings.ts):
// a deny carrying `reason`, or `{}` for no decision. NEVER `allow`: an explicit
// allow skips the CLI's own permission flow, plan mode included, and this entry
// sits beside the others on every call.
export function workerToolsHookBody(reason: string | null): { hookSpecificOutput: PreToolUseOutput } | Record<string, never> {
  return reason ? hookResponseBody('deny', reason) : {};
}

export interface HookEnvelope {
  hook_event_name?: unknown;
  tool_use_id?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  // Present only on a call made inside a subagent.
  agent_id?: unknown;
}

// What the broker needs from a redirected session, and nothing more. Satisfied
// structurally by SessionRedirect (src/systems/toolRedirect.ts), so the broker
// does not import the Systems layer's machinery to answer a hook.
export interface HookRedirector {
  preToolUse(toolName: string, toolInput: Record<string, unknown>): Promise<RedirectDecision>;
  // The note to attach to the tool result, or null for none.
  postToolUse(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown): Promise<string | null>;
}

// One context answer, as reported to onHookContext.
export interface HookContextAnswer {
  hookEvent: 'PreToolUse' | 'PostToolUse';
  toolUseId: string | null;
  toolName: string | null;
  text: string;
}

export interface HookBrokerOptions {
  // The session's redirection policy, or null for a local project. A GETTER
  // because it is attached after the Instance is constructed and dropped when
  // the session ends.
  getRedirect: () => HookRedirector | null;
  // A conductor's run counter; absent on every other instance.
  readNudge?: ConductorReadNudge | null;
  // Called once per answer carrying `additionalContext`, AFTER the hook is
  // answered, so a throw here cannot turn into a deny.
  onHookContext?: (c: HookContextAnswer) => void;
  // The session's queued tool-result nudges, taken by toolUseId.
  toolNudges?: PendingToolNudges | null;
}

export class HookBroker {
  private readonly _getRedirect: () => HookRedirector | null;
  private readonly _readNudge: ConductorReadNudge | null;
  private readonly _onHookContext: ((c: HookContextAnswer) => void) | null;
  private readonly _toolNudges: PendingToolNudges | null;

  constructor({ getRedirect, readNudge = null, onHookContext, toolNudges = null }: HookBrokerOptions) {
    if (typeof getRedirect !== 'function') throw new Error('HookBroker requires getRedirect()');
    this._getRedirect = getRedirect;
    this._readNudge = readNudge;
    this._onHookContext = onHookContext ?? null;
    this._toolNudges = toolNudges;
  }

  // Called by the REST hook-callback handler, for BOTH hook events — the CLI
  // posts them to one URL and `hook_event_name` discriminates.
  //
  // Synchronous entry point over an async body, because the caller is an
  // express handler that has already been handed the response.
  // Every path here answers `res` exactly once; a thrown redirector is answered
  // with a DENY, never with a fall-through allow, because allowing a rewrite
  // that failed to happen runs the worker's own command on the orchestrator's
  // machine.
  handle(envelope: HookEnvelope | null | undefined, res: Response): void {
    void this._handle(envelope, res).catch((e: unknown) => {
      respondDeny(res, `orchestrator: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  private async _handle(envelope: HookEnvelope | null | undefined, res: Response): Promise<void> {
    const redirect = this._getRedirect();
    const toolName = typeof envelope?.tool_name === 'string' ? envelope.tool_name : '';
    const toolInput = (envelope?.tool_input ?? {}) as Record<string, unknown>;

    if (envelope?.hook_event_name === 'PostToolUse') {
      // No permission decision exists for a completed tool: the only thing this
      // event can carry back is a note.
      if (this._toolNudges && isToolResultNudgeTool(toolName)) {
        const toolUseId = typeof envelope.tool_use_id === 'string' ? envelope.tool_use_id : '';
        const nudge = toolUseId ? this._toolNudges.take(toolUseId) : null;
        this._respondContext(res, 'PostToolUse', envelope, nudge);
        return;
      }
      const note = redirect ? await redirect.postToolUse(toolName, toolInput, envelope.tool_response) : null;
      this._respondContext(res, 'PostToolUse', envelope, note);
      return;
    }

    if (this._readNudge?.watches(toolName)) {
      // A subagent's calls are not the conductor's own reading: they neither
      // count nor reset the run.
      const nudge = envelope?.agent_id != null ? null : this._readNudge.observe(toolName);
      this._respondContext(res, 'PreToolUse', envelope, nudge?.text ?? null);
      return;
    }

    let updatedInput: Record<string, unknown> | undefined;
    if (redirect) {
      const decision = await redirect.preToolUse(toolName, toolInput);
      if (decision.decision === 'deny') {
        respondDeny(res, decision.reason ?? `orchestrator: ${toolName} is not available on this system`);
        return;
      }
      updatedInput = decision.updatedInput;
    }
    respondAllow(res, updatedInput);
  }

  // Answers with `text` as `additionalContext` alone, or `{}` when null; then,
  // for a context answer, reports it through onHookContext. Answering first
  // means a throwing reporter finds `res.headersSent` and cannot become a deny.
  private _respondContext(
    res: Response,
    hookEventName: 'PreToolUse' | 'PostToolUse',
    envelope: HookEnvelope | null | undefined,
    text: string | null,
  ): void {
    if (!res.headersSent) {
      res.status(200).json(text ? { hookSpecificOutput: { hookEventName, additionalContext: text } } : {});
    }
    if (!text) return;
    const toolUseId = typeof envelope?.tool_use_id === 'string' && envelope.tool_use_id ? envelope.tool_use_id : null;
    const toolName = typeof envelope?.tool_name === 'string' ? envelope.tool_name : null;
    this._onHookContext?.({ hookEvent: hookEventName, toolUseId, toolName, text });
  }
}
