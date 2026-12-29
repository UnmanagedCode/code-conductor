// Persisted-session helpers: replay of a place's
// `<transcriptRoot>/<encoded-cwd>/<sid>.jsonl` into the orchestrator's UI events,
// and best-effort append of the `last-prompt` and `permission-mode` markers that
// claude --resume's picker uses. Nothing here reaches into an Instance: callers
// pass what is needed and get data back.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sessionFilePath, subAgentDirPath, type TranscriptPlacement } from './projects.ts';
import { MODES } from './sessionModes.ts';
import {
  consolidateUserContent, isSoftInterruptContent, isInterruptMarkerContent,
  isTaskNotificationContent, isLocalCommandCaveatLine, attachSkillLoad, stampCliInjected,
  stampCompactSummary, compactionEvent,
  type WireEnvelope, type WireContentBlock, type PendingSkillLoad,
} from './parser.ts';
import { PlanFileTracker, planPathFromInput, type PlanFile } from './planFile.ts';
import { isNarration, type BlockProbe } from './narration.ts';
import type { UiEvent, UiEventOf } from '../shared/uiEvent.ts';
import { QuestionAnswerCorrelator } from './questionAnswerStamp.ts';
import { hookContextEventsFromAttachment } from './hookContext.ts';
import { taskNotificationFromEnqueue, turnBoundaryFromDelivery } from './taskNotification.ts';
import { getModelSwitchesForSegment, type ModelSwitchEntry } from './sessionStore.ts';
import { errCode } from '../shared/basics.ts';

// A WireEnvelope plus the fields the CLI writes only to disk. The CLI owns the
// format, so every value is narrowed at point of use.
export interface PersistedLine extends WireEnvelope {
  uuid?: unknown;
  sessionId?: unknown;
  isSidechain?: boolean;
  // `prompt` on a queued_command; the rest on a hook_additional_context.
  attachment?: { type?: unknown; prompt?: unknown; hookEvent?: unknown; hookName?: unknown; toolUseID?: unknown; content?: unknown } | null;
  toolUseResult?: { agentId?: string } | null;
  // A `queue-operation` line's.
  operation?: unknown;
  content?: unknown;
}

// The subset of a persisted assistant line's `message.usage` that the replay
// reads as a context-size snapshot (see PersistedTranscript's header note).
interface PersistedUsage {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

// Whether replaying this line emits a `user_echo`. Rewind/fork count prompts
// with it, so it must match the event stream's Nth user_echo: keep it in step
// with `replayPersistedLine` and the live `parser.ts:_handleUser`. A mid-turn
// prompt is persisted as a queued_command attachment, counted when its `prompt`
// is the array `inst.prompt()` wrote; a string `prompt` is CLI-internal.
export function isPureUserPromptLine(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const line = obj as PersistedLine;
  if (line.isSidechain) return false;
  if (line.type === 'user') {
    const content = line.message?.content;
    // A wind-down steer (SOFT_INTERRUPT_MARKER) is an annotation, not a prompt;
    // counting it would shift fork/rewind indices.
    if (isSoftInterruptContent(content)) return false;
    // The CLI's post-abort marker line — a soft_interrupted annotation, not a
    // prompt. Every ⏸/⏹ stop leaves one, so counting it would shift indices.
    if (isInterruptMarkerContent(content)) return false;
    // Background-task completion ping — dropped silently, never a
    // user_echo. See parser.ts:_handleUser.
    if (isTaskNotificationContent(content)) return false;
    // The CLI's local-command caveat — its `<command-name>` line is the prompt.
    if (isLocalCommandCaveatLine(line)) return false;
    if (typeof content === 'string') return content.length > 0;
    if (!Array.isArray(content)) return false;
    // An author marker block (src/promptAuthor.ts) never stands alone: a marked
    // line also carries the prompt's own text block, so counting either is safe.
    return content.some((b) => b && b.type === 'text' && typeof b.text === 'string');
  }
  if (line.type === 'attachment' && line.attachment?.type === 'queued_command') {
    const prompt = line.attachment.prompt;
    if (!Array.isArray(prompt)) return false;
    if (isSoftInterruptContent(prompt)) return false; // system annotation, not a user_echo
    return prompt.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0);
  }
  return false;
}

