// Message-reconstruction engine for get_recent_messages. Rebuilds ordered
// assistant messages from a UI-event array (ring or disk-replayed), merges the
// in-memory ring with the on-disk transcript tail, and renders tool_use inputs
// as a per-argument descriptor unless the caller asked for them verbatim. The
// ring-vs-disk merge, inputTruncated / descriptor rendering and oldest-first
// ordering are a documented MCP contract (docs/protocol/mcp-results.md and the
// tool description in src/mcp/tools.ts), as are the metadata block shape and
// omittedToolOnly counting that ./handlers.ts implements on this output; keep
// them unchanged.

import type { TranscriptPlacement } from '../projects.ts';
import { loadPersistedTranscript } from '../transcript.ts';
// One-directional edge into the archive stamper (eventArchive.ts imports
// nothing from this module), so the disk-replay seq space is stamped in exactly
// one place for both the paging and the message-selection reads.
import { stampArchiveEvents } from '../eventArchive.ts';
import type { InstanceLike } from '../instanceTypes.ts';
import { isOuterUserEcho } from '../parser.ts';
import { pluginAuthor } from '../../shared/promptOrigin.ts';
import { isNarration, type BlockProbe } from '../narration.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import { normalizeQuestions, type Question } from '../../shared/userQuestionAnswers.ts';

// Per-message text cap for get_recent_messages raw blocks — mirror
// project_read/project_diff's bounded-output pattern so no tool can emit an
// unbounded body.
export const MSG_TEXT_CAP = 32 * 1024;
// Per-ARGUMENT cap for the default (descriptor) rendering of a tool_use input.
// The default read is for orientation, so this only has to hold a call's
// pointers whole (a file_path, or a command or pattern of a few hundred bytes),
// not its payload, which is one includeToolCalls:true away.
export const TOOL_ARG_VALUE_CAP = 512;
// Bound on the trailing on-disk events get_recent_messages reconstructs, so a
// multi-MB session jsonl can't make the call pathological. The few messages the
// `count` cap allows fit comfortably.
const DISK_REPLAY_TAIL_CAP = 5000;

// Cap a string to `cap` bytes, returning { text, truncated }.
export function capText(s: unknown, cap: number): { text: string; truncated: boolean } {
  const str = typeof s === 'string' ? s : '';
  if (Buffer.byteLength(str, 'utf8') <= cap) return { text: str, truncated: false };
  return { text: Buffer.from(str, 'utf8').subarray(0, cap).toString('utf8'), truncated: true };
}

// A ring/archive event. `_seq` is required because every ring event carries it;
// the boundary into this type is a single cast in reconstructMessages
// (`events as ReconEvent[]`).
type ReconEvent = UiEvent & { _seq: number };

// A block inside a reconstructed message's `blocks` array — either a
// `tool_use` (from the delta or reconciled path) or a `thinking` block.
interface ReconBlockOut {
  type: string;
  name?: unknown;
  input?: unknown;
  toolUseId?: unknown;
  text?: unknown;
}

// A content block from a reconciled `assistant_message` envelope (JSON-shaped).
interface ReconBlock {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  input?: Record<string, unknown> | null;
  id?: unknown;
  thinking?: unknown;
}

// The user, or a plugin by id, whichever way it sent the prompt.
type PromptedBy = 'human' | `plugin:${string}`;

// A reconstructed assistant message.
export interface ReconMessage {
  msgId: string;
  text: string;
  blocks?: Array<ReconBlockOut>;
  hasToolUse: boolean;
  plan?: string;
  planPath?: string;
  questions?: Question[];
  // The message's narration blocks (src/narration.ts), each trimmed, joined by
  // a blank line. Never in blocks[] and never gated by includeThinking.
  narration?: string;
  // Who wrote the latest prompt before the message, when not its conductor (promptedByIds).
  promptedBy?: PromptedBy;
  textSeq?: number;
  planSeq?: number;
  questionsSeq?: number;
  narrationSeq?: number;
}

