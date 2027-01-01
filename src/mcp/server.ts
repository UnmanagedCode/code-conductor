// MCP (Model Context Protocol) server mounted at /mcp: the orchestrator's verbs
// as MCP tools for applications and agents, over JSON-RPC 2.0 POSTs. The URL
// contract and the REST alias are in docs/mcp-applications.md; progress streaming
// on a single tools/call is in docs/code-mode.md.

import express from 'express';
import { capableTools } from './tools.ts';
import { isTextPayload, isTextResult, isDual, codeForStatus, MCP_RESULT_CHAR_BUDGET, type McpFormat } from '../toolContent.ts';
import { validateArgs } from '../argValidation.ts';
import { SESSION_PREFIX_MIN } from '../instances.ts';
import { validateProjectRef } from '../projects.ts';
import type { PlaybookGate } from './playbookGate.ts';
import type { InstanceManagerLike } from '../instanceTypes.ts';
import { hostPlatform, type PlatformCapabilities } from '../platform/index.ts';
import { TEXT_LIMITS, JSON_ECHO_CAP, JSON_LIMITS, limitsFor, type FormatLimits } from './limits.ts';
import { createCallStream } from './callStream.ts';
import { createRunRegistry, type RunOutcome } from '../codeMode/runs.ts';
import { RUN_TOKEN_HEADER } from '../codeMode/runtimeApi.ts';
import { AGENT_KEEPALIVE_MS, RUN_CALLER_RETURN_WAIT_MS, RUN_RESULT_BODY_LIMIT_BYTES } from '../codeMode/limits.ts';
import { agentRefusal, onAnotherSystem } from '../codeMode/runCode.ts';
import type { SpawnResult } from '../codeMode/runAgents.ts';
import { waitFor } from '../waitFor.ts';
import { describeToolsTool, callSpellingOf } from '../codeMode/describeTools.ts';
import type { CodeModeCtx, ProgressTiming, RunCodeMember } from '../codeMode/ctx.ts';
import { toolUseIdOf } from '../toolResultNudges.ts';
import { sessionKindOf } from '../conduct.ts';
import { audienceAdmits, type CallerKind, type ToolAudience } from '../toolAudience.ts';
import { errCode, isRecord, asRecord } from '../../shared/basics.ts';
import { SUBMIT_OUTPUT_TOOL } from '../../shared/toolName.ts';
import type { Submission } from '../submittedOutput.ts';
import type { JsonSchema } from '../headless/structured.ts';

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_NAME = 'code-conductor';
const SERVER_VERSION = '0.1.0';
const JSONRPC = '2.0';

interface JsonRpcResponse {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

// The per-request context handed to every tool handler: `tools` is the
// per-request composition (core tools + this caller's plugin tools) that both
// tools/list and tools/call read.
interface McpCtx extends CodeModeCtx {
  instances?: InstanceManagerLike | null;
  tools: McpTool[];
  // The core tools (buildTools()), the ones boundResult guards. Plugin bridge
  // tools are not in it.
  coreTools: ReadonlySet<McpTool>;
  // Plugin tools left out of `tools` because this format cannot serve them (a
  // tool with no outputSchema, in json) — named so a call to one is refused
  // TOOL_UNAVAILABLE_IN_FORMAT rather than TOOL_UNKNOWN.
  textOnlyTools: ReadonlyMap<string, McpTool>;
  // Tools (core or plugin) left out of `tools` because this caller is outside their
  // audience — named so a call to one is refused TOOL_UNAVAILABLE_TO_CALLER
  // rather than TOOL_UNKNOWN.
  barredTools: ReadonlyMap<string, ToolAudience>;
  callerKind: CallerKind;
  callerId: string | null;
  // The calling session's output schema tool, on the connection its own CLI
  // uses. Not one of `tools`, so nothing but tools/list and tools/call sees it.
  submission?: Submission | null;
  playbookGate: PlaybookGate;
  capabilities: PlatformCapabilities;
  // The output format this request asked for (`?format=`), and its caps
  // (src/mcp/limits.ts). Handlers read `limits`; only the serializers read
  // `format`.
  format: McpFormat;
  limits: FormatLimits;
  // Aborts the in-flight tools/call of this caller whose JSON-RPC id is
  // `requestId` (notifications/cancelled).
  cancel?: (requestId: unknown) => void;
}

// The tool shape the transport needs, deliberately broader than the registry's
// `Tool` (tools.ts) so that core tools and plugin tools (`inputSchema: unknown`,
// a narrower handler ctx) both satisfy it without a cast.
interface McpTool {
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  handler(args: unknown, ctx: McpCtx): Promise<unknown>;
  annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean; destructiveHint?: boolean };
}

// The plugin-host surface this module composes tools from — `init` + `toolsFor`
// are the only two members the per-request composition touches. Structural:
// the real createPluginHost return satisfies it.
interface McpPluginHostLike {
  init(): Promise<void>;
  toolsFor(): Array<{
    name: string;
    description: string;
    inputSchema: unknown;
    outputSchema?: unknown;
    audience: ToolAudience;
    handler: (args: unknown, ctx: { callerId: string | null; format: McpFormat; callerKind: CallerKind }) => Promise<unknown>;
  }>;
  // The members plugins provide to run_code programs, and where a plugin's
  // module is (docs/plugins/manifest.md → `runCode`). A host without them stays valid.
  runCodeMembers?(): Array<{ id: string; members: RunCodeMember[] }>;
  runCodeModule?(id: string): Promise<
    | { kind: 'ok'; path: string; hasBackend: boolean; members: Array<{ name: string; inputSchema: unknown }> }
    | { kind: 'unknown'; reason: string }
    | { kind: 'unavailable'; reason: string }
  >;
}

function rpcResult(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: JSONRPC, id, result };
}
// Every JSON-RPC error goes through here, and its message can echo the caller
// (`method not found: <method>`, an internal error's message), so the message
// is capped at the boundary the same way a tools/call echo is.
function rpcError(id: unknown, code: number, message: string, data?: unknown, cap = ECHO_CAP): JsonRpcResponse {
  const capped = capEcho(message, cap);
  if (capped !== message) console.error(`mcp: JSON-RPC error message of ${message.length} chars cut to fit the MCP result budget`);
  const err: { code: number; message: string; data?: unknown } = { code, message: capped };
  if (data !== undefined) err.data = data;
  return { jsonrpc: JSONRPC, id, error: err };
}

// The numeric HTTP-ish statusCode on a thrown value, or null — the narrowing
// point for the tools/call error envelope (catch variables are `unknown`
// under strict).
function errStatus(e: unknown): number | null {
  if (typeof e !== 'object' || e === null) return null;
  const sc = (e as { statusCode?: unknown }).statusCode;
  return typeof sc === 'number' ? sc : null;
}

// The `details` object on a thrown value (a plugin refusal's machine-readable
// extras, set by src/plugins/mcpBridge.ts), or undefined.
function errDetails(e: unknown): Record<string, unknown> | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const d = (e as { details?: unknown }).details;
  return isRecord(d) ? d : undefined;
}

// The message prose for the tools/call error envelope: a thrown value's
// `message` when it has one (Error or not), else its String() coercion —
// matches the original `e?.message ?? String(e)` reading.
function thrownMessage(e: unknown): string {
  if (typeof e === 'object' && e !== null && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    if (m !== undefined && m !== null) return String(m);
  }
  return String(e);
}

// A string `message` on a thrown value, or undefined — the dispatch-level
// fallback feeds 'internal error' (original `e?.message ?? 'internal error'`).
function errMessage(e: unknown): string | undefined {
  if (typeof e === 'object' && e !== null && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    return typeof m === 'string' ? m : undefined;
  }
  return undefined;
}