// The UI events one persisted jsonl object would have produced live.
// `seqHint` makes a stable msgId for a message with neither `id` nor `uuid`:
// passing the ring's next seq keeps replays reproducible across reruns.
export function replayPersistedLine(
  obj: unknown,
  { seqHint = 0, parentToolUseId = null, allowSidechain = false, blockCursor = null, pendingSkillLoads = null, planFiles = null, failedToolUses = null }: {
    seqHint?: number;
    parentToolUseId?: string | null;
    allowSidechain?: boolean;
    blockCursor?: Map<string, BlockCursor> | null;
    pendingSkillLoads?: PendingSkillLoad[] | null;
    planFiles?: PlanFileTracker | null;
    failedToolUses?: ReadonlySet<string> | null;
  } = {},
): UiEvent[] {
  const events: UiEvent[] = [];
  const line = obj as PersistedLine;
  const tagAndReturn = (): UiEvent[] => {
    // Mirror parser.handleObject's contract: every emitted UI event carries a
    // parentToolUseId (null when there's no enclosing sub-agent), so consumers
    // never have to distinguish undefined vs null.
    for (const ev of events) {
      if (!('parentToolUseId' in ev)) ev.parentToolUseId = parentToolUseId;
    }
    return events;
  };
  if (!obj || typeof obj !== 'object') return events;
  // Input hygiene for the CLI-owned format, not backwards compat: old parent
  // jsonls hold sub-agent traces inline, which the CLI now writes to
  // `subagents/`. A sub-agent file's replay opts in via allowSidechain.
  if (line.isSidechain && !allowSidechain) return events;

  // Plan-file binding ends at a genuine user prompt, in every shape
  // isPureUserPromptLine accepts. Testing for array content instead would fire
  // on the tool_result line after a plan-file Write, unbinding the file from the
  // ExitPlanMode that follows, and would miss a string-content prompt.
  if (planFiles && isPureUserPromptLine(line)) planFiles.noteTurnBoundary();

  if (line.type === 'user') {
    const msg = line.message ?? {};
    const content = msg.content;
    // Soft-interrupt steer (historical jsonls) or the CLI's post-abort marker
    // — both show as a system annotation, not a user bubble.
    if (isSoftInterruptContent(content) || isInterruptMarkerContent(content)) {
      events.push({ kind: 'system', subtype: 'soft_interrupted' });
      return tagAndReturn();
    }
    // Background-task completion ping, written when it was DELIVERED: the first
    // line of the unprompted turn the CLI runs for it. Never a user_echo (live
    // produced none) and never the notification itself (rebuilt from its
    // `queue-operation` enqueue below). The jsonl keeps no turn end, so this
    // line's `turn_boundary` is all that separates that turn from the one before.
    if (isTaskNotificationContent(content)) {
      events.push(turnBoundaryFromDelivery(content));
      return tagAndReturn();
    }
    // The CLI's local-command caveat — never a bubble, same as live.
    if (isLocalCommandCaveatLine(line)) return tagAndReturn();
    if (typeof content === 'string') {
      const echo = stampCliInjected([{ kind: 'user_echo', text: content }], line);
      events.push(...(line.isCompactSummary === true ? stampCompactSummary(echo) : echo));
      return tagAndReturn();
    }
    if (Array.isArray(content)) {
      const userEvents = consolidateUserContent(content);
      attachSkillLoad(userEvents, line, pendingSkillLoads);
      stampCliInjected(userEvents, line);
      for (const ev of userEvents) events.push(ev);
    }
    return tagAndReturn();
  }

  // The same `compaction` event as live. A `system` event here would break the
  // replayed-system-subtypes invariant the event archive relies on
  // (neverPersisted, src/eventArchive.ts).
  if (line.type === 'system' && line.subtype === 'compact_boundary') {
    events.push(compactionEvent(line));
    return tagAndReturn();
  }

  if (line.type === 'attachment' && line.attachment?.type === 'queued_command') {
    // A mid-turn prompt, replayed as the `user_echo` inst.prompt() emitted live.
    // A string `prompt` is CLI-internal and never echoed; a notification's event
    // comes from its enqueue, below.
    const prompt = line.attachment.prompt;
    if (!Array.isArray(prompt)) return tagAndReturn();
    if (isSoftInterruptContent(prompt)) {
      events.push({ kind: 'system', subtype: 'soft_interrupted' });
      return tagAndReturn();
    }
    // queued_command prompts are orchestrator-authored text blocks (no
    // tool_result), so consolidateUserContent emits just the one user_echo.
    const queuedEvents = consolidateUserContent(prompt);
    // A queued prompt is a genuine turn boundary: its line carries no injection
    // marker, so this expires any pending Skill load.
    attachSkillLoad(queuedEvents, line, pendingSkillLoads);
    for (const ev of queuedEvents) events.push(ev);
    return tagAndReturn();
  }

  // A hook's `additionalContext`: a Pre/PostToolUse one persisted between the
  // tool_use line and its tool_result line, a UserPromptSubmit one right after
  // its prompt line. One `hook_context` per context string, the same event the
  // live path builds (src/hookContext.ts).
  if (line.type === 'attachment' && line.attachment?.type === 'hook_additional_context') {
    events.push(...hookContextEventsFromAttachment(line.attachment));
    return tagAndReturn();
  }

  // The CLI queues a background task's notification for the model the moment
  // the task ends, in the slot its live stdout frame took; the delivery lines
  // (the user line and queued_command above) land later, wherever the model
  // next takes input. So the enqueue is the replay source.
  if (line.type === 'queue-operation') {
    const ev = taskNotificationFromEnqueue(line);
    if (ev) events.push(ev);
    return tagAndReturn();
  }

  if (line.type === 'assistant') {
    const msg = line.message ?? {};
    const msgId = typeof msg.id === 'string' ? msg.id
      : typeof line.uuid === 'string' ? line.uuid
      : `replay-${seqHint}`;
    const blocks = Array.isArray(msg.content) ? msg.content as WireContentBlock[] : [];
    // The async-worker CLI persists one logical message as N single-block
    // assistant lines sharing message.id. `blockCursor` (per file, msgId →
    // block count and last block so far) continues `blockIdx` across those lines
    // so it matches the live content_block_start indices, on which the UI's
    // `${msgId}:${blockIdx}:${type}` dedup key depends, and carries the previous
    // block so narration (src/narration.ts) is classified across lines.
    const cursor = blockCursor?.get(msgId);
    const base = cursor?.next ?? 0;
    let prev = cursor?.prev ?? null;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const blockIdx = base + i;
      const probe = blockProbe(b);
      // Live, sub-agent turns arrive as finals-only envelopes that are never
      // classified, so replay leaves them unclassified too.
      const narration = !parentToolUseId && isNarration(prev, probe);
      prev = probe;
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        events.push({ kind: 'text_delta', msgId, blockIdx, text: typeof b.text === 'string' ? b.text : '' });
        events.push({ kind: 'text_end', msgId, blockIdx });
      } else if (b.type === 'thinking') {
        const text = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
        events.push({ kind: 'thinking_start', msgId, blockIdx });
        if (text) events.push({ kind: 'thinking_delta', msgId, blockIdx, text, ...(narration ? { narration: true as const } : {}) });
        else events.push({ kind: 'thinking_redacted', msgId, blockIdx });
        events.push({ kind: 'thinking_end', msgId, blockIdx });
      } else if (b.type === 'tool_use') {
        const toolUseId = typeof b.id === 'string' ? b.id : null;
        const name = typeof b.name === 'string' ? b.name : null;
        events.push({ kind: 'tool_use_start', msgId, blockIdx, toolUseId, name });
        events.push({ kind: 'tool_use', msgId, blockIdx, toolUseId, name, input: b.input ?? {} });
        // A Write or Edit that failed never reached the plan file.
        if (toolUseId === null || !failedToolUses?.has(toolUseId)) planFiles?.noteToolUse(name, b.input, msgId);
        // Mirrors the parser, so a replayed question or plan renders as its card
        // and not a generic tool block.
        if (name === 'AskUserQuestion' && Array.isArray(b.input?.questions)) {
          events.push({
            kind: 'user_question',
            toolUseId,
            questions: b.input.questions,
          });
        }
        if (name === 'ExitPlanMode') {
          // Same enrichment as live (instances.ts). `can_use_tool` is not
          // persisted, so a shell command in this message that changed the plan
          // file leaves the text the CLI recorded in the input.
          const ev: UiEventOf<'plan_request'> = {
            kind: 'plan_request',
            toolUseId,
            plan: typeof b.input?.plan === 'string' ? b.input.plan : null,
            planPath: planPathFromInput(b.input),
          };
          planFiles?.enrich(ev, msgId);
          events.push(ev);
        }
        // Track Skill invocations — mirrors parser.ts so the isSynthetic
        // content-injection user line that follows can be identified and
        // titled with the actual invoked skill id (see attachSkillLoad).
        if (name === 'Skill' && pendingSkillLoads) {
          const skill = typeof b.input?.skill === 'string' ? b.input.skill : null;
          pendingSkillLoads.push({ toolUseId, skill });
        }
      }
    }
    if (blockCursor && blocks.length) blockCursor.set(msgId, { next: base + blocks.length, prev });
    return tagAndReturn();
  }

  return tagAndReturn();
}