// Reconstruct ordered assistant messages from an event array (ring or disk-
// replayed — both carry the same UI-event shape). Collects distinct top-level
// msgIds (skipping sub-agent content) then rebuilds each message.
export function reconstructMessages(events: UiEvent[], includeThinking: boolean): ReconMessage[] {
  const ring = events as ReconEvent[];
  // A submitted plan and its file are resolved upstream onto the `plan_request`
  // event (src/planFile.ts), never re-derived here. That event carries no msgId,
  // so it joins its message by toolUseId.
  const plans = new Map<string, SubmittedPlan>();
  for (const ev of ring) {
    if (ev.parentToolUseId) continue;
    if (ev.kind !== 'plan_request') continue;
    const p = (ev as { planPath?: unknown }).planPath;
    const t = (ev as { plan?: unknown }).plan;
    const planPath = typeof p === 'string' && p ? p : null;
    const plan = typeof t === 'string' && t ? t : null;
    if (typeof ev.toolUseId === 'string' && (planPath || plan)) plans.set(ev.toolUseId, { planPath, plan });
  }
  const seen = new Set<string>();
  const reverseIds: string[] = [];
  for (let i = ring.length - 1; i >= 0; i--) {
    const ev = ring[i];
    if (ev.parentToolUseId) continue; // ignore sub-agent content
    if (!('msgId' in ev) || !ev.msgId) continue;
    if (ev.kind !== 'text_delta' && ev.kind !== 'text_end'
        && ev.kind !== 'assistant_message' && ev.kind !== 'tool_use'
        && !(ev.kind === 'thinking_delta' && ev.narration)) continue;
    if (seen.has(ev.msgId)) continue;
    seen.add(ev.msgId);
    reverseIds.push(ev.msgId);
  }
  const orderedIds = reverseIds.reverse();
  const promptedBy = promptedByIds(ring);
  return orderedIds.map(msgId => {
    const m = buildMessageFromRing(ring, msgId, includeThinking, plans);
    const by = promptedBy.get(msgId);
    if (by) m.promptedBy = by;
    return m;
  });
}

// Who wrote the latest outer prompt before each top-level msgId's first event,
// by the rule in docs/protocol/mcp-results.md → `promptedBy`.
function promptedByIds(events: ReconEvent[]): Map<string, PromptedBy> {
  const out = new Map<string, PromptedBy>();
  const decided = new Set<string>();
  let last: PromptedBy | null = null;
  for (const ev of events) {
    if (isOuterUserEcho(ev)) {
      if (ev.cliInjected || ev.skillLoad || ev.compactSummary) continue;
      const plugin = pluginAuthor(ev.author);
      last = plugin !== null ? `plugin:${plugin}` : ev.author === 'human' ? 'human' : null;
      continue;
    }
    if (ev.parentToolUseId || !('msgId' in ev) || !ev.msgId || decided.has(ev.msgId)) continue;
    decided.add(ev.msgId);
    if (last) out.set(ev.msgId, last);
  }
  return out;
}

// Disk fallback: merge the transcript tail's messages with the ring's by msgId.
// The ring entry wins on a collision, being freshest or in flight. Returns null
// when no transcript loads, so the caller degrades to ring-only.
export async function mergeRecentWithDisk(inst: InstanceLike, ringMessages: ReconMessage[], includeThinking: boolean): Promise<ReconMessage[] | null> {
  const result = await loadPersistedTranscript({
    place: inst.transcriptPlace, sessionId: inst.backingSessionId as string, seqHint: 0,
  }).catch(() => null);
  if (!result) return null;
  let diskEvents: UiEvent[] = [];
  for (const line of result.lines) for (const ev of line.events) diskEvents.push(ev);
  if (diskEvents.length > DISK_REPLAY_TAIL_CAP) diskEvents = diskEvents.slice(-DISK_REPLAY_TAIL_CAP);
  const diskMessages = reconstructMessages(diskEvents, includeThinking);
  // Ordered merge by msgId: disk first (chronological), ring overrides in place
  // / appends newer (Map keeps first-insert position, updates value).
  const byId = new Map<string, ReconMessage>();
  for (const m of diskMessages) byId.set(m.msgId, m);
  for (const m of ringMessages) byId.set(m.msgId, m);
  return [...byId.values()];
}