// The id of a non-JSON-RPC request (used only for the -32600 error reply).
function rpcRequestId(msg: unknown): unknown {
  return isRecord(msg) ? msg.id : undefined;
}

// True when a tool's inputSchema declares `prop` with a truthy value — the
// schema gate for the prefix-resolution chokepoint below. Driven off the schema
// so a future tool declaring `provenance` is resolved without another edit here.
function hasSchemaProperty(schema: unknown, prop: string): boolean {
  if (!isRecord(schema)) return false;
  const props = schema.properties;
  if (!isRecord(props)) return false;
  return prop in props && !!props[prop];
}

// The SESSION_AMBIGUOUS soft refusal. `sessionId` echoes the input whichever
// argument (`where`) it came from. `matches` carries public ids WHOLE, never a
// slice: two collision-extended ids share their first 8 chars
// (PUBLIC_ID_LEN_EXTENDED, src/sessionLineage.ts).
function ambiguousRefusal(
  ref: { ambiguous: string[]; tooShort: boolean }, input: string, where: string,
): Record<string, unknown> {
  const matches = ref.ambiguous;
  const reason = ref.tooShort
    ? `session prefix "${input}" (${where}) is too short — pass at least ${SESSION_PREFIX_MIN} characters or a full sessionId. Candidates: ${matches.join(', ')}.`
    : `session prefix "${input}" (${where}) matches ${ref.ambiguous.length} sessions — pass more characters or a full sessionId. Candidates: ${matches.join(', ')}.`;
  return { ok: false, code: 'SESSION_AMBIGUOUS', sessionId: input, reason, matches };
}

type TextContent = Array<{ type: 'text'; text: string }>;

// THE BACKSTOP for MCP_RESULT_CHAR_BUDGET. Every core tool bounds its own
// result, so one over budget here is a cc defect, refused before the harness can
// reject it. `completed` warns the caller that a tool that is not read-only
// already ran, so re-running it blindly could repeat what it did.
export function boundResult(
  tool: { name: string; annotations?: { readOnlyHint?: boolean } },
  content: TextContent,
): TextContent {
  let chars = 0;
  for (const c of content) chars += c.text.length;
  if (chars <= MCP_RESULT_CHAR_BUDGET) return content;
  const completed = !tool.annotations?.readOnlyHint;
  const budget = MCP_RESULT_CHAR_BUDGET;
  const reason = completed
    ? `${tool.name} completed, but its result (${chars} chars) is over the MCP result budget and was withheld — do not re-run it blindly`
    : `${tool.name} produced ${chars} chars, over the ${budget}-char MCP result budget — a cc defect; narrow the call (a filter, a smaller count/limit/maxBytes, a paths scope) and retry`;
  console.error(`mcp: RESULT_OVER_BUDGET — ${tool.name} produced ${chars} chars (budget ${budget})`);
  return [{ type: 'text', text: JSON.stringify({ ok: false, code: 'RESULT_OVER_BUDGET', tool: tool.name, chars, budget, completed, reason }) }];
}

// Echoed caller strings (such as a tool name, an argument key, a path in an
// error, a JSON-RPC method) are the one thing in a refusal or an error that can
// grow without bound. capEcho keeps a tail as well as the head, so an error's
// "(HTTP 404)" suffix survives the cut.
const ECHO_CAP = TEXT_LIMITS.echoCap;
const ECHO_TAIL = 64;
export function capEcho(s: string, cap = ECHO_CAP): string {
  if (s.length <= cap) return s;
  const tail = Math.min(ECHO_TAIL, Math.floor(cap / 4));
  // slice(s.length - tail), not slice(-tail): a zero tail (cap <= 3) must keep
  // nothing, and slice(-0) is the whole string.
  return `${s.slice(0, cap - tail)} … [cut: ${s.length} chars] … ${s.slice(s.length - tail)}`;
}

function contentChars(content: TextContent): number {
  let n = 0;
  for (const c of content) n += c.text.length;
  return n;
}

// Cap every string in one text block: a JSON object/array block has each string
// VALUE capped (keys and every short field — `ok`, `code`, `statusCode` — stay
// intact, and the block still parses); any other block is capped as one string.
function capEchoesIn(text: string, cap: number): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return capEcho(text, cap); }
  if (!parsed || typeof parsed !== 'object') return capEcho(text, cap);
  const walk = (v: unknown): unknown => typeof v === 'string' ? capEcho(v, cap)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    : v;
  return JSON.stringify(walk(parsed));
}

// THE RESPONSE BOUNDARY for MCP_RESULT_CHAR_BUDGET: every text-format
// tools/call result passes through here.
//   - A handler RESULT over budget is withheld, never cut, because cutting
//     would change its data silently. A plugin tool's own result is outside
//     cc's budget and passes as it is.
//   - A REFUSAL or an ERROR carries its meaning in its code, and what overflows
//     is an echoed caller string, so its strings are cut instead.
export function boundToolCall(call: ToolCall, coreTools: ReadonlySet<McpTool>): ToolCall['result'] {
  const { result, tool, outcome } = call;
  const chars = contentChars(result.content);
  if (chars <= MCP_RESULT_CHAR_BUDGET) return result;
  if (outcome === 'result') {
    return tool && coreTools.has(tool) ? { ...result, content: boundResult(tool, result.content) } : result;
  }
  const name = tool?.name ?? '(unknown tool)';
  console.error(`mcp: ${name} ${outcome === 'error' ? 'error' : 'refusal'} of ${chars} chars — echoed strings cut to fit the MCP result budget`);
  for (let cap = ECHO_CAP; cap >= ECHO_TAIL; cap = Math.floor(cap / 2)) {
    const content = result.content.map(c => ({ type: 'text' as const, text: capEchoesIn(c.text, cap) }));
    if (contentChars(content) <= MCP_RESULT_CHAR_BUDGET) return { ...result, content };
  }
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify({
      ok: false, code: 'RESULT_OVER_BUDGET', tool: name, chars, budget: MCP_RESULT_CHAR_BUDGET,
      completed: outcome === 'error' && !!tool && !tool.annotations?.readOnlyHint,
      reason: `${name}'s ${outcome === 'error' ? 'error' : 'refusal'} (${chars} chars) is over the MCP result budget even with every echoed string cut`,
    }) }],
  };
}

// A text-format tools/call result on its way through the response boundary,
// with how the call ended — boundToolCall reads `outcome` to bound it.
interface ToolCall {
  result: { content: TextContent; isError?: boolean };
  tool: McpTool | null;
  outcome: 'refused' | 'result' | 'error';
}

// One tools/call, up to (not including) the response: how it ended, in a
// format-neutral shape both serializers (and the REST alias) read.
//   - fault:    refused before anything ran because the tool is not available
//               to this call, or its arguments fail the inputSchema (`code`);
//   - refused:  refused before the handler, as a soft refusal (prefix
//               ambiguity, playbook policy);
//   - result:   the handler's own return, a soft refusal ({ok:false}) included;
//   - error:    the handler threw;
//   - internal: a step BEFORE the handler threw (session-ref resolution, the
//               playbook gate) — a cc fault, not the tool's answer.
type Outcome =
  | { kind: 'fault'; code: 'TOOL_UNKNOWN' | 'TOOL_UNAVAILABLE_IN_FORMAT' | 'TOOL_UNAVAILABLE_TO_CALLER' | 'ARGS_INVALID'; reason: string; tool: McpTool | null }
  | { kind: 'refused'; body: Record<string, unknown>; tool: McpTool }
  | { kind: 'result'; value: unknown; tool: McpTool }
  | { kind: 'error'; error: unknown; tool: McpTool }
  | { kind: 'internal'; error: unknown; tool: McpTool | null };