// Per-msgId replay state threaded across one file's lines by the replay loops
// (see replayPersistedLine).
export interface BlockCursor { next: number; prev: BlockProbe | null }

// What the narration rule reads off a persisted content block.
function blockProbe(b: WireContentBlock | null | undefined): BlockProbe {
  if (!b || typeof b !== 'object') return { type: null, text: '' };
  const text = b.type === 'thinking'
    ? (typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '')
    : (typeof b.text === 'string' ? b.text : '');
  return { type: typeof b.type === 'string' ? b.type : null, text };
}

// Replays one sub-agent's sibling jsonl into events for the outer Agent tool
// block. Live runs get them over stdout tagged with parent_tool_use_id;
// persistence keeps them in this file instead.
export async function loadSubAgentTranscript(options: {
  place: TranscriptPlacement;
  sessionId: string;
  agentId: string;
  parentToolUseId: string;
  seqHint?: number;
}): Promise<UiEvent[]> {
  const { place, sessionId, agentId, parentToolUseId, seqHint = 0 } = options;
  if (!place?.cwd || !sessionId || !agentId || !parentToolUseId) return [];
  const file = path.join(subAgentDirPath(place, sessionId), 'subagents', `agent-${agentId}.jsonl`);
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return []; throw e; }
  const out: UiEvent[] = [];
  let seq = seqHint;
  const blockCursor = new Map<string, BlockCursor>();
  const pendingSkillLoads: PendingSkillLoad[] = [];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const lineEvents = replayPersistedLine(obj, {
      seqHint: seq, parentToolUseId, allowSidechain: true, blockCursor, pendingSkillLoads,
    });
    for (const ev of lineEvents) out.push(ev);
    seq += lineEvents.length;
    // Recurse: a sub-agent may itself invoke another Agent. Its user
    // tool_result line carries toolUseResult.agentId for the nested run.
    const line = obj as PersistedLine;
    if (line.type === 'user' && line.toolUseResult?.agentId) {
      const innerContent = line.message?.content;
      const innerToolUseId = Array.isArray(innerContent)
        ? innerContent.find(b => b?.type === 'tool_result')?.tool_use_id
        : undefined;
      if (innerToolUseId) {
        const innerEvents = await loadSubAgentTranscript({
          place, sessionId,
          agentId: line.toolUseResult.agentId,
          parentToolUseId: innerToolUseId,
          seqHint: seq,
        });
        for (const ev of innerEvents) out.push(ev);
        seq += innerEvents.length;
      }
    }
  }
  return out;
}