// Keep one argument verbatim when small, else replace it with a marker. A value
// is kept or replaced WHOLE, never recursed into, which bounds a huge array of
// individually small elements. A string is measured in raw utf8 bytes, so the
// marker's count compares against a file on disk; anything else as JSON.
function describeArg(v: unknown, argCap: number): { value: unknown; omitted: boolean } {
  if (typeof v === 'string') {
    const bytes = Buffer.byteLength(v, 'utf8');
    if (bytes <= argCap) return { value: v, omitted: false };
    return { value: `[omitted: string, ${bytes} bytes]`, omitted: true };
  }
  // `?? 'null'` because JSON.stringify(undefined) returns undefined, not a
  // string — an explicitly-undefined argument would otherwise throw in
  // Buffer.byteLength. Tool inputs come from JSON.parse of the CLI stream, so
  // BigInt / circular values cannot occur here.
  const json = JSON.stringify(v) ?? 'null';
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= argCap) return { value: v, omitted: false };
  if (Array.isArray(v)) return { value: `[omitted: array, ${v.length} items, ${bytes} bytes of JSON]`, omitted: true };
  if (v && typeof v === 'object') {
    return { value: `[omitted: object, ${Object.keys(v).length} keys, ${bytes} bytes of JSON]`, omitted: true };
  }
  return { value: `[omitted: ${bytes} bytes of JSON]`, omitted: true };
}

// Per-argument descriptor for a whole tool_use input, preserving key order.
function describeToolInput(input: Record<string, unknown> | null | undefined, argCap: number): { input: unknown; omitted: boolean } {
  if (!input || typeof input !== 'object') return { input: input ?? null, omitted: false };
  const out: Record<string, unknown> = {};
  let omitted = false;
  for (const [k, v] of Object.entries(input)) {
    const d = describeArg(v, argCap);
    out[k] = d.value;
    if (d.omitted) omitted = true;
  }
  return { input: out, omitted };
}

// Cap a block's large field for the metadata block. `verbatim` is the caller's
// includeToolCalls. `cap` applies on BOTH paths, so a descriptor of an input
// with dozens of keys cannot grow past it either.
export function capBlockInput(b: ReconBlockOut, verbatim: boolean, cap = MSG_TEXT_CAP, argCap = TOOL_ARG_VALUE_CAP) {
  if (b.type === 'tool_use') {
    const described = verbatim ? { input: b.input ?? null, omitted: false } : describeToolInput(b.input as Record<string, unknown> | null | undefined, argCap);
    const json = JSON.stringify(described.input ?? null);
    const { text, truncated } = capText(json, cap);
    return {
      type: 'tool_use', name: b.name, toolUseId: b.toolUseId,
      input: truncated ? text : described.input,
      inputTruncated: truncated || described.omitted,
    };
  }
  if (b.type === 'thinking') {
    const { text, truncated } = capText(b.text ?? '', cap);
    return { type: 'thinking', text, inputTruncated: truncated };
  }
  return b;
}

// A reconstructed message carries prose for the reader: text, or narration.
function hasProse(m: ReconMessage): boolean {
  return (m.text ?? '').length > 0 || !!m.narration;
}

// A reconstructed message carries an actionable plan or questions (hoisted from
// an ExitPlanMode / AskUserQuestion tool_use).
export function hasPlanOrQuestions(m: ReconMessage): boolean {
  return !!m.plan || !!m.planPath || (Array.isArray(m.questions) && m.questions.length > 0);
}