// THE tools/call core, shared by JSON-RPC tools/call and the REST alias, so both
// run one validation, one gate and one handler path. TOTAL: it never rejects.
// Every way a call can end is an Outcome, so neither transport has a path where
// a throw escapes it.
async function runTool(name: unknown, rawArgs: unknown, ctx: McpCtx): Promise<Outcome> {
  const tool = ctx.tools.find(t => t.name === name) ?? null;
  try {
    return await runToolSteps(name, rawArgs, ctx);
  } catch (e) {
    console.error(`mcp: ${String(name)} failed before its handler ran:`, errMessage(e) ?? e);
    return { kind: 'internal', error: e, tool };
  }
}

// The run_code member a wire name `<id>__<name>` addresses, if a plugin declares it.
function runCodeMemberOf(wire: string, ctx: McpCtx): { id: string; name: string } | null {
  const sep = wire.indexOf('__');
  if (sep <= 0) return null;
  const id = wire.slice(0, sep);
  const name = wire.slice(sep + 2);
  return ctx.runCodeMembers?.get(id)?.some(m => m.name === name) ? { id, name } : null;
}

async function runToolSteps(name: unknown, rawArgs: unknown, ctx: McpCtx): Promise<Outcome> {
  let args: unknown = rawArgs ?? {};
  const tool = ctx.tools.find(t => t.name === name);
  if (!tool) {
    const audience = typeof name === 'string' ? ctx.barredTools.get(name) : undefined;
    if (audience) {
      return { kind: 'fault', code: 'TOOL_UNAVAILABLE_TO_CALLER', tool: null,
        reason: `'${name}' is a ${audience}-only tool, and this session is a ${ctx.callerKind} — it is not offered to ${ctx.callerKind} sessions` };
    }
    if (typeof name === 'string' && ctx.textOnlyTools.has(name)) {
      return { kind: 'fault', code: 'TOOL_UNAVAILABLE_IN_FORMAT', tool: null,
        reason: `'${name}' is a plugin tool with no outputSchema, so it is served in text format only — call it over JSON-RPC at /mcp?format=text` };
    }
    const member = typeof name === 'string' ? runCodeMemberOf(name, ctx) : null;
    if (member) {
      return { kind: 'fault', code: 'TOOL_UNKNOWN', tool: null,
        reason: `'${name}' is callable only from inside a run_code program, as ${callSpellingOf(name as string)}` };
    }
    return { kind: 'fault', code: 'TOOL_UNKNOWN', reason: `unknown tool: ${name}`, tool: null };
  }
  const v = validateArgs(tool.inputSchema, args, name);
  if (v) return { kind: 'fault', code: 'ARGS_INVALID', reason: v, tool };
  // sessionId prefix resolution, the single chokepoint for every worker-addressing
  // tool. It rewrites only on a confident resolution: a no-match passes through
  // unchanged, so the handler's own SESSION_NOT_LIVE / SESSION_UNKNOWN / on-disk
  // lookup paths still run.
  if (ctx.instances?.resolveSessionRef
      && hasSchemaProperty(tool.inputSchema, 'sessionId')
      && isRecord(args)
      && typeof args.sessionId === 'string' && args.sessionId) {
    const ref = ctx.instances.resolveSessionRef(args.sessionId);
    if (ref && 'ambiguous' in ref) {
      return { kind: 'refused', body: ambiguousRefusal(ref, args.sessionId, 'sessionId'), tool };
    }
    if (ref?.sessionId && ref.sessionId !== args.sessionId) {
      args = { ...args, sessionId: ref.sessionId };
    }
  }
  // `provenance` values are sessionIds too (the {stage: sessionId} map, see
  // src/playbooks.ts), so they take prefixes as well. Ordering is load-bearing:
  // this must run before the policy checkpoint below, which compares these values
  // against the projection's full ids.
  if (ctx.instances?.resolveSessionRef
      && hasSchemaProperty(tool.inputSchema, 'provenance')
      && isRecord(args) && isRecord(args.provenance)) {
    const resolved: Record<string, unknown> = { ...args.provenance };
    for (const [stage, value] of Object.entries(args.provenance)) {
      if (typeof value !== 'string' || !value) continue;
      const ref = ctx.instances.resolveSessionRef(value);
      if (ref && 'ambiguous' in ref) {
        return { kind: 'refused', body: ambiguousRefusal(ref, value, `provenance.${stage}`), tool };
      }
      if (ref?.sessionId) resolved[stage] = ref.sessionId;
    }
    args = { ...args, provenance: resolved };
  }
  // `forward.sessionId` (send_prompt) is a worker handle too, nested one level
  // deep, so the top-level chokepoint above misses it. The sites are deliberately
  // not one loop: they differ in shape (scalar, map, nested, and `resume`'s
  // two-answer resolver).
  if (ctx.instances?.resolveSessionRef
      && hasSchemaProperty(tool.inputSchema, 'forward')
      && isRecord(args) && isRecord(args.forward)
      && typeof args.forward.sessionId === 'string' && args.forward.sessionId) {
    const ref = ctx.instances.resolveSessionRef(args.forward.sessionId);
    if (ref && 'ambiguous' in ref) {
      return { kind: 'refused', body: ambiguousRefusal(ref, args.forward.sessionId, 'forward.sessionId'), tool };
    }
    if (ref?.sessionId) args = { ...args, forward: { ...args.forward, sessionId: ref.sessionId } };
  }
  // `resume` (spawn_instance) is a worker handle too. Unlike the sites above, an
  // exact SEGMENT id is not rewritten to the public id, which travels beside the
  // arg as `resumeHandle`: see InstanceManager.resolveResumeRef.
  let resumeHandle: string | undefined;
  if (ctx.instances?.resolveResumeRef
      && hasSchemaProperty(tool.inputSchema, 'resume')
      && isRecord(args)
      && typeof args.resume === 'string' && args.resume) {
    const ref = await ctx.instances.resolveResumeRef(args.resume);
    if (ref && 'ambiguous' in ref) {
      return { kind: 'refused', body: ambiguousRefusal(ref, args.resume, 'resume'), tool };
    }
    if (ref) {
      resumeHandle = ref.handle;
      if (ref.resume !== args.resume) args = { ...args, resume: ref.resume };
    }
  }
  // Playbook policy: the ONE enforcement point for a conductor's calls (any other
  // caller passes it), deliberately after validateArgs and after EVERY
  // prefix-resolution pass above (see src/mcp/playbookGate.ts).
  const gate = await ctx.playbookGate.check({ toolName: name, args, callerId: ctx.callerId, resumeHandle });
  if ('refusal' in gate) return { kind: 'refused', body: { ...gate.refusal }, tool };
  args = gate.args;
  // Set once the handler returned, so a later throw (rendering) is not
  // recorded as the call failing after commit() recorded it.
  let handled = false;
  try {
    // A core tool's `project` always names an existing project (creation takes
    // `name`), so a malformed one, most often a path, is refused here, inside the
    // try, so that it is answered as a handler error and, where the gate records the
    // call, recorded as failed. An empty string is left to each handler's own
    // refusal.
    if (ctx.coreTools.has(tool) && isRecord(args) && typeof args.project === 'string' && args.project !== '') {
      validateProjectRef(args.project);
    }
    const value = await tool.handler(args, ctx);
    handled = true;
    // Commit only now that the call has happened; a throw is recorded by fail()
    // below instead, so one row either way. commit() gets the data, never a
    // rendering, so every format records the same row.
    if (gate.commit) await gate.commit(isDual(value) ? value.json : value);
    return { kind: 'result', value, tool };
  } catch (e) {
    if (!handled && gate.fail) await gate.fail(e);
    return { kind: 'error', error: e, tool };
  }
}