// `lastAssistantUsage` is a context-size SNAPSHOT, not a sum: each line's
// input+cache_read+cache_creation equals the previous call's total. The per-turn
// sum (`turn_end.usage`) is a stream-only `result` frame the CLI never persists.
export interface PersistedTranscript {
  lines: Array<{ events: UiEvent[] }>;
  replayedCount: number;
  lastLeafUuid: string | null;
  lastAssistantUsage: { msgId: string | null; usage: PersistedUsage } | null;
  planFile: PlanFile | null;
}

// The ONE reader that splices the session record's model-switch ledger into a
// replay — every transcript surface (ring replay, archive, disk pages, lineage,
// message reconstruction) reads through here.
export async function loadPersistedTranscript(options: {
  place: TranscriptPlacement;
  sessionId: string;
  seqHint?: number;
}): Promise<PersistedTranscript | null> {
  const { place, sessionId, seqHint = 0 } = options;
  if (!place?.cwd || !sessionId) return null;
  const file = sessionFilePath(place, sessionId);
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
  const modelSwitches = await getModelSwitchesForSegment(sessionId);
  return replayPersistedText({ place, sessionId, text, seqHint, modelSwitches });
}

// A restart model switch's transcript divider (Instance.switchModel);
// `cancelled` means a Terminate stopped it. `switchId` makes it durable:
// eventArchive treats an event carrying one as persisted and correlates it by
// that id. shared/usage.ts reads `replayed` so a replayed divider does not blank
// the ctx reading a later turn seeded.
export function modelSwitchEvent(entry: ModelSwitchEntry, { replayed = false }: { replayed?: boolean } = {}): UiEvent {
  // A switch that crossed backends names both on either outcome.
  const backends = entry.fromBackend && entry.toBackend ? { fromBackend: entry.fromBackend, toBackend: entry.toBackend } : {};
  const ev: UiEvent = entry.ok
    ? { kind: 'system', subtype: 'model_changed', data: { from: entry.from, to: entry.to, ...backends, restart: true, switchId: entry.id } }
    : { kind: 'system', subtype: 'model_switch_failed', data: entry.cancelled
      ? { from: entry.from, to: entry.to, ...backends, cancelled: true, switchId: entry.id }
      : { from: entry.from, to: entry.to, ...backends, error: entry.error ?? '', switchId: entry.id } };
  if (replayed) ev.replayed = true;
  return ev;
}