// What bondTrailingTurn needs to scope its walk-back to one turn.
// `turnBoundarySeqs` are not only turn_end seqs: see ringTurnIndex and
// diskTurnIndex.
export interface TurnIndex {
  firstSeqByMsgId: Map<string, number>;
  turnBoundarySeqs: number[];
}

// Index the ring for bonding. A ring holding replayed history carries
// `turn_boundary` too. The current turn's messages are always in the ring (they
// just streamed), so this index serves even a message list from the disk merge.
export function ringTurnIndex(ring: ReconEvent[]): TurnIndex {
  const firstSeqByMsgId = new Map<string, number>();
  const turnBoundarySeqs: number[] = [];
  for (const ev of ring) {
    if (ev.parentToolUseId) continue;
    if (ev.kind === 'turn_end' || ev.kind === 'turn_boundary') { if (ev._seq != null) turnBoundarySeqs.push(ev._seq); continue; }
    if ('msgId' in ev && ev.msgId && ev._seq != null && !firstSeqByMsgId.has(ev.msgId)) {
      firstSeqByMsgId.set(ev.msgId, ev._seq);
    }
  }
  return { firstSeqByMsgId, turnBoundarySeqs };
}

// The same index over DISK-replayed events. The CLI never persists `turn_end`, so
// ringTurnIndex would miss where each prompted turn starts and pull a previous
// turn's plan into the bond. Here an outer `user_echo` is the boundary, and
// `turn_boundary` marks an unprompted turn (a background task's notification),
// which has no echo.
export function diskTurnIndex(events: ReconEvent[]): TurnIndex {
  const firstSeqByMsgId = new Map<string, number>();
  const turnBoundarySeqs: number[] = [];
  for (const ev of events) {
    if (ev.parentToolUseId) continue;
    if (isOuterUserEcho(ev) || ev.kind === 'turn_boundary') { if (ev._seq != null) turnBoundarySeqs.push(ev._seq); continue; }
    if ('msgId' in ev && ev.msgId && ev._seq != null && !firstSeqByMsgId.has(ev.msgId)) {
      firstSeqByMsgId.set(ev.msgId, ev._seq);
    }
  }
  return { firstSeqByMsgId, turnBoundarySeqs };
}

// Reconstruct a NON-LIVE session's recent messages from its persisted jsonl (the
// `{disk}` branch of getInstOrDisk). Returns null when no transcript loads, so
// the caller degrades to its empty-result path. The tail slice leaves seqs that
// don't start at 0; bondTrailingTurn only compares them.
export async function loadDiskSelection({ place, backingSessionId, includeThinking }: {
  place: TranscriptPlacement; backingSessionId: string; includeThinking: boolean;
}): Promise<{ messages: ReconMessage[]; turnIndex: TurnIndex } | null> {
  const result = await loadPersistedTranscript({ place, sessionId: backingSessionId, seqHint: 0 }).catch(() => null);
  if (!result) return null;
  let events: ReconEvent[] = stampArchiveEvents(result.lines) as ReconEvent[];
  if (events.length > DISK_REPLAY_TAIL_CAP) events = events.slice(-DISK_REPLAY_TAIL_CAP);
  return { messages: reconstructMessages(events, includeThinking), turnIndex: diskTurnIndex(events) };
}