// A handler's return as text-format content blocks — the agent view.
function textContent(value: unknown): TextContent {
  const v = isDual(value) ? value.text() : value;
  const trailer = (t: string | undefined): TextContent => (t === undefined ? [] : [{ type: 'text', text: t }]);
  if (isTextResult(v)) {
    // The rendering IS the whole result — one raw block, no metadata
    // block to parse (src/toolContent.ts).
    return [{ type: 'text', text: v.text }, ...trailer(v.trailer)];
  }
  if (isTextPayload(v)) {
    // Multi-block: compact-JSON metadata block, then one raw text block
    // per body, in order. Lets the LLM read file/diff/message bodies
    // un-escaped while still parsing structured metadata from content[0].
    const content: TextContent = [{ type: 'text', text: JSON.stringify(v.meta ?? null) }];
    for (const b of v.bodies) content.push({ type: 'text', text: String(b) });
    return [...content, ...trailer(v.trailer)];
  }
  return [{ type: 'text', text: JSON.stringify(v ?? null) }];
}

// The text-format tools/call result, byte-identical to what the agent view has
// always been, then bounded by the response boundary (boundToolCall).
function serializeText(o: Exclude<Outcome, { kind: 'internal' }>, ctx: McpCtx): ToolCall['result'] {
  let call: ToolCall;
  if (o.kind === 'fault') {
    call = { result: { content: [{ type: 'text', text: o.reason }], isError: true }, tool: o.tool, outcome: 'refused' };
  } else if (o.kind === 'refused') {
    call = { result: { content: [{ type: 'text', text: JSON.stringify(o.body) }] }, tool: o.tool, outcome: 'refused' };
  } else if (o.kind === 'result') {
    call = { result: { content: textContent(o.value) }, tool: o.tool, outcome: 'result' };
  } else {
    // Errors read best as prose for an LLM (content[0]); a structured
    // {error, code, statusCode, details} block follows for machine handling.
    const sc = errStatus(o.error);
    const code = errCode(o.error) ?? codeForStatus(sc);
    const details = errDetails(o.error);
    const msg = thrownMessage(o.error);
    call = {
      result: {
        content: [
          { type: 'text', text: sc ? `${msg} (HTTP ${sc})` : msg },
          { type: 'text', text: JSON.stringify({ error: msg, ...(code ? { code } : {}), ...(sc ? { statusCode: sc } : {}), ...(details ? { details } : {}) }) },
        ],
        isError: true,
      },
      tool: o.tool,
      outcome: 'error',
    };
  }
  return boundToolCall(call, ctx.coreTools);
}

// Cap every echoed string in a refusal/error body at the JSON echo ceiling;
// `truncated:true` says one was cut.
function capRefusal(body: Record<string, unknown>, cap: number): Record<string, unknown> {
  let cut = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const c = capEcho(v, cap);
      if (c !== v) cut = true;
      return c;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(body) as Record<string, unknown>;
  if (cut) console.error(`mcp: a refusal's echoed strings were cut at the JSON echo cap (${cap} chars)`);
  return cut ? { ...out, truncated: true } : out;
}

// The refusal body for a soft refusal: its own fields, with a `code` always.
// A handler refusal with none (sync_worktree's system-refusal and git-status
// arms) is REFUSED.
function refusalBody(v: Record<string, unknown>, cap: number): Record<string, unknown> {
  return capRefusal(typeof v.code === 'string' ? v : { ...v, code: 'REFUSED' }, cap);
}

// A thrown handler error as the refusal schema, with the same code as the text
// view's error block (serializeText), else TOOL_ERROR. A plugin refusal's
// `details` is added after the echo cap so it passes through uncut; `truncated`
// speaks for `reason` alone.
function errorBody(e: unknown, cap: number): Record<string, unknown> {
  const sc = errStatus(e);
  const details = errDetails(e);
  return {
    ...capRefusal({
      ok: false,
      code: errCode(e) ?? codeForStatus(sc) ?? 'TOOL_ERROR',
      reason: thrownMessage(e),
      ...(sc ? { statusCode: sc } : {}),
    }, cap),
    ...(details ? { details } : {}),
  };
}

// The JSON-format view of a non-fault outcome. cc's own tools all return an object
// in JSON format, and a plugin tool's bridge has already validated its reply, so a
// non-object result is a cc defect: `internal` says why.
type JsonView =
  | { structured: Record<string, unknown>; isError: boolean }
  | { structured: null; internal: string };
function jsonView(o: Exclude<Outcome, { kind: 'fault' | 'internal' }>, ctx: McpCtx): JsonView {
  const cap = ctx.limits.echoCap;
  if (o.kind === 'refused') return { structured: refusalBody(o.body, cap), isError: true };
  if (o.kind === 'error') return { structured: errorBody(o.error, cap), isError: true };
  const value = isDual(o.value) ? o.value.json : o.value;
  if (!isRecord(value)) {
    // Every tool returns an object in JSON format; anything else is a cc
    // defect, surfaced rather than reshaped.
    const internal = `${o.tool.name} returned a non-object JSON result`;
    console.error(`mcp: ${internal}`);
    return { structured: null, internal };
  }
  if (value.ok === false) return { structured: refusalBody(value, cap), isError: true };
  return { structured: value, isError: false };
}

// A tools/call fault as a JSON-RPC error carrying the refusal shape.
function faultError(id: unknown, o: Extract<Outcome, { kind: 'fault' }>): JsonRpcResponse {
  const body = capRefusal({ ok: false, code: o.code, reason: o.reason }, JSON_ECHO_CAP);
  return rpcError(id, -32602, body.reason as string, body, JSON_ECHO_CAP);
}

// The JSON-format tools/call reply: structuredContent + one text block holding
// its JSON. No result budget and no backstop — JSON's ceilings are its own
// (src/mcp/limits.ts).
function serializeJson(id: unknown, o: Exclude<Outcome, { kind: 'internal' }>, ctx: McpCtx): JsonRpcResponse {
  if (o.kind === 'fault') return faultError(id, o);
  const view = jsonView(o, ctx);
  if ('internal' in view) return internalReply(id, view.internal, ctx);
  return rpcResult(id, {
    content: [{ type: 'text', text: JSON.stringify(view.structured) }],
    structuredContent: view.structured,
    ...(view.isError ? { isError: true } : {}),
  });
}

// The -32603 reply for a fault outside any tool's own answer. Text format
// carries no `data` (its reply is what it always was); JSON adds the refusal
// shape, code INTERNAL.
function internalReply(id: unknown, reason: string, ctx: McpCtx): JsonRpcResponse {
  const cap = ctx.limits.echoCap;
  return rpcError(id, -32603, reason, ctx.format === 'json' ? { ok: false, code: 'INTERNAL', reason: capEcho(reason, cap) } : undefined, cap);
}