// The tool_use ids whose recorded result is an error. Collected ahead of the
// replay because a result line follows its call, and in a message of several
// calls it follows the later calls too. Only lines that can hold one are parsed.
function failedToolUseIds(rawLines: string[]): Set<string> {
  const ids = new Set<string>();
  for (const raw of rawLines) {
    if (!/"is_error"\s*:\s*true/.test(raw)) continue;
    let line: PersistedLine | null;
    try { line = JSON.parse(raw) as PersistedLine | null; } catch { continue; }
    const content = line?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content as Array<WireContentBlock | null>) {
      if (b?.type === 'tool_result' && b.is_error === true && typeof b.tool_use_id === 'string') ids.add(b.tool_use_id);
    }
  }
  return ids;
}

// loadPersistedTranscript over a caller-supplied `text` of session
// `sessionId`'s jsonl, for a caller that derives several things from ONE read.
// Sub-agent sibling files are still read from disk: they feed only nested
// events, never the outer echo ordinals.
//
// `modelSwitches` are this segment's ledger entries, spliced in as their own
// lines (docs/components/sessions.md → `src/transcript.ts`). Callers that count
// echoes or copy lines pass none.
export async function replayPersistedText(options: {
  place: TranscriptPlacement;
  sessionId: string;
  text: string;
  seqHint?: number;
  modelSwitches?: readonly ModelSwitchEntry[];
}): Promise<PersistedTranscript> {
  const { place, sessionId, text, seqHint = 0, modelSwitches = [] } = options;
  const lines: Array<{ events: UiEvent[] }> = [];
  const byAnchor = new Map<string, ModelSwitchEntry[]>();
  for (const entry of modelSwitches) {
    if (entry.afterUuid === null) { lines.push({ events: [modelSwitchEvent(entry, { replayed: true })] }); continue; }
    const at = byAnchor.get(entry.afterUuid);
    if (at) at.push(entry); else byAnchor.set(entry.afterUuid, [entry]);
  }
  let lastLeafUuid: string | null = null;
  let lastAssistantUsage: { msgId: string | null; usage: PersistedUsage } | null = null;
  let replayedCount = 0;
  let seq = seqHint;
  const blockCursor = new Map<string, BlockCursor>();
  const pendingSkillLoads: PendingSkillLoad[] = [];
  const questionAnswers = new QuestionAnswerCorrelator();
  // Its final file is handed back so the live tracker can resume from it.
  // Deliberately NOT threaded into loadSubAgentTranscript below: a sub-agent's
  // plan file is not the outer session's.
  const planFiles = new PlanFileTracker();
  const rawLines = text.split('\n');
  const failedToolUses = failedToolUseIds(rawLines);
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const line = obj as PersistedLine;

    // Latch this session's context-size reading (see the header). Each guard is
    // load-bearing:
    //   - `model: '<synthetic>'`, the CLI's API-error / interrupt placeholder,
    //     is not model output, so its usage never counts WHATEVER it holds.
    //   - `isSidechain`: a sub-agent's prompt size is a different context
    //     window.
    //   - the zero-prompt floor: seeding 0 would render `ctx 0 · 0%`, worse
    //     than `ctx —`.
    // The lines of one message (see replayPersistedLine) carry IDENTICAL usage,
    // so plain last-wins needs no dedup.
    if (line.type === 'assistant' && !line.isSidechain
        && line.message?.usage != null && line.message.model !== '<synthetic>') {
      const u = line.message.usage as PersistedUsage;
      const prompt = (u.input_tokens ?? 0)
                   + (u.cache_read_input_tokens ?? 0)
                   + (u.cache_creation_input_tokens ?? 0);
      if (prompt > 0) lastAssistantUsage = {
        msgId: typeof line.message.id === 'string' ? line.message.id : null,
        usage: u,
      };
    }
    // A compaction replaces the context, so a reading taken before it measures
    // a context that no longer exists — only a later call re-measures. Same
    // sidechain guard as above: a sub-agent compacting its own window leaves
    // this session's alone. Mirrors the live clear (Instance._dropContextReading).
    if (line.type === 'system' && line.subtype === 'compact_boundary' && !line.isSidechain) {
      lastAssistantUsage = null;
    }

    const events: UiEvent[] = [];
    if (line.type === 'user' && line.toolUseResult?.agentId) {
      const tuid = Array.isArray(line.message?.content)
        ? line.message.content.find(b => b?.type === 'tool_result')?.tool_use_id
        : null;
      if (tuid) {
        const subEvents = await loadSubAgentTranscript({
          place, sessionId,
          agentId: line.toolUseResult.agentId,
          parentToolUseId: tuid,
          seqHint: seq,
        });
        for (const ev of subEvents) events.push(ev);
        seq += subEvents.length;
      }
    }
    const ownEvents = replayPersistedLine(obj, { seqHint: seq, blockCursor, pendingSkillLoads, planFiles, failedToolUses });
    for (const ev of ownEvents) events.push(ev);
    for (const ev of events) questionAnswers.apply(ev);

    if (events.length > 0) {
      replayedCount++;
      seq += ownEvents.length;
    }
    if (typeof line.uuid === 'string') lastLeafUuid = line.uuid;
    lines.push({ events });
    const spliced = typeof line.uuid === 'string' ? byAnchor.get(line.uuid) : undefined;
    if (spliced) {
      byAnchor.delete(line.uuid as string);
      for (const entry of spliced) lines.push({ events: [modelSwitchEvent(entry, { replayed: true })] });
    }
  }
  for (const entry of [...byAnchor.values()].flat()) {
    lines.push({ events: [modelSwitchEvent(entry, { replayed: true })] });
  }
  return { lines, replayedCount, lastLeafUuid, lastAssistantUsage, planFile: planFiles.latest };
}