// Default-count selection (get_recent_messages and the wake fold): the trailing
// slice of `filtered` (oldest-first). A pure-prose last message is bonded back to
// the nearest plan/question message of the SAME TURN, so trailing prose cannot
// hide what the conductor must act on.
export function bondTrailingTurn(filtered: ReconMessage[], ringTurn: TurnIndex): ReconMessage[] {
  const lastIdx = filtered.length - 1;
  const last = filtered[lastIdx];
  if (!last) return filtered;
  const lastIsPureProse = !hasPlanOrQuestions(last) && hasProse(last);
  if (!lastIsPureProse) return [last];
  const lastFirstSeq = ringTurn.firstSeqByMsgId.get(last.msgId);
  if (lastFirstSeq == null) return [last]; // last off-ring (shouldn't happen) — no bond
  // Turn boundary = the largest boundary seq strictly before the last message's
  // start; messages at/below it belong to an earlier turn.
  let boundary = -1;
  for (const s of ringTurn.turnBoundarySeqs) if (s < lastFirstSeq && s > boundary) boundary = s;
  let startIdx = lastIdx;
  for (let i = lastIdx - 1; i >= 0; i--) {
    const fs = ringTurn.firstSeqByMsgId.get(filtered[i].msgId);
    if (fs == null || fs <= boundary) break;    // crossed the turn boundary / off-ring
    startIdx = i;
    if (hasPlanOrQuestions(filtered[i])) break;  // include the plan/question msg and stop
  }
  // Only bond if we actually reached a plan/question message this turn.
  if (startIdx === lastIdx || !hasPlanOrQuestions(filtered[startIdx])) return [last];
  return filtered.slice(startIdx);
}

// What a plan_request says of its ExitPlanMode call; never both null.
interface SubmittedPlan { planPath: string | null; plan: string | null }

// Message-level fields hoisted OUT of a tool_use block. Shared by both passes
// of buildMessageFromRing: the delta pass writes them first, and if reconciled
// envelopes exist that pass may overwrite them with the same values.
interface HoistTarget {
  plan: string | null;
  planPath: string | null;
  questions: Question[] | null;
}

// One pass's arrival-order counter plus the position stamped on each segment.
// PER PASS, never shared: the delta pass and the reconciled pass number their
// segments on independent counters.
interface SegmentSeqs {
  next: number;
  textSeq: number | null;
  planSeq: number | null;
  questionsSeq: number | null;
  narrationSeq: number | null;
}

// Hoist an ExitPlanMode / AskUserQuestion tool_use out of a message's blocks[]
// into the message-level plan / planPath / questions fields, stamping the
// segment's arrival position on this pass's counter.
//
// The questions are the model's raw tool input; they are normalised here, once,
// so every MCP reader (rendering and answer_question alike) walks the same
// position-preserving shape.
//
// Returns true when the block WAS hoisted — the caller must then NOT also push
// it into blocks[] ("not duplicated in blocks[]", the contract in mcp/tools.ts).
// The flag is per CALL, never derived from `out`: a second pass seeing an
// unhoistable ExitPlanMode still pushes it even though the first pass already
// filled `out.plan`.
//
// A path with no text counts as hoisted too: otherwise the ExitPlanMode block
// ALSO lands in blocks[], and planSeq is never assigned, so the plan segment
// sorts last instead of in arrival order.
function hoistPlanAndQuestions(
  name: unknown,
  input: Record<string, unknown> | null | undefined,
  id: unknown,
  plans: Map<string, SubmittedPlan>,
  out: HoistTarget,
  seqs: SegmentSeqs,
): boolean {
  let hoisted = false;
  if (name === 'ExitPlanMode') {
    // The event's text wins: the input can carry the plan file as it stood
    // before the message's own Write ran.
    const submitted = typeof id === 'string' ? plans.get(id) : undefined;
    const p = submitted?.plan ?? input?.plan;
    if (typeof p === 'string' && p.length > 0) { out.plan = p; hoisted = true; }
    if (submitted?.planPath) { out.planPath = submitted.planPath; hoisted = true; }
    if (hoisted && seqs.planSeq === null) seqs.planSeq = seqs.next++;
  } else if (name === 'AskUserQuestion') {
    const q = input?.questions;
    if (Array.isArray(q) && q.length > 0) { out.questions = normalizeQuestions(q); hoisted = true; }
    if (hoisted && seqs.questionsSeq === null) seqs.questionsSeq = seqs.next++;
  }
  return hoisted;
}