async function dispatch(msg: unknown, ctx: McpCtx): Promise<JsonRpcResponse | null> {
  const json = ctx.format === 'json';
  if (!isRecord(msg) || msg.jsonrpc !== JSONRPC) {
    const reason = 'invalid JSON-RPC request';
    return rpcError(rpcRequestId(msg) ?? null, -32600, reason, json ? { ok: false, code: 'REQUEST_INVALID', reason } : undefined, ctx.limits.echoCap);
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  // Methods that are notifications-only (no response per spec).
  if (method === 'notifications/initialized' || method === 'initialized') {
    return null;
  }
  if (method === 'notifications/cancelled') {
    ctx.cancel?.(asRecord(params).requestId);
    return null;
  }

  try {
    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    if (method === 'ping') {
      return rpcResult(id, {});
    }
    if (method === 'tools/list') {
      const tools = ctx.tools.map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(json && t.outputSchema ? { outputSchema: t.outputSchema } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      }));
      return rpcResult(id, { tools: ctx.submission ? [...tools, ctx.submission.tool] : tools });
    }
    if (method === 'tools/call') {
      const p = asRecord(params);
      // Answered ahead of runTool, whose steps rewrite or refuse arguments
      // named `sessionId`, `provenance`, `resume` and `forward` and report only
      // the first fault: a caller's schema may use any of those names.
      if (ctx.submission && p.name === SUBMIT_OUTPUT_TOOL) {
        const errors = ctx.submission.submit(p.arguments ?? {});
        return rpcResult(id, errors === null
          ? { content: [{ type: 'text', text: 'Accepted.' }] }
          : { content: [{ type: 'text', text: errors.join('\n') }], isError: true });
      }
      const outcome = await runTool(p.name, p.arguments, { ...ctx, toolUseId: toolUseIdOf(p) });
      if (outcome.kind === 'internal') return isNotification ? null : internalReply(id, errMessage(outcome.error) ?? 'internal error', ctx);
      return json ? serializeJson(id, outcome, ctx) : rpcResult(id, serializeText(outcome, ctx));
    }
    if (isNotification) return null;
    const reason = `method not found: ${method}`;
    const cap = ctx.limits.echoCap;
    return rpcError(id, -32601, reason, json ? { ok: false, code: 'METHOD_UNKNOWN', reason: capEcho(reason, cap) } : undefined, cap);
  } catch (e) {
    if (isNotification) return null;
    return internalReply(id, errMessage(e) ?? 'internal error', ctx);
  }
}

// A URL-level fault: the request is refused before anything is dispatched, as
// one JSON-RPC error object whatever the body held.
interface UrlFault { code: string; rpcCode: number; reason: string }

// The only query parameter /mcp accepts. Identity is in the path, never the
// query: anything else is refused rather than ignored, so a stale spelling
// (`?caller=`) fails loudly instead of degrading to anonymous.
const ACCEPTED_QUERY = new Set(['format']);

// Every echoed URL fragment in a URL-level fault is cut to this.
const URL_ECHO_CAP = 256;

// The largest request body /mcp parses (express.json's `limit`); a larger one
// is refused PAYLOAD_TOO_LARGE.
const MCP_REQUEST_BODY_LIMIT = '8mb';

// The request preamble every /mcp route shares: the output format, from the
// query string only (never Accept or Content-Type), then the caller from the
// path.
function resolveFormat(query: Record<string, unknown>): McpFormat | UrlFault {
  for (const k of Object.keys(query)) {
    if (!ACCEPTED_QUERY.has(k)) {
      return { code: 'QUERY_PARAM_UNKNOWN', rpcCode: -32600,
        reason: `unknown query parameter '${capEcho(k, URL_ECHO_CAP)}' — /mcp accepts only ?format=; the caller is the /mcp/<sessionId> path` };
    }
  }
  const f = query.format;
  if (f === undefined) return 'json';
  if (f === 'text' || f === 'json') return f;
  return { code: 'FORMAT_INVALID', rpcCode: -32600,
    reason: `format must be 'json' or 'text', got ${capEcho(JSON.stringify(f) ?? String(f), URL_ECHO_CAP)}` };
}

function resolveCaller(instances: InstanceManagerLike | null | undefined, sid: string | undefined): string | null | UrlFault {
  if (sid === undefined) return null;
  const callerId = instances ? instances.liveCallerForPublicId(sid) : null;
  if (callerId) return callerId;
  return { code: 'CALLER_UNKNOWN', rpcCode: -32001,
    reason: `no live session '${capEcho(sid, URL_ECHO_CAP)}' — the /mcp/<sessionId> path takes the exact public sessionId of a running session` };
}

// The caller's kind for the tool audience: anonymous with no session, else
// sessionKindOf (src/conduct.ts).
function callerKindOf(instances: InstanceManagerLike | null | undefined, callerId: string | null): CallerKind {
  if (callerId === null) return 'anonymous';
  return sessionKindOf(instances?.liveForSession(callerId));
}

// A URL-level fault's REST status: an unknown caller names a resource that is
// not there; a bad query is a bad request.
function urlFaultStatus(fault: UrlFault): number {
  return fault.code === 'CALLER_UNKNOWN' ? 404 : 400;
}

function isUrlFault(v: unknown): v is UrlFault {
  return isRecord(v) && typeof v.code === 'string' && typeof v.rpcCode === 'number';
}

// One error object for the whole request — a batch or a notification is
// refused once, with a null id.
function urlFaultReply(body: unknown, fault: UrlFault): JsonRpcResponse {
  const id = isRecord(body) && body.id !== undefined ? body.id : null;
  return rpcError(id, fault.rpcCode, fault.reason, { ok: false, code: fault.code, reason: fault.reason });
}

// A request body express.json refused (body-parser marks its errors with a
// `type`): bad JSON, too large, or a charset/encoding/length it cannot read.
function bodyParserFault(err: unknown): { status: number; rpcCode: number; code: string; reason: string } | null {
  if (!isRecord(err) || typeof err.type !== 'string') return null;
  if (err.type === 'entity.parse.failed') {
    return { status: 400, rpcCode: -32700, code: 'PARSE_ERROR', reason: 'request body is not valid JSON' };
  }
  if (err.type === 'entity.too.large') {
    return { status: 413, rpcCode: -32600, code: 'PAYLOAD_TOO_LARGE', reason: `request body is over the ${MCP_REQUEST_BODY_LIMIT} limit` };
  }
  const status = typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 400;
  return { status, rpcCode: -32600, code: 'REQUEST_INVALID', reason: `request body could not be read (${capEcho(err.type, URL_ECHO_CAP)})` };
}

// The per-call key of an in-flight tools/call: the caller and the JSON-RPC id,
// so one caller can cancel only its own calls.
function inflightKey(callerId: string, requestId: unknown): string {
  return `${callerId}\0${JSON.stringify(requestId)}`;
}

// `<origin>/mcp` on the interface the request arrived on — where a run_code
// child reaches this server, whatever address the server listens on.
function selfUrlOf(req: express.Request): string {
  return `${selfOriginOf(req)}${req.baseUrl}`;
}

// The origin alone: where plugin backends are proxied under `/plugins/<id>`.
function selfOriginOf(req: express.Request): string {
  const addr = req.socket.localAddress ?? '127.0.0.1';
  const host = addr.includes(':') ? `[${addr}]` : addr;
  return `http://${host}:${req.socket.localPort}`;
}

function progressTokenOf(msg: Record<string, unknown>): string | number | undefined {
  const t = asRecord(asRecord(msg.params)._meta).progressToken;
  return typeof t === 'string' || typeof t === 'number' ? t : undefined;
}

// The body a run_code child posts to /run-result, or null when it is not that
// shape.
function parseRunOutcome(v: unknown): RunOutcome | null {
  if (!isRecord(v)) return null;
  if (!(v.result === null || typeof v.result === 'string')) return null;
  if (typeof v.resultChars !== 'number' || !Number.isInteger(v.resultChars) || v.resultChars < 0) return null;
  if (typeof v.truncated !== 'boolean') return null;
  // A kind names how a returned value is encoded, so it rides with a result and only then.
  const kind = v.resultKind;
  if (v.result === null ? kind !== undefined : !(kind === 'text' || kind === 'json')) return null;
  const outcome: RunOutcome = { result: v.result, resultChars: v.resultChars, truncated: v.truncated };
  if (kind === 'text' || kind === 'json') outcome.resultKind = kind;
  if (v.error !== undefined) {
    const e = v.error;
    if (!isRecord(e) || typeof e.name !== 'string' || typeof e.message !== 'string') return null;
    if (e.code !== undefined && typeof e.code !== 'string') return null;
    if (e.status !== undefined && !(typeof e.status === 'number' && Number.isInteger(e.status))) return null;
    outcome.error = { name: e.name, message: e.message };
    if (e.code !== undefined) outcome.error.code = e.code;
    if (e.status !== undefined) outcome.error.status = e.status;
  }
  return outcome;
}