// The model id on the jsonl's most recent `type:"assistant"` line. The CLI
// records it LOSSILY (any `[1m]` build tag and `:tag` variant dropped), so it
// is a last-resort recovery source only: on a substitution backend the session
// store's exact id wins, because that string is the registry key. For a
// `claude` session the bare id is enough: canonicalizeModel re-applies the
// launch tag.
export async function readLastSessionModel(options: { place: TranscriptPlacement; sessionId: string }): Promise<string | null> {
  const { place, sessionId } = options;
  if (!place?.cwd || !sessionId) return null;
  const file = sessionFilePath(place, sessionId);
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
  let lastModel: string | null = null;
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const line = obj as PersistedLine;
    if (line.type === 'assistant' && typeof line.message?.model === 'string'
        && line.message.model !== '<synthetic>') {
      lastModel = line.message.model;
    }
  }
  return lastModel;
}

// True when `claude --resume <sid>` would find a conversation rather than exit 1
// with "No conversation found". Marker-only stubs do not count: a crash during
// resume can leave a jsonl holding only our best-effort markers, which the CLI
// treats as no session.
export async function hasResumableConversation(options: { place: TranscriptPlacement; sessionId: string }): Promise<boolean> {
  const { place, sessionId } = options;
  if (!place?.cwd || !sessionId) return false;
  const file = sessionFilePath(place, sessionId);
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return false; throw e; }
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (isResumableLine(obj)) return true;
  }
  return false;
}