function buildMessageFromRing(ring: ReconEvent[], targetMsgId: string, includeThinking = false, plans: Map<string, SubmittedPlan> = new Map()): ReconMessage {
  const byBlock = new Map<number, string>();
  const blockOrder: number[] = [];
  const otherBlocks: ReconBlockOut[] = []; // tool_use blocks etc, for context
  let hasToolUse = false;
  // Content blocks of every assistant_message envelope for this msgId, in arrival
  // order. `idx` is the message-level block index, null when the envelope has no
  // finite blockIdx: such blocks get no reconciled narration verdict.
  let assistantContent: Array<{ idx: number | null; block: ReconBlock }> | null = null;
  // SHARED across both passes below — the delta pass writes these first and the
  // reconciled pass, if it runs, writes into the same object.
  const hoist: HoistTarget = { plan: null, planPath: null, questions: null };
  // The delta pass's segment positions, so the body renderer (handlers.ts) can
  // interleave prose, plan and questions in the order the blocks occurred.
  const d: SegmentSeqs = { next: 0, textSeq: null, planSeq: null, questionsSeq: null, narrationSeq: null };
  // Narration as the delta stream flagged it (the live parser, or transcript
  // replay), by blockIdx in arrival order — the only source for disk-replayed
  // events, which carry no assistant_message.
  const narrationByBlock = new Map<number, string>();
  for (const ev of ring) {
    if (ev.parentToolUseId) continue;
    if (!('msgId' in ev) || ev.msgId !== targetMsgId) continue;
    if (ev.kind === 'text_delta') {
      const idx = ev.blockIdx as number; // text_delta always carries blockIdx
      if (!byBlock.has(idx)) {
        byBlock.set(idx, '');
        blockOrder.push(idx);
        if (d.textSeq === null) d.textSeq = d.next++;
      }
      byBlock.set(idx, (byBlock.get(idx) ?? '') + (ev.text ?? ''));
    } else if (ev.kind === 'thinking_delta' && ev.narration) {
      if (d.narrationSeq === null) d.narrationSeq = d.next++;
      narrationByBlock.set(ev.blockIdx, (narrationByBlock.get(ev.blockIdx) ?? '') + ev.text);
    } else if (ev.kind === 'tool_use') {
      hasToolUse = true;
      if (!hoistPlanAndQuestions(ev.name, ev.input, ev.toolUseId, plans, hoist, d)) {
        otherBlocks.push({ type: 'tool_use', name: ev.name, input: ev.input, toolUseId: ev.toolUseId });
      }
    } else if (ev.kind === 'assistant_message') {
      const content = ev.message?.content;
      if (Array.isArray(content) && content.length) {
        const base = Number.isFinite(ev.blockIdx) ? ev.blockIdx : null;
        (assistantContent ??= []).push(...(content as ReconBlock[]).map((block, i) => ({ idx: base === null ? null : base + i, block })));
      }
    }
  }
  // Reconciled assistant_message envelopes, when any arrived, are authoritative
  // over the delta accumulation (the ring may have trimmed deltas). A message may
  // come as one multi-block envelope or as one envelope per block sharing the
  // msgId; concatenating in arrival order matches block order for both.
  if (assistantContent) {
    const textParts: string[] = [];
    const blocks: ReconBlockOut[] = [];
    // A FRESH counter — the delta pass's positions live on `d` and are never
    // comparable by value against these.
    const r: SegmentSeqs = { next: 0, textSeq: null, planSeq: null, questionsSeq: null, narrationSeq: null };
    const narrationParts: string[] = [];
    // Adjacency is by block index, never by position in the merged list: an
    // envelope the ring dropped leaves a gap, and a block across that gap is
    // not the one immediately before.
    const byIdx = new Map<number, ReconBlock>();
    for (const { idx, block } of assistantContent) if (idx !== null) byIdx.set(idx, block);
    for (const { idx, block } of assistantContent) {
      const probe = reconProbe(block);
      const prevBlock = idx === null ? undefined : byIdx.get(idx - 1);
      if (isNarration(prevBlock && reconProbe(prevBlock), probe)) {
        narrationParts.push(probe.text);
        if (r.narrationSeq === null) r.narrationSeq = r.next++;
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
        if (r.textSeq === null) r.textSeq = r.next++;
      } else if (block?.type === 'tool_use') {
        hasToolUse = true;
        if (!hoistPlanAndQuestions(block.name, block.input, block.id, plans, hoist, r)) {
          blocks.push({ type: 'tool_use', name: block.name, input: block.input, toolUseId: block.id });
        }
      } else if (block?.type === 'thinking' && includeThinking) {
        blocks.push({ type: 'thinking', text: (block.thinking ?? '') as string });
      }
    }
    let text = textParts.join('');
    // Never regress below what the deltas captured: prefer them when the envelopes
    // carried no text block. Their position is on `d`'s counter, not comparable with
    // r's, so pin -1, which sorts before every r position. That includes text with no
    // envelope that streamed after an enveloped plan, questions or narration block:
    // it sorts before that block.
    if (!text) { text = blockOrder.map(idx => byBlock.get(idx) ?? '').join(''); if (text) r.textSeq = -1; }
    // The same never-regress rule for narration, for the same reason (e.g. the
    // redacted predecessor's envelope evicted from the ring while the deltas
    // survived) and with the same -1 pin.
    let narration = joinNarration(narrationParts);
    if (!narration) { narration = joinNarration([...narrationByBlock.values()]); if (narration) r.narrationSeq = -1; }
    return { msgId: targetMsgId, text, ...(blocks.length ? { blocks } : {}), hasToolUse,
      ...(hoist.plan ? { plan: hoist.plan } : {}),
      ...(hoist.planPath ? { planPath: hoist.planPath } : {}),
      ...(hoist.questions ? { questions: hoist.questions } : {}),
      ...(r.textSeq !== null ? { textSeq: r.textSeq } : {}),
      ...(r.planSeq !== null ? { planSeq: r.planSeq } : {}),
      ...(r.questionsSeq !== null ? { questionsSeq: r.questionsSeq } : {}),
      ...(narration ? { narration } : {}),
      ...(narration && r.narrationSeq !== null ? { narrationSeq: r.narrationSeq } : {}) };
  }
  const narration = joinNarration([...narrationByBlock.values()]);
  const text = blockOrder.map(idx => byBlock.get(idx) ?? '').join('');
  return { msgId: targetMsgId, text, ...(otherBlocks.length ? { blocks: otherBlocks } : {}), hasToolUse,
    ...(hoist.plan ? { plan: hoist.plan } : {}),
    ...(hoist.planPath ? { planPath: hoist.planPath } : {}),
    ...(hoist.questions ? { questions: hoist.questions } : {}),
    ...(d.textSeq !== null ? { textSeq: d.textSeq } : {}),
    ...(d.planSeq !== null ? { planSeq: d.planSeq } : {}),
    ...(d.questionsSeq !== null ? { questionsSeq: d.questionsSeq } : {}),
    ...(narration ? { narration } : {}),
    ...(narration && d.narrationSeq !== null ? { narrationSeq: d.narrationSeq } : {}) };
}

// What the narration rule reads off a reconciled envelope block.
function reconProbe(block: ReconBlock | null | undefined): BlockProbe {
  const type = typeof block?.type === 'string' ? block.type : null;
  const raw = type === 'thinking' ? block?.thinking : block?.text;
  return { type, text: typeof raw === 'string' ? raw : '' };
}

// A message's narration field: each block trimmed, empties dropped, joined by a
// blank line.
function joinNarration(parts: string[]): string {
  return parts.map(p => p.trim()).filter(Boolean).join('\n\n');
}
