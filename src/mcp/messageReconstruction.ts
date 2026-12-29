// What get_recent_messages adds to src/reconstructMessages.ts: merges the
// in-memory ring with the on-disk transcript tail, selects the trailing turn, and
// renders tool_use inputs as a per-argument descriptor unless the caller asked
// for them verbatim. All of that and the oldest-first ordering are a documented
// MCP contract (docs/protocol/mcp-results.md and the tool description in
// src/mcp/tools.ts), as are the metadata block shape and omittedToolOnly counting
// that ./handlers.ts implements on this output; keep them unchanged.

import type { TranscriptPlacement } from '../projects.ts';
import { loadPersistedTranscript } from '../transcript.ts';
// One-directional edge into the archive stamper (eventArchive.ts imports
// nothing from this module), so the disk-replay seq space is stamped in exactly
// one place for both the paging and the message-selection reads.
import { stampArchiveEvents } from '../eventArchive.ts';
import type { InstanceLike } from '../instanceTypes.ts';
import { isOuterUserEcho } from '../parser.ts';
import { reconstructMessages, type ReconBlockOut, type ReconEvent, type ReconMessage } from '../reconstructMessages.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';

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