// The anchor a model-switch divider is spliced after (Instance.switchModel).
// Read off the file, not the live leaf marker: the live stream also stamps uuids
// on frames the CLI never persists, and the splice matches only persisted lines.
export async function readLastLineUuid(options: { place: TranscriptPlacement; sessionId: string }): Promise<string | null> {
  const { place, sessionId } = options;
  if (!place?.cwd || !sessionId) return null;
  let text: string;
  try { text = await fs.readFile(sessionFilePath(place, sessionId), 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
  let last: string | null = null;
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const uuid = (obj as PersistedLine | null)?.uuid;
    if (typeof uuid === 'string' && uuid) last = uuid;
  }
  return last;
}

// A real conversation record (user/assistant) — what hasResumableConversation
// looks for, and what a fork's prefix must hold to be resumable.
export function isResumableLine(obj: unknown): boolean {
  const type = (obj as PersistedLine | null)?.type;
  return type === 'user' || type === 'assistant';
}

// Appends the markers `claude --resume`'s picker uses to find and label the
// session. A mode outside MODES throws instead of writing a marker: the callers
// are all internal, so it is a bug in this repo, and a marker that misstates or
// omits its mode is silent at write time.
export async function writeSessionMetadata(options: {
  place: TranscriptPlacement;
  sessionId: string;
  leafUuid: string | null;
  mode: string;
}): Promise<void> {
  const { place, sessionId, leafUuid, mode } = options;
  if (!place?.cwd || !sessionId || !leafUuid) return;
  if (!(MODES as readonly string[]).includes(mode)) {
    throw new Error(`writeSessionMetadata: unknown mode ${JSON.stringify(mode)}`);
  }
  const file = sessionFilePath(place, sessionId);
  const dir = path.dirname(file);
  const lines =
    JSON.stringify({ type: 'last-prompt', leafUuid, sessionId }) + '\n' +
    JSON.stringify({ type: 'permission-mode', permissionMode: mode, sessionId }) + '\n';
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(file, lines);
}
