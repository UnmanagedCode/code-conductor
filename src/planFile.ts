// The plan an ExitPlanMode submits: which text and file belong on its
// plan_request, and when a live one goes out. The tracker is shared by the live
// stdout path (src/instances.ts) and jsonl replay (src/transcript.ts) so the
// two can't drift.
//
// Nothing here opens the plan file. A tool call has not run when its block
// finishes streaming, so a Write in the ExitPlanMode's own message is not on
// disk yet; and by the time of a replay the file may hold a later plan.

import type { UiEventOf } from '../shared/uiEvent.ts';

const PLAN_DIR_RE = /[\\/]\.claude[\\/]plans[\\/]/;

// The path a tool_use wrote a plan file to, or null.
export function planFileFromToolUse(name: unknown, input: unknown): string | null {
  if (name !== 'Write') return null;
  const fp = (input as { file_path?: unknown } | null | undefined)?.file_path;
  if (typeof fp !== 'string') return null;
  if (!PLAN_DIR_RE.test(fp) || !fp.endsWith('.md')) return null;
  return fp;
}

// The path an ExitPlanMode input named outright, or null. Read at both
// plan_request construction points (live parse + jsonl replay), so a
// self-declared path is on the event before any tracker enrichment sees it, and
// on the CLI's `can_use_tool` input.
export function planPathFromInput(input: Record<string, unknown> | null | undefined): string | null {
  if (typeof input?.planFilePath === 'string' && input.planFilePath) return input.planFilePath;
  if (typeof input?.planPath === 'string' && input.planPath) return input.planPath;
  return null;
}

// A plan file's path and its text, null when no text was seen.
export interface PlanFile { path: string; text: string | null }

type PlanRequest = UiEventOf<'plan_request'>;

export class PlanFileTracker {
  #latest: PlanFile | null = null;
  // The message whose tool calls last changed the text.
  #msgId: string | null = null;
  #writtenThisTurn = false;

  // Follow the plan file through a Write of it, or an Edit of the one tracked.
  noteToolUse(name: unknown, input: unknown, msgId: string | null | undefined): void {
    const fp = planFileFromToolUse(name, input);
    if (fp) {
      const content = (input as { content?: unknown }).content;
      this.#latest = { path: fp, text: typeof content === 'string' ? content : null };
      this.#msgId = msgId ?? null;
      this.#writtenThisTurn = true;
    } else if (name === 'Edit') {
      this.#noteEdit(input as EditInput | null | undefined, msgId ?? null);
    }
  }

  // An Edit the CLI refuses (no match, or several without replace_all) changes
  // nothing here either.
  #noteEdit(input: EditInput | null | undefined, msgId: string | null): void {
    const file = this.#latest;
    if (!file || file.text === null || input?.file_path !== file.path) return;
    const { old_string: from, new_string: to, replace_all: all } = input;
    if (typeof from !== 'string' || !from || typeof to !== 'string') return;
    const parts = file.text.split(from);
    if (parts.length < 2 || (parts.length > 2 && !all)) return;
    this.#latest = { path: file.path, text: parts.join(to) };
    this.#msgId = msgId;
  }

  // Clears ONLY the this-turn flag, never the remembered file: a reject →
  // re-ExitPlanMode round that EDITS (rather than rewrites) the plan file still
  // needs its path and text.
  noteTurnBoundary(): void {
    this.#writtenThisTurn = false;
  }

  // A plan went to the user as this file's contents. Later Edits apply to it, so
  // a change made to the file outside Write and Edit is picked up here.
  noteSubmitted(path: string, text: string): void {
    this.#latest = { path, text };
  }

  // Resume/respawn wipe — drops the pre-wipe run's state; loadHistory then
  // re-seeds the file from the transcript replay.
  reset(): void {
    this.#latest = null;
    this.#msgId = null;
    this.#writtenThisTurn = false;
  }

  // The plan file as last tracked, or null.
  get latest(): PlanFile | null {
    return this.#latest;
  }

  // Adopt a file recovered from the transcript. Never overrides a live one —
  // a live Write can land while loadHistory is still awaiting, and it is the
  // newer one. Leaves the this-turn flag false: a file from before the wipe
  // belongs to an earlier turn, so an inline plan must not bind it.
  seed(file: PlanFile): void {
    if (this.#latest === null) this.#latest = file;
  }

  // Fill in a plan_request's text and path, in place. `msgId` is the message
  // the ExitPlanMode call is in.
  enrich(ev: PlanRequest, msgId: string | null | undefined): void {
    const file = this.#latest;
    if (file) {
      const changedInThisMessage = msgId != null && msgId === this.#msgId;
      const namesFile = ev.planPath === file.path;
      if (file.text !== null && (namesFile ? !ev.plan || changedInThisMessage : !ev.plan && !ev.planPath)) {
        // The input names this file, or nothing. What the CLI recorded in it was
        // read before this message's own Write or Edit ran, so the tracked text
        // is the newer one.
        ev.plan = file.text;
        ev.planPath = file.path;
      } else if (!ev.planPath && (!ev.plan || this.#writtenThisTurn)) {
        // An inline plan is the model's own text, and nothing ties the remembered
        // file to it but a write in THIS turn. `~/.claude/plans/` accumulates
        // files from unrelated runs, so a stale path does not 404, it silently
        // resolves to another task's plan: worse than none.
        ev.planPath = file.path;
      }
    }
    if (ev.plan && ev.planPath) this.noteSubmitted(ev.planPath, ev.plan);
  }
}

interface EditInput { file_path?: unknown; old_string?: unknown; new_string?: unknown; replace_all?: unknown }

// Live plan_requests waiting for the CLI to submit their plan. `can_use_tool`
// arrives after the tool calls ahead of the ExitPlanMode have run and carries
// the exact text; a call that never gets one is taken as it stands by its
// tool_result, the turn's end or the process's exit. Taking an event removes
// it, so each goes out once.
export class HeldPlans {
  #held: PlanRequest[] = [];

  hold(ev: PlanRequest): void {
    this.#held.push(ev);
  }

  // The held event for `toolUseId`, or null.
  take(toolUseId: unknown): PlanRequest | null {
    const at = typeof toolUseId === 'string' ? this.#held.findIndex(ev => ev.toolUseId === toolUseId) : -1;
    return at === -1 ? null : this.#held.splice(at, 1)[0];
  }

  // `take`, with the plan and path the CLI's `can_use_tool` input carries.
  takeSubmitted(toolUseId: unknown, input: unknown): PlanRequest | null {
    const ev = this.take(toolUseId);
    if (!ev) return null;
    const req = (input ?? {}) as Record<string, unknown>;
    if (typeof req.plan === 'string' && req.plan) ev.plan = req.plan;
    ev.planPath = planPathFromInput(req) ?? ev.planPath;
    return ev;
  }

  takeAll(): PlanRequest[] {
    return this.#held.splice(0);
  }
}