export function buildMcpRouter(
  { instances, pluginHost, playbookGate, capabilities = hostPlatform.capabilities, codeModeTiming }:
  { instances?: InstanceManagerLike | null; pluginHost?: McpPluginHostLike | null; playbookGate: PlaybookGate; capabilities?: PlatformCapabilities;
    // Test seam: the progress cadence (defaults in src/codeMode/limits.ts).
    codeModeTiming?: ProgressTiming },
): express.Router {
  const r = express.Router();
  // A run result is bounded by the caps that shape it, not by the general body limit.
  const generalParser = express.json({ limit: MCP_REQUEST_BODY_LIMIT });
  const runResultParser = express.json({ limit: RUN_RESULT_BODY_LIMIT_BYTES });
  r.use((req, res, next) => (/^\/[^/]+\/run-result$/.test(req.path) ? runResultParser : generalParser)(req, res, next));
  const runs = createRunRegistry();
  const inflight = new Map<string, AbortController>();

  // One core registry per format and caller kind. `set` is per entry because
  // `ctx.coreTools.has(tool)` relies on object identity, and each entry holds its
  // own tool objects.
  const CALLER_KINDS: readonly CallerKind[] = ['conductor', 'worker', 'anonymous'];
  type CoreRegistry = { tools: McpTool[]; set: ReadonlySet<McpTool>; barred: ReadonlyMap<string, ToolAudience> };
  const registry = (format: McpFormat, kind: CallerKind, remote = false): CoreRegistry => {
    const tools: McpTool[] = capableTools(format, capabilities, kind, remote);
    const offered = new Set(tools.map(t => t.name));
    const barred = new Map(capableTools(format, capabilities, 'anonymous')
      .filter(t => !offered.has(t.name)).map(t => [t.name, t.audience] as const));
    return { tools, set: new Set<McpTool>(tools), barred };
  };
  const byKind = (format: McpFormat) => Object.fromEntries(CALLER_KINDS.map(k => [k, registry(format, k)])) as Record<CallerKind, CoreRegistry>;
  const registries: Record<McpFormat, Record<CallerKind, CoreRegistry>> = { text: byKind('text'), json: byKind('json') };
  // A worker on another System is offered the same tools, described for it.
  const remoteWorker: Record<McpFormat, CoreRegistry> = { text: registry('text', 'worker', true), json: registry('json', 'worker', true) };
  const coreRegistry = (format: McpFormat, kind: CallerKind, callerId: string | null): CoreRegistry => {
    const inst = kind === 'worker' && callerId ? instances?.liveForSession(callerId) : null;
    return inst && onAnotherSystem(inst) ? remoteWorker[format] : registries[format][kind];
  };

  // Per-request tool composition: core tools plus plugin tools. Audience is applied
  // before format, so `textOnly` never holds a barred tool. The plugin host
  // memoizes init(), so awaiting it per request is cheap. A plugin-subsystem
  // failure must never take the core tools down with it.
  const NONE: ReadonlyMap<string, McpTool> = new Map();
  const NO_MEMBERS: ReadonlyMap<string, readonly RunCodeMember[]> = new Map();
  async function composeTools(format: McpFormat, callerKind: CallerKind, callerId: string | null): Promise<{ tools: McpTool[]; coreTools: ReadonlySet<McpTool>; textOnly: ReadonlyMap<string, McpTool>; barred: ReadonlyMap<string, ToolAudience>; runCodeMembers: ReadonlyMap<string, readonly RunCodeMember[]> }> {
    const { tools: core, set: coreTools, barred: coreBarred } = coreRegistry(format, callerKind, callerId);
    if (!pluginHost) return { tools: core, coreTools, textOnly: NONE, barred: coreBarred, runCodeMembers: NO_MEMBERS };
    try {
      await pluginHost.init();
      const all = pluginHost.toolsFor();
      const runCodeMembers = new Map((pluginHost.runCodeMembers?.() ?? []).map(({ id, members }) => [id, members] as const));
      // Plugin names carry `__`, core names never do, so the maps cannot collide.
      const barred = new Map([...coreBarred, ...all.filter(t => !audienceAdmits(t.audience, callerKind)).map(t => [t.name, t.audience] as const)]);
      const plugin = all.filter(t => audienceAdmits(t.audience, callerKind));
      if (format === 'text') return { tools: [...core, ...plugin], coreTools, textOnly: NONE, barred, runCodeMembers };
      return {
        tools: [...core, ...plugin.filter(t => t.outputSchema)],
        coreTools,
        textOnly: new Map(plugin.filter(t => !t.outputSchema).map(t => [t.name, t])),
        barred,
        runCodeMembers,
      };
    } catch (e) {
      console.warn('mcp: plugin tool composition failed:', errMessage(e) || e);
      return { tools: core, coreTools, textOnly: NONE, barred: coreBarred, runCodeMembers: NO_MEMBERS };
    }
  }

  // JSON-RPC over POST, as `sid` (the caller's public sessionId from the path)
  // or anonymously. URL-level faults short-circuit before anything dispatches:
  // a caller that does not resolve is refused, never served anonymously.
  async function rpcRoute(req: express.Request, res: express.Response, sid: string | undefined) {
    const format = resolveFormat(req.query as Record<string, unknown>);
    if (isUrlFault(format)) { res.json(urlFaultReply(req.body, format)); return; }
    const callerId = resolveCaller(instances, sid);
    if (isUrlFault(callerId)) { res.json(urlFaultReply(req.body, callerId)); return; }
    const callerKind = callerKindOf(instances, callerId);
    const { tools, coreTools, textOnly, barred, runCodeMembers } = await composeTools(format, callerKind, callerId);
    const submission = format === 'text' && callerId ? instances?.liveForSession(callerId)?.submission : null;
    const ctx: McpCtx = {
      submission, instances, tools, coreTools, textOnlyTools: textOnly, barredTools: barred, runCodeMembers, callerKind, callerId, playbookGate, capabilities,
      format, limits: limitsFor(format), runs, selfUrl: selfUrlOf(req), codeModeTiming,
      cancel: callerId ? (requestId) => { inflight.get(inflightKey(callerId, requestId))?.abort(); } : undefined,
    };
    const body: unknown = req.body;
    // Batch: array of requests → array of responses (notifications dropped).
    if (Array.isArray(body)) {
      const out: JsonRpcResponse[] = [];
      for (const msg of body) {
        const r1 = await dispatch(msg, ctx);
        if (r1) out.push(r1);
      }
      if (out.length === 0) {
        res.status(202).end();
        return;
      }
      res.json(out);
      return;
    }
    // A single tools/call may stream progress and be cancelled, by a
    // notifications/cancelled naming its id or by its connection closing.
    if (isRecord(body) && body.method === 'tools/call') {
      const hasId = body.id !== undefined && body.id !== null;
      const sse = hasId && String(req.headers.accept ?? '').includes('text/event-stream');
      const stream = createCallStream(res, { sse, progressToken: progressTokenOf(body) });
      const ac = new AbortController();
      const key = callerId && hasId ? inflightKey(callerId, body.id) : null;
      if (key) inflight.set(key, ac);
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      try {
        const reply = await dispatch(body, { ...ctx, progress: stream.progress, signal: ac.signal });
        if (!reply) { res.status(202).end(); return; }
        stream.send(reply);
      } finally {
        if (key && inflight.get(key) === ac) inflight.delete(key);
      }
      return;
    }
    const r1 = await dispatch(body, ctx);
    if (!r1) {
      res.status(202).end();
      return;
    }
    res.json(r1);
  }

  // ---- the REST alias: JSON only (docs/mcp-applications.md → REST alias) ----
  const restFault = (res: express.Response, status: number, code: string, reason: string) => {
    res.status(status).json({ ok: false, code, reason: capEcho(reason, JSON_ECHO_CAP) });
  };
  // The alias serves JSON only (`?format=` absent or json); false once refused.
  function restFormat(req: express.Request, res: express.Response): boolean {
    const format = resolveFormat(req.query as Record<string, unknown>);
    if (isUrlFault(format)) { restFault(res, urlFaultStatus(format), format.code, format.reason); return false; }
    if (format !== 'json') {
      restFault(res, 400, 'FORMAT_INVALID', "the REST alias serves JSON only — drop ?format=text, or use JSON-RPC at /mcp?format=text");
      return false;
    }
    return true;
  }
  const tokenRefused = (res: express.Response) => {
    restFault(res, 403, 'RUN_TOKEN_INVALID', 'the run token is unknown, spent, or belongs to another session');
  };

  // Resolves once no process of the program's session is on its way back, after
  // RUN_CALLER_RETURN_WAIT_MS, or when `signal` aborts.
  function callerReturned(sid: string, signal?: AbortSignal): Promise<void> {
    const away = () => instances?.anyForSession(sid)?.transition.comingBack === true;
    return waitFor<void>({
      initial: () => (away() && !signal?.aborted ? null : { value: undefined }),
      subscribe: (settle) => {
        const onSettled = () => { if (!away()) settle(); };
        instances!.on('transition_settled', onSettled);
        const onAbort = () => settle();
        signal?.addEventListener('abort', onAbort, { once: true });
        return () => {
          instances!.off('transition_settled', onSettled);
          signal?.removeEventListener('abort', onAbort);
        };
      },
      timeoutMs: RUN_CALLER_RETURN_WAIT_MS,
      onTimeout: () => undefined,
    });
  }

  interface RestCaller { callerId: string | null; callerKind: CallerKind; token: string | null }

  // The alias preamble: format, then the caller. `token` is set when the request
  // carries a valid run token (a run_code child); a token that is unknown,
  // spent, or another caller's is refused. A child's request waits out its
  // session's relaunch, and its token is checked after the wait: the run may have
  // been stopped meanwhile.
  async function restPreamble(req: express.Request, res: express.Response, sid: string | undefined): Promise<RestCaller | null> {
    if (!restFormat(req, res)) return null;
    const token = req.get(RUN_TOKEN_HEADER) ?? null;
    if (token !== null && sid !== undefined && runs.get(token)?.callerId === sid) await callerReturned(sid);
    const callerId = resolveCaller(instances, sid);
    if (isUrlFault(callerId)) { restFault(res, urlFaultStatus(callerId), callerId.code, callerId.reason); return null; }
    if (token !== null && runs.get(token)?.callerId !== callerId) { tokenRefused(res); return null; }
    return { callerId, callerKind: callerKindOf(instances, callerId), token };
  }

  // The tool context of one alias call.
  async function restCtx(req: express.Request, pre: RestCaller, signal: AbortSignal): Promise<McpCtx> {
    const composed = await composeTools('json', pre.callerKind, pre.callerId);
    // describe_tools is run-scoped: composed in only for a call carrying a run
    // token, so it is in neither tools/list nor the listing.
    const tools = pre.token === null ? composed.tools : [...composed.tools, describeToolsTool];
    return {
      instances, tools, coreTools: composed.coreTools, textOnlyTools: composed.textOnly, barredTools: composed.barred, runCodeMembers: composed.runCodeMembers, callerKind: pre.callerKind, callerId: pre.callerId, playbookGate, capabilities,
      format: 'json', limits: JSON_LIMITS, runs, selfUrl: selfUrlOf(req), codeModeTiming, signal,
      run: pre.token === null ? null : { callerId: pre.callerId as string },
      // The alias reads no `_meta`, so its calls queue no tool-result nudge.
      toolUseId: null,
    };
  }

  async function restCall(req: express.Request, res: express.Response, sid: string | undefined, name: string | undefined) {
    // Checked before anything else, an empty body included: only a JSON body is
    // parsed, and a cross-site "simple" POST cannot send one.
    if (!req.is('application/json')) {
      restFault(res, 415, 'CONTENT_TYPE_UNSUPPORTED', 'the REST alias takes a JSON body — send content-type: application/json');
      return;
    }
    const pre = await restPreamble(req, res, sid);
    if (!pre) return;
    if (!name) { restFault(res, 404, 'TOOL_UNKNOWN', 'no tool named — POST /mcp/tools/<name>'); return; }
    const args: unknown = req.body;
    if (!isRecord(args)) { restFault(res, 400, 'ARGS_INVALID', 'the request body must be a JSON object of the tool\'s arguments'); return; }
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    const ctx = await restCtx(req, pre, ac.signal);
    const outcome = await runTool(name, args, ctx);
    if (outcome.kind === 'fault') {
      // A text-only plugin tool is absent from this alias's own listing: a
      // 404 like an unknown tool, told apart by its code. A tool outside the
      // caller's audience exists, and the caller is the reason: 403.
      const status = outcome.code === 'ARGS_INVALID' ? 400 : outcome.code === 'TOOL_UNAVAILABLE_TO_CALLER' ? 403 : 404;
      restFault(res, status, outcome.code, outcome.reason);
      return;
    }
    if (outcome.kind === 'internal') {
      restFault(res, 500, 'INTERNAL', errMessage(outcome.error) ?? 'internal error');
      return;
    }
    const view = jsonView(outcome, ctx);
    if ('internal' in view) { restFault(res, 500, 'INTERNAL', view.internal); return; }
    res.status(200).json(view.structured);
  }

  // GET /mcp[/<sid>]/tools: the JSON registry plus the typed plugin tools this
  // caller sees — every listed tool has an outputSchema.
  async function restListing(req: express.Request, res: express.Response, sid: string | undefined) {
    const pre = await restPreamble(req, res, sid);
    if (!pre) return;
    const { tools } = await composeTools('json', pre.callerKind, pre.callerId);
    res.json(tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
    })));
  }

  // The one place a run_code child delivers its outcome (the program's return
  // value or what it threw). The first delivery wins. The token and its session
  // id are all it needs: a program can end while its session has no process.
  async function runResult(req: express.Request, res: express.Response, sid: string | undefined) {
    if (!req.is('application/json')) {
      restFault(res, 415, 'CONTENT_TYPE_UNSUPPORTED', 'the run result is a JSON body — send content-type: application/json');
      return;
    }
    if (!restFormat(req, res)) return;
    const token = req.get(RUN_TOKEN_HEADER);
    if (!token) { restFault(res, 403, 'RUN_TOKEN_INVALID', `a run result needs the ${RUN_TOKEN_HEADER} header`); return; }
    if (runs.get(token)?.callerId !== sid) { tokenRefused(res); return; }
    const outcome = parseRunOutcome(req.body);
    if (!outcome) { restFault(res, 400, 'ARGS_INVALID', 'the run result body is not {result, resultKind?, resultChars, truncated, error?}'); return; }
    const status = runs.deliver(token, outcome);
    if (status === 'delivered') { restFault(res, 409, 'RUN_RESULT_DELIVERED', 'this run already delivered its result'); return; }
    if (status === 'unknown') { restFault(res, 403, 'RUN_TOKEN_INVALID', 'the run token is unknown or spent'); return; }
    res.status(204).end();
  }

  // `cc.agent`: starts a worker for a background program and answers when it has
  // finished and is retired (src/codeMode/runAgents.ts). Always HTTP 200 once
  // accepted, since the headers go out at once and a space follows every
  // AGENT_KEEPALIVE_MS. A program that drops the connection drops its agent.
  async function runAgent(req: express.Request, res: express.Response, sid: string) {
    if (!req.is('application/json')) {
      restFault(res, 415, 'CONTENT_TYPE_UNSUPPORTED', 'an agent call is a JSON body — send content-type: application/json');
      return;
    }
    const pre = await restPreamble(req, res, sid);
    if (!pre) return;
    if (pre.token === null) { restFault(res, 403, 'RUN_TOKEN_INVALID', `an agent call needs the ${RUN_TOKEN_HEADER} header`); return; }
    const runId = runs.get(pre.token)?.runId ?? null;
    const { prompt, opts = {} } = asRecord(req.body);
    if (typeof prompt !== 'string' || !isRecord(opts)) { restFault(res, 400, 'ARGS_INVALID', 'cc.agent takes a prompt string and an options object'); return; }
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    const refused = agentRefusal(await restCtx(req, pre, ac.signal), runId !== null);
    if (refused) { restFault(res, refused.code === 'TOOL_UNAVAILABLE_TO_CALLER' ? 403 : 409, refused.code, refused.reason); return; }

    // As a direct spawn_instance call: the same argument check, playbook gate and
    // event log. The gate passes a call whose caller has no process, so the
    // caller is waited for and resolved again.
    const spawn = async (args: Record<string, unknown>, signal: AbortSignal): Promise<SpawnResult> => {
      await callerReturned(sid, signal);
      if (signal.aborted) return { code: 'RUN_CANCELLED', reason: 'stopped before its worker started' };
      const callerId = resolveCaller(instances, sid);
      if (isUrlFault(callerId)) return { code: callerId.code, reason: callerId.reason };
      const ctx: McpCtx = { ...await restCtx(req, { ...pre, callerId, callerKind: callerKindOf(instances, callerId) }, signal), agentRunId: runId as string, agentSchema: opts.schema as JsonSchema | undefined };
      const outcome = await runTool('spawn_instance', args, ctx);
      if (outcome.kind === 'fault') return { code: outcome.code, reason: outcome.reason };
      if (outcome.kind === 'internal') return { code: 'INTERNAL', reason: errMessage(outcome.error) ?? 'internal error' };
      const view = jsonView(outcome, ctx);
      if ('internal' in view) return { code: 'INTERNAL', reason: view.internal };
      if (view.isError) return { code: String(view.structured.code), reason: String(view.structured.reason ?? '') };
      return { sessionId: String(view.structured.sessionId) };
    };

    res.status(200).type('json');
    res.flushHeaders();
    const alive = setInterval(() => { res.write(' '); }, codeModeTiming?.agentKeepaliveMs ?? AGENT_KEEPALIVE_MS);
    try {
      const reply = await (instances as InstanceManagerLike).runAgents.start({
        runId: runId as string, callerId: pre.callerId as string, prompt, opts, spawn, signal: ac.signal,
      });
      res.end(JSON.stringify(reply));
    } finally {
      clearInterval(alive);
    }
  }

  // The run_code child's lookup of a plugin's members: where the module file
  // is, the context its factory gets, and the members' input schemas. Token-gated
  // like /run-result.
  async function runModule(req: express.Request, res: express.Response, sid: string, id: string) {
    const pre = await restPreamble(req, res, sid);
    if (!pre) return;
    if (pre.token === null) { restFault(res, 403, 'RUN_TOKEN_INVALID', `a member lookup needs the ${RUN_TOKEN_HEADER} header`); return; }
    const found = pluginHost?.runCodeModule ? await pluginHost.runCodeModule(id) : { kind: 'unknown' as const, reason: `no plugin '${id}' provides run_code members` };
    if (found.kind === 'unknown') { restFault(res, 404, 'TOOL_UNKNOWN', found.reason); return; }
    if (found.kind === 'unavailable') { restFault(res, 409, 'TOOL_UNAVAILABLE', found.reason); return; }
    const project = pre.callerId ? instances?.liveForSession(pre.callerId)?.project ?? null : null;
    res.status(200).json({
      id,
      path: found.path,
      baseUrl: found.hasBackend ? `${selfOriginOf(req)}/plugins/${encodeURIComponent(id)}` : null,
      caller: { sessionId: pre.callerId, project },
      members: found.members,
    });
  }

  // GET would be the SSE long-poll channel for server→client notifications.
  // Server messages ride only on a POSTed tools/call's own SSE response, so
  // reject explicitly rather than hanging the client.
  const getRejected = (_req: express.Request, res: express.Response) => {
    res.status(405).json({ error: 'GET /mcp not supported — server notifications ride only on a POSTed tools/call\'s text/event-stream response' });
  };

  // Express 4 does not catch a rejected async handler: an escaped rejection
  // would be unhandled and take the process down. Every async route goes
  // through this, so a stray one reaches the error middleware below instead.
  const safe = (fn: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
    (req, res, next) => { fn(req, res).catch(next); };

  // The literal `tools` routes come first: a public sessionId is hex, so it is
  // never the word `tools`.
  r.post('/', safe((req, res) => rpcRoute(req, res, undefined)));
  r.get('/', getRejected);
  r.get('/tools', safe((req, res) => restListing(req, res, undefined)));
  r.post('/tools', safe((req, res) => restCall(req, res, undefined, undefined)));
  r.post('/tools/:name', safe((req, res) => restCall(req, res, undefined, req.params.name)));
  r.post('/:sid', safe((req, res) => rpcRoute(req, res, req.params.sid)));
  r.get('/:sid', getRejected);
  r.get('/:sid/tools', safe((req, res) => restListing(req, res, req.params.sid)));
  r.post('/:sid/tools', safe((req, res) => restCall(req, res, req.params.sid, undefined)));
  r.post('/:sid/tools/:name', safe((req, res) => restCall(req, res, req.params.sid, req.params.name)));
  r.post('/:sid/run-result', safe((req, res) => runResult(req, res, req.params.sid)));
  r.post('/:sid/run-agent', safe((req, res) => runAgent(req, res, req.params.sid)));
  r.get('/:sid/run-modules/:id', safe((req, res) => runModule(req, res, req.params.sid, req.params.id)));

  // Nothing under /mcp falls through to the web UI's HTML.
  r.all('*', (req, res) => {
    res.status(404).json({ ok: false, code: 'ROUTE_UNKNOWN', reason: `no MCP route ${req.method} ${capEcho(req.path, URL_ECHO_CAP)}` });
  });

  // Answers every error that reaches the router (a refused body, or a stray
  // rejection from an async route) in the shape of the route asked, never as
  // Express's HTML page.
  r.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) { next(err); return; }
    const rest = /^\/(?:[^/]+\/)?tools(?:\/|$)/.test(req.path) || /^\/[^/]+\/run-(?:result|agent)$/.test(req.path) || /^\/[^/]+\/run-modules\/[^/]+$/.test(req.path);
    const fault = bodyParserFault(err);
    if (fault) {
      if (rest) { restFault(res, fault.status, fault.code, fault.reason); return; }
      res.status(fault.status).json(rpcError(null, fault.rpcCode, fault.reason, { ok: false, code: fault.code, reason: fault.reason }));
      return;
    }
    const reason = errMessage(err) ?? 'internal error';
    console.error(`mcp: ${req.method} ${req.path} failed:`, reason);
    if (rest) { restFault(res, 500, 'INTERNAL', reason); return; }
    // The text format's -32603 carries no data, as dispatch's does.
    const json = req.query.format !== 'text';
    res.status(500).json(rpcError(null, -32603, reason,
      json ? { ok: false, code: 'INTERNAL', reason: capEcho(reason, JSON_ECHO_CAP) } : undefined,
      json ? JSON_ECHO_CAP : ECHO_CAP));
  });

  return r;
}
