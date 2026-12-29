// Normalize Claude Code stream-json events into compact UI events (the UiEvent
// union in shared/uiEvent.ts). The parser keeps minimal per-instance state so a
// streaming content block can be merged across its stream_event chunks.
//
// The CLI's stream-json wire shapes are an UNTYPED external boundary — the
// envelope/block/delta interfaces below declare only the fields this file
// reads, loosely (unknown), and each read narrows at the point of use. A
// non-conforming value fails toward a safe default rather than propagating. The
// exception is a wire value an event passes through unchecked: its construction
// asserts the type the event declares.

import { randomUUID } from 'node:crypto';
import { planPathFromInput } from './planFile.ts';
import { AWAITING_INPUT_MESSAGE, EARLIER_AWAITING_INPUT_MESSAGES } from './settings.ts';
import { TaskStarts, taskNotificationFromFrame, type TaskFrame } from './taskNotification.ts';
import { isNarration } from './narration.ts';
import { hookContextFromResponse } from './hookContext.ts';
import { combineAuthors, parseAuthorMarker } from './promptAuthor.ts';
import { pluginAuthor } from '../shared/promptOrigin.ts';
import { holdsWidgetReply, isMidTurnNoteContent, isWidgetReplyText, widgetRepliesAt } from './promptRecords.ts';
import type { WidgetReply } from '../shared/widget.ts';
import type { UiEvent, UiEventOf, SystemData, UserEchoAttachment, AssistantWireMessage, PromptAuthor } from '../shared/uiEvent.ts';
import type { Usage } from '../shared/usage.ts';

// ── CLI stream-json wire shapes ───────────────────────────────────────────

export interface WireContentBlock {
  type?: unknown;
  name?: unknown;
  id?: unknown;
  text?: unknown;
  thinking?: unknown;
  input?: Record<string, unknown> | null;
  tool_use_id?: unknown;
  content?: unknown;
  is_error?: unknown;
}

export interface WireMessage {
  id?: unknown;
  model?: unknown;
  usage?: unknown;
  content?: unknown;
}

interface WireStreamEvent {
  type?: unknown;
  index?: unknown;
  message?: WireMessage | null;
  content_block?: WireContentBlock | null;
  delta?: { type?: unknown; text?: unknown; thinking?: unknown; partial_json?: unknown } | null;
  usage?: unknown; // message_delta only — the ctx fallback source and the call's final output
}

export interface WireEnvelope {
  type?: unknown;
  subtype?: unknown;
  message?: WireMessage | null;
  event?: WireStreamEvent | null;
  parent_tool_use_id?: unknown;
  request_id?: unknown;
  response?: { subtype?: unknown; request_id?: unknown; response?: unknown; error?: unknown } | null;
  total_cost_usd?: unknown;
  duration_api_ms?: unknown;
  duration_ms?: unknown;
  stop_reason?: unknown;
  usage?: unknown;
  is_error?: unknown;
  isSynthetic?: unknown;
  isMeta?: unknown;
  isVisibleInTranscriptOnly?: unknown;
  isCompactSummary?: unknown;
  // The compact_boundary metadata: snake_case on stdout, camelCase in the jsonl.
  compact_metadata?: unknown;
  compactMetadata?: unknown;
  sourceToolUseID?: unknown;
  // A user envelope's tool result sidecar; read for the Agent totals only.
  tool_use_result?: unknown;
}

// Per-block merge state keyed by blockIdx.
interface BlockState {
  type: string | null;
  accumText: string;
  accumJson: string;
  gotThinkingDelta: boolean;
  // Decided at the block's first non-empty thinking_delta (src/narration.ts).
  narration: boolean;
  toolUseId: string | null;
  name: string | null;
}

export interface PendingSkillLoad {
  toolUseId: string | null;
  skill: string | null;
}

interface BoundaryInterval {
  left: number;
  right: number;
  headless: boolean;
}

interface GroupState {
  head: number;
  interval: BoundaryInterval | null;
}

function eventIndex(ev: WireStreamEvent): number {
  const idx = ev.index;
  return typeof idx === 'number' ? idx : 0;
}

// The prompt size of one API call: the three input-side fields the ctx readout
// sums. One definition, because both context-reading sources (message_start
// and the message_delta fallback) apply the same "a zero sum is not a
// measurement" floor and must not drift apart — and Prune's estimate reads the
// same sum off persisted usage (sessionPrune.ts).
export function promptTokenSum(usage: unknown): number {
  const u = (usage ?? {}) as {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  return (u.input_tokens ?? 0)
       + (u.cache_read_input_tokens ?? 0)
       + (u.cache_creation_input_tokens ?? 0);
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// A CLI frame passed through whole as a `system` event. The frame is untyped
// wire data; SystemData names the fields consumers read off it.
function cliSystemEvent(subtype: unknown, frame: WireEnvelope): UiEventOf<'system'> {
  return { kind: 'system', subtype: subtype as string, data: frame as SystemData };
}

export class Parser {
  currentMsgId: string | null = null;
  blocks = new Map<number, BlockState>(); // blockIdx -> { type, accumText, accumJson, toolUseId, name }
  _lastCost = 0; // tracks cumulative cost to compute per-turn delta
  _lastApiMs = 0; // tracks cumulative duration_api_ms to compute per-turn delta
  _pendingSkillLoads: PendingSkillLoad[] = []; // {toolUseId, skill} entries awaiting their content injection
  // Armed by a present-but-all-zero message_start.usage — the shape a
  // substitution backend's gateway reports on every frame — so this message's
  // message_delta.usage can supply the ctx reading instead. Disarmed by a
  // usage-bearing message_start, which makes the two sources mutually
  // exclusive within one message (see the message_delta arm).
  _ctxFallbackArmed = false;
  // Armed by a compact_boundary, disarmed by the next user frame or a result.
  // Stdout carries no `isCompactSummary`, so the first synthetic user frame
  // directly after the boundary is the only line-level mark of the summary.
  _compactSummaryArmed = false;
  // task_started facts by task_id, read when that task's notification arrives.
  _taskStarts = new TaskStarts();
  // Per parent_tool_use_id ('' = top level): the message whose envelopes are
  // arriving and how many content blocks they carried so far — the next
  // envelope's `blockIdx`. One entry per agent, since an agent's messages arrive
  // one after another.
  _envelopeBlocks = new Map<string, { msgId: string | null; count: number }>();

  reset() {
    this.currentMsgId = null;
    this.blocks.clear();
    this._lastCost = 0;
    this._lastApiMs = 0;
    this._pendingSkillLoads = [];
    this._ctxFallbackArmed = false;
    this._compactSummaryArmed = false;
    this._taskStarts = new TaskStarts();
    this._envelopeBlocks.clear();
  }

  // Signal a genuine turn boundary (a real prompt or interrupt emitted
  // directly by Instance, bypassing _handleUser/attachSkillLoad) so any
  // Skill invocation still awaiting its content injection is dropped rather
  // than surviving to mislabel a later, unrelated isSynthetic message.
  expirePendingSkillLoads() {
    expireSkillLoads(this._pendingSkillLoads);
  }

  handleLine(line: unknown): UiEvent[] {
    const text = typeof line === 'string' ? line.trim() : '';
    if (!text) return [];
    let obj: unknown;
    try { obj = JSON.parse(text); }
    catch { return [{ kind: 'raw', line: text }]; }
    return this.handleObject(obj);
  }

  handleObject(obj: unknown): UiEvent[] {
    if (!obj || typeof obj !== 'object') return [];
    const events = this._dispatch(obj as WireEnvelope);
    // Tag every emitted UI event with the parent_tool_use_id (or null) from
    // the wrapping stream-json envelope. The conversation view uses this to
    // route sub-agent events into a nested area under the matching outer
    // Task tool_use block.
    const parentToolUseId = obj as WireEnvelope;
    const rawParent = parentToolUseId.parent_tool_use_id;
    const tag = typeof rawParent === 'string' ? rawParent : null;
    for (const ev of events) {
      if (!('parentToolUseId' in ev)) ev.parentToolUseId = tag;
    }
    return events;
  }

  _dispatch(obj: WireEnvelope): UiEvent[] {
    const type = typeof obj.type === 'string' ? obj.type : '';
    switch (type) {
      case 'system':       return this._handleSystem(obj);
      case 'stream_event': return this._handleStreamEvent(obj);
      case 'assistant':    return this._handleAssistant(obj);
      case 'user':         return this._handleUser(obj);
      case 'result':       return this._handleResult(obj);
      case 'hook_event':   return [{ kind: 'hook', event: obj.event?.type ?? obj.subtype ?? 'unknown', data: obj }];
      case 'control_response': return this._handleControlResponse(obj);
      case 'control_request':  return this._handleControlRequest(obj);
      case 'keep_alive':       return [];
      default:
        return [cliSystemEvent(obj.type ?? 'unknown', obj)];
    }
  }

  _handleSystem(obj: WireEnvelope): UiEvent[] {
    if (obj.subtype === 'compact_boundary') {
      this._compactSummaryArmed = true;
      return [compactionEvent(obj)];
    }
    if (obj.subtype === 'task_started') this._taskStarts.note(obj);
    if (obj.subtype === 'task_notification') {
      return [taskNotificationFromFrame(obj, this._taskStarts.take((obj as TaskFrame).task_id))];
    }
    // A UserPromptSubmit hook's context REPLACES its frame, so the ring never
    // holds the (often multi-KB) text twice. Every other hook frame passes
    // through and stays hidden.
    const hookContext = hookContextFromResponse(obj as Record<string, unknown>);
    if (hookContext) return [hookContext];
    return [cliSystemEvent(obj.subtype ?? 'unknown', obj)];
  }

  _handleControlRequest(obj: WireEnvelope): UiEvent[] {
    return [cliSystemEvent('control_request', obj)];
  }

  _handleControlResponse(obj: WireEnvelope): UiEvent[] {
    const resp = obj.response ?? {};
    const ok = resp.subtype === 'success';
    return [{
      kind: 'control_response',
      requestId: resp.request_id ?? obj.request_id ?? null,
      ok,
      response: ok ? (resp.response ?? null) : null,
      error: ok ? null : (resp.error ?? null),
    }];
  }

  _handleStreamEvent(obj: WireEnvelope): UiEvent[] {
    const ev = obj.event ?? {};
    const type = typeof ev.type === 'string' ? ev.type : '';
    switch (type) {
      case 'message_start': {
        // Single-writer assumption: only the top-level agent's partials ever
        // arrive as stream_event frames — the CLI hardcodes
        // parent_tool_use_id:null on every stream_event it emits and forwards
        // sub-agent turns as finals-only assistant/user envelopes (their
        // partial forwarding, forwardSubagentText, is SDK-only with no CLI
        // flag). So resetting the shared currentMsgId/blocks here can never
        // clobber an interleaved sub-agent message.
        const rawId = ev.message?.id;
        this.currentMsgId = typeof rawId === 'string' ? rawId : `msg_${randomUUID()}`;
        this.blocks.clear();
        // A zero prompt sum is not a measurement: some substitution backends'
        // gateways report an all-zero usage block on EVERY message_start, which
        // latched verbatim renders a false `ctx 0% · 0/200k` for good. So drop
        // the BLOCK, not the event: message_start also carries the
        // turn-boundary model reading and is the fallback idle→turn flip for an
        // unprompted turn whose opener was not seen
        // (Instance._handleStdoutLine). `usage: null` is what the context
        // latches (Instance._emitUi, shared/usage.ts) read as "no reading". The
        // replay path applies the same floor over the same three fields
        // (loadPersistedTranscript in src/transcript.ts).
        const usage = ev.message?.usage ?? null;
        // An ABSENT usage suppresses the event and leaves the fallback flag
        // untouched: nothing armed it, so there is nothing to disarm, and the
        // absent-then-delta shape has no in-tree evidence to arm on.
        if (!usage) return [];
        const prompt = promptTokenSum(usage);
        // Arm the message_delta fallback exactly when this message produced no
        // reading, and disarm when it did. That gate is what makes the two
        // sources mutually exclusive per message — a backend whose
        // message_start carries real numbers never emits a context_usage, so
        // there is nothing to interleave with its own readings.
        this._ctxFallbackArmed = prompt === 0;
        return [{
          kind: 'message_start',
          msgId: this.currentMsgId,
          usage: prompt > 0 ? usage : null,
          model: (ev.message?.model ?? null) as string | null,
        }];
      }
      case 'content_block_start': {
        const idx = eventIndex(ev);
        const cb = ev.content_block ?? {};
        const block: BlockState = {
          type: typeof cb.type === 'string' ? cb.type : null,
          accumText: '',
          accumJson: '',
          gotThinkingDelta: false,
          narration: false,
          toolUseId: typeof cb.id === 'string' ? cb.id : null,
          name: typeof cb.name === 'string' ? cb.name : null,
        };
        this.blocks.set(idx, block);
        if (cb.type === 'tool_use') {
          return [{
            kind: 'tool_use_start',
            msgId: this.currentMsgId,
            blockIdx: idx,
            toolUseId: block.toolUseId,
            name: block.name,
          }];
        }
        if (cb.type === 'thinking') {
          return [{ kind: 'thinking_start', msgId: this.currentMsgId, blockIdx: idx }];
        }
        return [];
      }
      case 'content_block_delta': {
        const idx = eventIndex(ev);
        const block = this.blocks.get(idx);
        const delta = ev.delta ?? {};
        if (!block) return [];
        const deltaType = typeof delta.type === 'string' ? delta.type : '';
        switch (deltaType) {
          case 'text_delta': {
            const text = typeof delta.text === 'string' ? delta.text : '';
            block.accumText += text;
            return [{ kind: 'text_delta', msgId: this.currentMsgId, blockIdx: idx, text }];
          }
          case 'thinking_delta': {
            const raw = delta.thinking ?? delta.text;
            const text = typeof raw === 'string' ? raw : '';
            // Opus 4.8 streams empty thinking_delta ("") for redacted thinking
            // (where 4.7 sent only a signature_delta). Ignore empties so
            // gotThinkingDelta stays false and content_block_stop takes the
            // thinking_redacted path — otherwise the block finalizes empty and
            // renders as "thinking (0 chars)" instead of "thinking (redacted)".
            if (!text) return [];
            if (!block.gotThinkingDelta) {
              // `blocks` is cleared per message, so idx - 1 is the block just
              // before this one in the same message. A redacted block's
              // accumText is '' because its empty deltas are dropped above.
              const prev = this.blocks.get(idx - 1);
              block.narration = isNarration(prev && { type: prev.type, text: prev.accumText }, { type: 'thinking', text });
            }
            block.accumText += text;
            block.gotThinkingDelta = true;
            return [{ kind: 'thinking_delta', msgId: this.currentMsgId, blockIdx: idx, text, ...(block.narration ? { narration: true as const } : {}) }];
          }
          case 'input_json_delta': {
            const part = typeof delta.partial_json === 'string' ? delta.partial_json : '';
            block.accumJson += part;
            return [{
              kind: 'tool_use_input_delta',
              msgId: this.currentMsgId,
              blockIdx: idx,
              toolUseId: block.toolUseId,
              partialJson: part,
            }];
          }
          case 'signature_delta':
            return [];
          default:
            return [];
        }
      }
      case 'content_block_stop': {
        const idx = eventIndex(ev);
        const block = this.blocks.get(idx);
        if (!block) return [];
        if (block.type === 'text') {
          return [{ kind: 'text_end', msgId: this.currentMsgId, blockIdx: idx }];
        }
        if (block.type === 'thinking') {
          if (!block.gotThinkingDelta) {
            // No thinking_delta arrived — the model (e.g. Opus 4.7/4.8) thought
            // but the content is encrypted/redacted; only signature_delta
            // streamed. Surface a placeholder so the UI can show something.
            return [
              { kind: 'thinking_redacted', msgId: this.currentMsgId, blockIdx: idx },
              { kind: 'thinking_end', msgId: this.currentMsgId, blockIdx: idx },
            ];
          }
          return [{ kind: 'thinking_end', msgId: this.currentMsgId, blockIdx: idx }];
        }
        if (block.type === 'tool_use') {
          let input: Record<string, unknown> = {};
          if (block.accumJson) {
            try {
              const parsed: unknown = JSON.parse(block.accumJson);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                input = parsed as Record<string, unknown>;
              }
            } catch {
              input = { _raw: block.accumJson };
            }
          }
          const out: UiEvent[] = [{
            kind: 'tool_use',
            msgId: this.currentMsgId,
            blockIdx: idx,
            toolUseId: block.toolUseId,
            name: block.name,
            input,
            startedAt: Date.now(),
          }];
          // AskUserQuestion gets a structured UI event so the conversation
          // view can render the questions as buttons. The CLI in stream-json
          // mode immediately errors out the actual tool execution, so the
          // user_question event is what makes this tool usable here.
          if (block.name === 'AskUserQuestion' && Array.isArray(input.questions)) {
            out.push({
              kind: 'user_question',
              toolUseId: block.toolUseId,
              questions: input.questions,
            });
          }
          // ExitPlanMode is similar: the CLI auto-errors it in stream-json
          // ("Exit plan mode?"). We surface a plan_request UI event so the
          // user can approve / reject the plan inline. The streamed input
          // usually carries no plan: the model wrote it to a file. Instance
          // fills the text and path in and holds the event until the CLI
          // submits the plan (src/planFile.ts).
          if (block.name === 'ExitPlanMode') {
            out.push({
              kind: 'plan_request',
              toolUseId: block.toolUseId,
              plan: typeof input.plan === 'string' ? input.plan : null,
              planPath: planPathFromInput(input),
            });
          }
          // Skill invocations are NOT registered here — _handleAssistant is
          // the single registration point. See the note there.
          return out;
        }
        return [];
      }
      case 'message_delta': {
        // Event-level `usage` (not `delta.usage` — see
        // tests/fixtures/scenario-live-skill-load.json for the captured
        // envelope) is this call's FINAL usage: the only exact source of its
        // output, since the assistant envelope repeats message_start's
        // placeholder. Two events can come off it, in this order:
        //   - context_usage: only while armed. Its OWN kind, because a second
        //     `message_start` would feed the delta's cache numbers into
        //     cross-turn cache-miss bookkeeping (Instance._handleStdoutLine).
        //   - call_usage: no blockIdx, so it stays quiescence-neutral.
        const usage = ev.usage ?? null;
        const out: UiEvent[] = [];
        // Same floor as message_start, for the same reason: a zero renders
        // `ctx 0% · 0/200k`, which is worse than `ctx —`.
        // Deliberately stays armed — "last non-zero delta wins" is the latch's
        // job, and the next message_start always re-decides the flag.
        if (this._ctxFallbackArmed && usage && promptTokenSum(usage) > 0) {
          out.push({ kind: 'context_usage', msgId: this.currentMsgId, usage });
        }
        const u = (usage ?? {}) as {
          output_tokens?: unknown; output_tokens_details?: { thinking_tokens?: unknown } | null;
          input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown;
        };
        if (typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens)) {
          out.push({
            kind: 'call_usage', msgId: this.currentMsgId,
            outputTokens: u.output_tokens,
            thinkingTokens: finiteOrNull(u.output_tokens_details?.thinking_tokens),
            // The input side, for the cache estimate (src/cacheEstimate.ts): null
            // is a key this delta did not send, a different fact from a sent 0.
            inputTokens: finiteOrNull(u.input_tokens),
            cacheReadTokens: finiteOrNull(u.cache_read_input_tokens),
            cacheCreationTokens: finiteOrNull(u.cache_creation_input_tokens),
          });
        }
        return out;
      }
      case 'message_stop':
        return [];
      default:
        return [];
    }
  }

  _handleAssistant(obj: WireEnvelope): UiEvent[] {
    const msg = obj.message ?? {};
    const events: UiEvent[] = [];
    // THE single registration point for Skill invocations awaiting their
    // content injection. In measured stdout captures no tool_use arrived on the
    // streaming frames alone, and the envelope always arrived first, so also
    // registering in the content_block_stop branch would only double-register.
    // (A trimmed capture: tests/fixtures/scenario-live-skill-load.json.)
    //
    // Sub-agent tool_uses are deliberately NOT registered. No injection has been
    // observed to follow a sub-agent Skill call (one observation, unconfirmed
    // either way), so an entry registered here might never be consumed: it would
    // sit at the head of the queue and steal the next TOP-LEVEL injection. A
    // sub-agent Skill still folds on replay, where the persisted jsonl records
    // the injection (tests/transcript-skill-load.test.mjs).
    if (!obj.parent_tool_use_id) {
      for (const raw of Array.isArray(msg.content) ? msg.content : []) {
        if (!raw || typeof raw !== 'object') continue;
        const b = raw as WireContentBlock;
        if (b.type !== 'tool_use' || b.name !== 'Skill') continue;
        this._pendingSkillLoads.push({
          toolUseId: typeof b.id === 'string' ? b.id : null,
          skill: typeof b.input?.skill === 'string' ? b.input.skill : null,
        });
      }
    }
    // Slash commands (registered or not) are handled locally by the CLI and
    // come back as a single `assistant` envelope with `model:"<synthetic>"`
    // and no preceding stream_event frames. The normal delta-driven render
    // path never fires, so without unpacking the text blocks here the UI
    // sees nothing between the user prompt and the turn footer. Emit
    // synthetic text_delta + text_end events so the existing pipeline
    // renders an assistant bubble.
    if (msg.model === '<synthetic>' && Array.isArray(msg.content)) {
      const rawMsgId = msg.id;
      const msgId = typeof rawMsgId === 'string' ? rawMsgId : `synthetic_${randomUUID()}`;
      let blockIdx = 0;
      for (const raw of msg.content) {
        if (!raw || typeof raw !== 'object') continue;
        const b = raw as WireContentBlock;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.length) {
          events.push({ kind: 'text_delta', msgId, blockIdx, text: b.text });
          events.push({ kind: 'text_end', msgId, blockIdx });
          blockIdx += 1;
        }
      }
    }
    // Sub-agent turns arrive as finals-only envelopes: no stream_event frames
    // ever carry a depth-2+ tool_use, so its head must be unpacked here or no
    // event in the ring ever names it. Keep the gate: a top-level tool_use
    // already gets its event from the stream_event frames, so unpacking it here
    // would emit a second one.
    if (obj.parent_tool_use_id) {
      const msgId = msg.id ?? this.currentMsgId;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (let i = 0; i < content.length; i++) {
        const raw = content[i];
        if (!raw || typeof raw !== 'object') continue;
        const b = raw as WireContentBlock;
        if (b.type !== 'tool_use') continue;
        events.push({
          kind: 'tool_use', msgId: msgId as string | null, blockIdx: i,
          toolUseId: typeof b.id === 'string' ? b.id : null,
          name: typeof b.name === 'string' ? b.name : null,
          input: b.input ?? {},
        });
      }
    }
    const envelopeMsgId = (msg.id ?? this.currentMsgId) as string | null;
    const agent = typeof obj.parent_tool_use_id === 'string' ? obj.parent_tool_use_id : '';
    const seen = this._envelopeBlocks.get(agent);
    const blockIdx = seen?.msgId === envelopeMsgId ? seen.count : 0;
    this._envelopeBlocks.set(agent, { msgId: envelopeMsgId, count: blockIdx + (Array.isArray(msg.content) ? msg.content.length : 0) });
    events.push({
      kind: 'assistant_message',
      msgId: envelopeMsgId,
      blockIdx,
      message: msg as AssistantWireMessage,
    });
    return events;
  }

  _handleUser(obj: WireEnvelope): UiEvent[] {
    const msg = obj.message ?? {};
    const content = msg.content;
    // Any user frame ends the summary window; only a synthetic one inside it is stamped.
    const isSummary = this._compactSummaryArmed && obj.isSynthetic === true;
    this._compactSummaryArmed = false;
    // If the CLI echoes a marked wind-down steer back on stdout (historical jsonls
    // only — nothing writes them now), surface it
    // as a system annotation so the user can see a stop was requested.
    if (isSoftInterruptContent(content)) return [{ kind: 'system', subtype: 'soft_interrupted' }];
    // The CLI's own post-abort marker line. Same annotation, same reason: a
    // deferred (⏸) interrupt now produces one on every stop, and a user bubble
    // would both render wrong and shift the rewind/fork prompt index.
    if (isInterruptMarkerContent(content)) return [{ kind: 'system', subtype: 'soft_interrupted' }];
    // Background-task completion ping the CLI re-injects into a worker's own
    // conversation as though it were a user turn. Drop silently — the
    // streaming `system/task_notification` frame already became this
    // notification's event (src/taskNotification.ts), so this would be a
    // duplicate, and it never produced a user_echo live. Nor a turn mark: live,
    // the turn before ended with its own turn_end (replay, which has none, marks
    // the delivery with a turn_boundary — src/transcript.ts).
    if (isTaskNotificationContent(content)) return [];
    // The CLI's local-command caveat — never a bubble (isLocalCommandCaveatLine).
    if (isLocalCommandCaveatLine(obj)) return [];
    if (typeof content === 'string') {
      const echo = stampCliInjected([{ kind: 'user_echo', text: content }], obj);
      return isSummary ? stampCompactSummary(echo) : echo;
    }
    if (!Array.isArray(content)) return [];
    const events = consolidateUserContent(content);
    stampAgentTotals(events, obj);
    const out = stampCliInjected(attachSkillLoad(events, obj, this._pendingSkillLoads), obj);
    return isSummary ? stampCompactSummary(out) : out;
  }

  _handleResult(obj: WireEnvelope): UiEvent[] {
    this._compactSummaryArmed = false;
    // total_cost_usd and duration_api_ms are both cumulative session totals in
    // the SDK result, not per-turn values. Convert each to a per-turn delta so
    // callers can display / accumulate the actual turn cost and LLM time.
    // (duration_ms — turn walltime — is genuinely per-turn and left as-is.)
    const cost = typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : null;
    const costDelta = cost != null ? cost - this._lastCost : null;
    if (cost != null) this._lastCost = cost;
    const apiMs = typeof obj.duration_api_ms === 'number' ? obj.duration_api_ms : null;
    const durationApiMsDelta = apiMs != null ? apiMs - this._lastApiMs : null;
    if (apiMs != null) this._lastApiMs = apiMs;
    return [{
      kind: 'turn_end',
      subtype: (obj.subtype ?? 'success') as string,
      stopReason: (obj.stop_reason ?? null) as string | null,
      durationMs: (obj.duration_ms ?? null) as number | null,       // turn walltime (incl. tool exec), per-turn
      durationApiMs: apiMs,                        // raw cumulative session API time (kept for reference)
      durationApiMsDelta,                          // per-turn LLM/inference time
      cost,      // raw cumulative session total (kept for reference)
      costDelta, // actual cost of this turn
      usage: (obj.usage ?? null) as Usage | null,
      isError: !!obj.is_error,
    }];
  }
}

// A foreground Agent's `tool_use_result` carries the subagent's totals:
// `totalTokens` is its context when it finished (its last call's prompt +
// output) — a separate window, not tokens it consumed or part of this session's
// figures. Stamped only when the envelope produced exactly ONE tool_result, so
// the totals cannot land on the wrong row. A backgrounded Agent
// (`status:"async_launched"`) carries no totals and gets nothing. Live only by
// construction: replay builds user events through consolidateUserContent
// (src/transcript.ts), never through _handleUser.
function stampAgentTotals(events: UiEvent[], obj: WireEnvelope): void {
  const tur = obj.tool_use_result;
  if (!tur || typeof tur !== 'object') return;
  const { totalTokens: total, totalToolUseCount: uses } = tur as { totalTokens?: unknown; totalToolUseCount?: unknown };
  if (typeof total !== 'number' || !Number.isFinite(total)) return;
  const results = events.filter(e => e.kind === 'tool_result');
  if (results.length !== 1) return;
  results[0].agentTokens = total;
  results[0].agentToolUses = typeof uses === 'number' && Number.isFinite(uses) ? uses : null;
}

// Detect "Attached file: `<path>`" marker lines in a text block (the
// shape we write in instances.ts prompt()) and split them out as
// attachment entries. Path must point inside the orchestrator's central
// store (`.../<ORCH_STORE_DIRNAME>/.../attachments/<file>`) to be
// recognized — anchors the match so unrelated prose mentioning
// "Attached file:" isn't accidentally promoted.
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const ATT_LINE_RE = /^Attached file:\s*`([^`]*?[\\/]\.code-conductor[\\/][^`]+?[\\/]attachments[\\/][^`]+)`\s*$/;

// Sentinel on the orchestrator wind-down steers that historical session jsonls
// carry. READ-ONLY — nothing writes it any more — so the VALUE must not change
// and every recognition site stays live: the live parser, the transcript replay
// and the rewind/fork prompt-counter. The CLI persisted such a prompt as a
// `type:"user"` line, or as a `type:"attachment"` queued_command line when
// received mid-turn. It renders as a `system/soft_interrupted` annotation rather
// than a user bubble, and never shifts the user-message index.
export const SOFT_INTERRUPT_MARKER = '[[cc:soft-interrupt]]';

// True when a user-message `content` (string or block array) or a
// queued_command `prompt` array is a marked orchestrator steer — detected by
// the marker appearing anywhere in a text block (marker is appended at the end
// of the text, not the beginning).
export function isSoftInterruptContent(content: unknown): boolean {
  if (typeof content === 'string') return content.includes(SOFT_INTERRUPT_MARKER);
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => b && typeof b === 'object' && (b as { type?: unknown; text?: unknown }).type === 'text'
           && typeof (b as { text?: unknown }).text === 'string'
           && (b as { text: string }).text.includes(SOFT_INTERRUPT_MARKER),
  ) && !holdsWidgetReply(content);
}

// The CLI writes its own marker line as a plain `type:"user"` message after
// an `interrupt` control_request lands — "…for tool use" when the abort caught
// a dispatched tool, the bare form otherwise. Anchored to a LONE text block so
// a model quoting the phrase mid-answer is never swallowed. Filtered at the
// same three sites as SOFT_INTERRUPT_MARKER.
const INTERRUPT_MARKER_RE = /^\[Request interrupted by user(?: for tool use)?\]$/;

export function isInterruptMarkerContent(content: unknown): boolean {
  const isMarker = (text: unknown) => typeof text === 'string' && INTERRUPT_MARKER_RE.test(text.trim());
  if (typeof content === 'string') return isMarker(content);
  if (!Array.isArray(content) || content.length !== 1) return false;
  const b = content[0];
  return !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
    && isMarker((b as { text?: unknown }).text);
}

// True when a user-message `content` (string or block array) is the CLI's
// own "background subagent finished" ping, re-injected into a worker's own
// conversation as though it were a user turn. Detected by tag shape, not a
// marker, since the CLI — not this codebase — produces the string, so
// there's nothing to append a marker to.
export function isTaskNotificationContent(content: unknown): boolean {
  const isTag = (text: unknown) => typeof text === 'string' && text.trimStart().startsWith('<task-notification>');
  if (typeof content === 'string') return isTag(content);
  if (!Array.isArray(content)) return false;
  return content.some((b) => b && typeof b === 'object' && (b as { type?: unknown; text?: unknown }).type === 'text' && isTag((b as { text?: unknown }).text))
    && !holdsWidgetReply(content);
}

// True for the CLI's `<local-command-caveat>` line: the isMeta (jsonl) /
// isSynthetic (stdout) user line it writes directly before a local slash
// command's `<command-name>` line. That command line is the prompt a live
// bubble corresponds to; the caveat never produced one, so it is filtered at the
// same three sites as SOFT_INTERRUPT_MARKER. Requires the CLI's own mark and
// string content that is nothing but the tag, so a user prompt that merely
// mentions the tag keeps counting.
const LOCAL_COMMAND_CAVEAT_RE = /^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/;

export function isLocalCommandCaveatLine(obj: WireEnvelope): boolean {
  const content = obj?.message?.content;
  return obj?.type === 'user' && isCliInjectedLine(obj)
    && typeof content === 'string' && LOCAL_COMMAND_CAVEAT_RE.test(content.trim());
}

export function extractAttachedMarkers(text: string): { text: string; attachments: UserEchoAttachment[] } {
  const lines = text.split('\n');
  const keptLines: string[] = [];
  const attachments: UserEchoAttachment[] = [];
  for (const line of lines) {
    const m = line.match(ATT_LINE_RE);
    if (!m) { keptLines.push(line); continue; }
    const attPath = m[1];
    const filename = attPath.split(/[\\/]/).pop() ?? '';
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const kind = IMG_EXT.has(ext) ? 'image' : 'file';
    attachments.push({ kind, path: attPath, filename, name: filename });
  }
  // Trim any trailing blank lines that the marker(s) leave behind, but
  // preserve interior structure so leading prose stays intact.
  while (keptLines.length && keptLines[keptLines.length - 1].trim() === '') keptLines.pop();
  return { text: keptLines.join('\n'), attachments };
}

// Every text the orchestrator's interactive-tool deny carries, current and
// earlier; matched exactly.
const YIELDED_RESULT_TEXTS: ReadonlySet<unknown> = new Set([AWAITING_INPUT_MESSAGE, ...EARLIER_AWAITING_INPUT_MESSAGES]);

// Consolidate one user message's content blocks into UI events: each
// tool_result becomes its own event, and all text blocks (minus mid-turn
// notes, the author marker, the widget-reply record and `Attached file:` marker
// lines) are joined into a single `user_echo` carrying any extracted attachments
// — and the marker's author (src/promptAuthor.ts) and the record's replies
// (shared/widget.ts), the only source either is ever read from.
// The CLI may write several queued prompts on one line. A plugin's marker speaks
// only for the one text block before it, so the line is a plugin's only when
// every prompt text on it has its own plugin marker.
// Shared by the live path (Parser._handleUser) and both jsonl-replay branches
// in transcript.ts so live vs replay rendering stays byte-for-byte identical.
export function consolidateUserContent(contentBlocks: unknown[]): UiEvent[] {
  const out: UiEvent[] = [];
  const echoTexts: string[] = [];
  const echoAttachments: UserEchoAttachment[] = [];
  let author: PromptAuthor | null = null;
  const plugins: PromptAuthor[] = [];
  let unmarked = false; // a prompt text no plugin marker followed
  let open = false;     // the last prompt text, its marker still to come
  const promptText = () => { unmarked ||= open; open = true; };
  let widgetReplies: WidgetReply[] | null = null;
  for (const [i, raw] of contentBlocks.entries()) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as WireContentBlock;
    if (block.type === 'tool_result') {
      out.push({
        kind: 'tool_result',
        toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null,
        content: block.content ?? '',
        isError: !!block.is_error,
        // The orchestrator's own can_use_tool deny of an interactive tool:
        // handed to the user, not a failure. isError stays for the model's view.
        ...(YIELDED_RESULT_TEXTS.has(block.content) ? { yielded: true } : {}),
        finishedAt: Date.now(),
      });
    } else if (block.type === 'text') {
      if (typeof block.text !== 'string') continue;
      if (isWidgetReplyText(contentBlocks, i)) { promptText(); echoTexts.push(block.text); continue; }
      if (isMidTurnNoteContent(block.text)) continue;
      const marked = parseAuthorMarker(block.text);
      if (marked) {
        if (pluginAuthor(marked) === null) author = marked;
        else { plugins.push(marked); open = false; }
        continue;
      }
      const replies = widgetRepliesAt(contentBlocks, i);
      if (replies) { widgetReplies = [...(widgetReplies ?? []), ...replies]; continue; }
      promptText();
      const { text: leftover, attachments } = extractAttachedMarkers(block.text);
      if (leftover.length) echoTexts.push(leftover);
      for (const a of attachments) echoAttachments.push(a);
    }
  }
  if (author || (!unmarked && !open)) author = combineAuthors([...(author ? [author] : []), ...plugins]) ?? null;
  if (echoTexts.length || echoAttachments.length) {
    out.push({
      kind: 'user_echo',
      text: echoTexts.join('\n'),
      attachments: echoAttachments,
      ...(author ? { author } : {}),
      ...(widgetReplies ? { widgetReplies } : {}),
    });
  }
  return out;
}

// The CLI marks the Skill-content injection (the SKILL.md dumped back as a user
// message after a Skill tool_use) as CLI-injected, but puts the same mark on
// unrelated messages (compaction-continuation summaries, Stop-hook feedback),
// so the mark alone does not say "this is skill content". `pendingSkillLoads`, a
// per-stream/per-file queue of `{toolUseId, skill}` the caller pushes to on a
// Skill tool_use, correlates an injection back to its invocation
// (attachSkillLoad, for both the live parser and transcript.ts replay).
//
// Stdout allows only FIFO order (see skillInjectionMarker), where an entry whose
// injection never arrives could mislabel a later injected message. Two bounds:
// an erroring tool_result for its toolUseId drops that entry, and a genuine
// (non-injected) user_echo clears the whole queue. Still open: an orphan with no
// tool_result, followed by an unrelated injected message with no real turn in
// between.
function expireSkillLoads(pendingSkillLoads: PendingSkillLoad[] | null | undefined): void {
  if (pendingSkillLoads) pendingSkillLoads.length = 0;
}

// Normalize a source line into the marker attachSkillLoad reasons about. The
// CLI names the same fact differently per surface, and the surfaces are NOT
// interchangeable:
//   stdout envelope — `isSynthetic` (the CLI builds it as
//     `isMeta || isVisibleInTranscriptOnly`) and never carries
//     `sourceToolUseID`, so FIFO order is the only correlation available.
//   persisted jsonl — `isMeta` / `isVisibleInTranscriptOnly`, and every skill
//     injection carries `sourceToolUseID`: the id of its Skill tool_use. Exact
//     identity, so other meta lines cannot steal a pending entry.
// Derive both here: a call site testing one surface's field misses the other.
function skillInjectionMarker(obj: WireEnvelope): { injected: boolean; sourceToolUseId: string | null; identityOnly: boolean } {
  const persisted = obj?.isMeta === true || obj?.isVisibleInTranscriptOnly === true;
  const streamed = obj?.isSynthetic === true;
  return {
    injected: persisted || streamed,
    sourceToolUseId: typeof obj?.sourceToolUseID === 'string' ? obj.sourceToolUseID : null,
    // jsonl-shaped: identity is the only legal correlation on this surface.
    identityOnly: persisted && !streamed,
  };
}

// True for a user line the CLI itself injected — a skill's content, a command
// caveat, a compaction continuation (its `isCompactSummary` lines also carry
// `isVisibleInTranscriptOnly`, so that field adds nothing), hook feedback. The
// same line-level mark skillInjectionMarker reads, on both surfaces.
function isCliInjectedLine(obj: WireEnvelope): boolean {
  return skillInjectionMarker(obj).injected;
}

// Stamp `cliInjected: true` on the user_echo a CLI-injected line produced,
// whether or not a pending skill load matched it. Shared by the live path
// (Parser._handleUser) and transcript.ts replay, so the awaiting-user
// classifier (src/awaitingUser.ts) reads the same flag on both.
export function stampCliInjected(events: UiEvent[], source: WireEnvelope): UiEvent[] {
  if (!isCliInjectedLine(source)) return events;
  for (const ev of events) if (ev.kind === 'user_echo') ev.cliInjected = true;
  return events;
}

// Stamp `compactSummary: true` on the user_echo of the CLI's compaction
// summary. The caller decides WHICH line is the summary — replay reads the
// line's `isCompactSummary`, the live parser its boundary adjacency — so this
// just marks the echoes. The echo stays a user_echo (counted, `userIndex`ed).
export function stampCompactSummary(events: UiEvent[]): UiEvent[] {
  for (const ev of events) if (ev.kind === 'user_echo') ev.compactSummary = true;
  return events;
}

const narrowCount = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The `compaction` UI event for a `compact_boundary` line. One builder for both
// surfaces, because the CLI spells the metadata differently on each (stdout
// `compact_metadata.pre_tokens`, jsonl `compactMetadata.preTokens`); reading
// both here keeps live and replay events identical.
export function compactionEvent(obj: WireEnvelope): UiEvent {
  const meta = (obj.compact_metadata ?? obj.compactMetadata ?? {}) as Record<string, unknown>;
  const trigger = meta.trigger === 'auto' || meta.trigger === 'manual' ? meta.trigger : null;
  return {
    kind: 'compaction',
    trigger,
    preTokens: narrowCount(meta.pre_tokens ?? meta.preTokens),
    postTokens: narrowCount(meta.post_tokens ?? meta.postTokens),
    durationMs: narrowCount(meta.duration_ms ?? meta.durationMs),
  };
}

// `source` is the raw line: a stream-json stdout envelope live, a persisted
// jsonl object on replay.
export function attachSkillLoad(events: UiEvent[], source: WireEnvelope, pendingSkillLoads: PendingSkillLoad[] | null): UiEvent[] {
  if (!pendingSkillLoads) return events;
  for (const ev of events) {
    if (ev.kind === 'tool_result' && ev.isError) {
      const idx = pendingSkillLoads.findIndex((p) => p.toolUseId === ev.toolUseId);
      if (idx !== -1) pendingSkillLoads.splice(idx, 1);
    }
  }
  const echo = events.find((e) => e.kind === 'user_echo');
  if (!echo) return events;
  const { injected, sourceToolUseId, identityOnly } = skillInjectionMarker(source);
  if (sourceToolUseId) {
    // Exact match: this line names the Skill tool_use it was injected for.
    const idx = pendingSkillLoads.findIndex((p) => p.toolUseId === sourceToolUseId);
    if (idx !== -1) {
      const [pending] = pendingSkillLoads.splice(idx, 1);
      echo.skillLoad = { skill: pending.skill };
    }
    // Otherwise the id names nothing pending. Not "an injection for another
    // tool" — every sourceToolUseID line in the persisted corpus names a
    // Skill tool_use. It means the entry is gone or was never made: expired
    // by an intervening real turn, dropped by an erroring tool_result, or its
    // Skill tool_use sits outside the range being replayed. Either way there
    // is nothing to correlate with, so leave the queue alone (no FIFO
    // consumption) and don't expire: this isn't a real user turn.
    return events;
  }
  if (identityOnly) {
    // Distinct from the branch above: a jsonl-shaped injected line with no id
    // AT ALL — a compaction continuation or hook feedback, since every real
    // skill injection in a jsonl carries sourceToolUseID. No FIFO fallback
    // here; on this surface it could only ever mis-stamp. (An id-less skill
    // injection from some older CLI would simply not fold — same as before
    // this correlation existed, not a regression.)
    return events;
  }
  if (!injected) {
    expireSkillLoads(pendingSkillLoads);
    return events;
  }
  // Streamed injection: no identity on this surface, so fall back to the
  // CLI's synchronous tool_use -> tool_result -> injection ordering.
  if (!pendingSkillLoads.length) return events;
  const pending = pendingSkillLoads.shift();
  if (!pending) return events; // defensive — length was just checked; keeps the shift result honest
  echo.skillLoad = { skill: pending.skill };
  return events;
}

// A `user_echo` for a top-level (non-sub-agent) user prompt — i.e. one that
// marks a turn boundary. Sub-agent echoes carry a parentToolUseId. Shared by
// the event ring (instances.ts) and the paging/archive code (eventArchive.ts).
type OuterUserEcho = UiEventOf<'user_echo'> & { parentToolUseId?: null };
export function isOuterUserEcho(ev: UiEvent | null | undefined): ev is OuterUserEcho {
  return ev?.kind === 'user_echo' && !ev.parentToolUseId;
}

// A child at index c whose nearest preceding head sits at h forbids cuts
// h < start <= c: such a suffix includes the child but not its head. A child
// with no head at or before it forbids every cut through c. Intervals are
// per-child, not per-group, so a head arriving AFTER one of its own children
// cannot cover it — the child is pushed out instead of rendered head-less.
// Merging the integer intervals resolves all overlapping constraints at once
// instead of oscillating between groups. Each (group, head-generation) opens
// at most one interval, so the sort stays O(g log g) in practice.
function groupBoundaryComponents(arr: UiEvent[], end: number): BoundaryInterval[] {
  const intervals: BoundaryInterval[] = [];
  const groups = new Map<string, GroupState>();
  const stateFor = (id: string): GroupState => {
    let state = groups.get(id);
    if (!state) {
      state = { head: -1, interval: null };
      groups.set(id, state);
    }
    return state;
  };

  for (let i = 0; i < end; i++) {
    const ev = arr[i];
    if (!ev) continue;
    const toolUseId = 'toolUseId' in ev && typeof ev.toolUseId === 'string' ? ev.toolUseId : null;
    if (toolUseId && (ev.kind === 'tool_use_start' || ev.kind === 'tool_use')) {
      const state = stateFor(toolUseId);
      state.head = i;
      state.interval = null; // a new head opens a new generation
    }
    const parentToolUseId = typeof ev.parentToolUseId === 'string' ? ev.parentToolUseId : null;
    if (parentToolUseId) {
      const state = stateFor(parentToolUseId);
      if (state.interval) {
        state.interval.right = i; // same generation — extend to the later child
      } else {
        state.interval = {
          left: state.head >= 0 ? state.head + 1 : 0,
          right: i,
          headless: state.head < 0,
        };
        intervals.push(state.interval);
      }
    }
  }
  intervals.sort((a, b) => a.left - b.left || a.right - b.right);

  const merged: BoundaryInterval[] = [];
  for (const interval of intervals) {
    const tail = merged[merged.length - 1];
    if (!tail || interval.left > tail.right + 1) {
      merged.push({ ...interval });
      continue;
    }
    tail.right = Math.max(tail.right, interval.right);
    tail.headless ||= interval.headless;
  }
  return merged;
}

function forbiddenComponentAt(components: BoundaryInterval[], index: number): BoundaryInterval | null {
  let lo = 0, hi = components.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (components[mid].left <= index) lo = mid + 1;
    else hi = mid;
  }
  const component = components[lo - 1] ?? null;
  return component && index <= component.right ? component : null;
}

function resolveGroupBoundary(components: BoundaryInterval[], start: number): number {
  const component = forbiddenComponentAt(components, start);
  if (!component) return start;
  return component.headless ? component.right + 1 : component.left - 1;
}

// Does [start, end) hold a sub-agent child whose owning head is missing from
// arr[0, end)? Such a child can never be served from `arr` alone — the snap
// pushes the window start PAST it (see resolveGroupBoundary's headless branch)
// — so backward paging uses this to decide whether more history has to be
// loaded before the window is resolved (eventArchive.ts needArchive). Headless-
// ness is judged over [0, end), exactly as groupBoundaryComponents does, so a
// child whose head sits below `start` is servable and does NOT count.
export function hasHeadlessChildIn(arr: UiEvent[], start: number, end: number): boolean {
  end = Math.max(0, Math.min(end, arr.length));
  start = Math.max(0, Math.min(start, end));
  // A component's `right` IS a child index, so right >= start means at least
  // one of its children lies inside the window.
  return groupBoundaryComponents(arr, end).some(c => c.headless && c.right >= start);
}

// Test-only export of the group resolver: production resolves groups through
// snapStartToQuiescent, which uses the same groupBoundaryComponents while also
// honoring quiescence.
// Snaps a window-start index so no sub-agent child event in [start, end) is
// orphaned: a child whose head is available pulls the start back to that head,
// a child with no head at or before it pushes the start past THAT CHILD (and
// the component it merges into) — not past its whole group, whose later
// children may still have a head above them and stay servable.
export function snapStartToGroupBoundary(arr: UiEvent[], start: number, end: number): number {
  end = Math.max(0, Math.min(end, arr.length));
  start = Math.max(0, Math.min(start, end));
  return resolveGroupBoundary(groupBoundaryComponents(arr, end), start);
}

// --- Quiescent-point chunking ----------------------------------------------
//
// A cut index i is QUIESCENT when reconstruction state is empty at the seam:
// no outer text/thinking/tool block is mid-stream (text blocks open at their
// first text_delta — there is no text_start) and every outer tool_use seen
// has received its tool_result. A page/tail sliced at a quiescent index
// contains only whole outer blocks and complete tool round-trips, so the
// client's isolated per-chunk renderer never shows a half block.
//
// SECOND CONSUMER: Instance feeds one QuiescenceScan live from _emitUi and
// reads it to decide when an armed deferred (⏸) interrupt fires
// (_atInterruptBoundary), so a change to the scan also moves that abort.
//
// Outer user_echo / turn_end / turn_boundary FORCE-RESET the state. Without
// the reset, a hard-interrupted turn (a tool_use whose tool_result never
// arrives) would poison every later index forever.
//
// SUB-AGENT events (parentToolUseId != null) are deliberately IGNORED by this
// scan. Async sub-agents interleave their block PARTS with the outer turn's
// (and each other's), so nested-block wholeness cannot come from a linear
// scan — it comes from the group-boundary resolver, which moves the cut in
// either direction. A child with no head at or before it in [0, end) has the
// cut pushed past it rather than being served orphaned, except where that would
// leave the window empty (lastQuiescentAtOrBefore). Do NOT extend this state
// machine to nested blocks: it would destroy quiescent density across every
// background-task region while adding nothing the group snap already
// guarantees.

// The `${msgId}:${blockIdx}` half of a block key — the identity the client's
// renderer also keys blocks by, and what the progression retire below compares.
type BlockEvent = Pick<UiEventOf<'text_delta'>, 'msgId' | 'blockIdx'>;
function blockOwner(ev: BlockEvent): string { return `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}`; }
function blockKey(ev: BlockEvent, type: string): string { return `${blockOwner(ev)}:${type}`; }

// An outer turn_end also force-resets (see header comment above).
function isOuterTurnEnd(ev: UiEvent): boolean {
  return ev?.kind === 'turn_end' && !ev.parentToolUseId;
}

// Null unless the event carries BOTH a msgId and a numeric blockIdx — see the
// guard note in the class comment below.
function namedBlock(ev: UiEvent): string | null {
  if (!('blockIdx' in ev) || typeof ev.blockIdx !== 'number' || ev.msgId == null || ev.msgId === '') return null;
  return blockOwner(ev);
}

// TWO DISCHARGE PATHS:
//
//   1. a block's own close event (text_end / thinking_end / tool_use), plus the
//      turn-boundary force-reset;
//   2. PROGRESSION — the appearance of a DIFFERENT `${msgId}:${blockIdx}` key
//      retires every open block that is not that key.
//
// Path 2 exists because a close can be withheld. A substitution backend's
// gateway can send a `content_block_start` with no `content_block.type` (the
// block then opens on its first text_delta) or with `"output_text"`, and
// content_block_stop emits nothing for either. With only path 1 that latches
// the live consumer's armed interrupt and the turn runs to completion silently.
// Path 2 retires such a block one block late.
//
// PATH 2 MARKS, IT DOES NOT DELETE. A never-closed block is UNFINISHED, so a
// paging cut after it would end the preceding page on a dangling block. It
// therefore stays in `openBlocks`, `empty` keeps its meaning, and paging's
// quiescent cut indices are identical by construction on every stream. Do not
// "clean this up" into a delete: that hands paging extra cuts wherever a stale
// block is followed by one that closes normally. What path 2 publishes is
// `boundarySeq`, which only the live abort needs: paging asks "is state empty
// AT index i", the abort "has a boundary been crossed SINCE I ARMED".
//
// THE GUARD IS LOAD-BEARING: the retire reads ONLY events that carry BOTH a
// msgId and a numeric blockIdx. An event that names no block (`system`,
// `tool_result`, a bare `assistant_message`) must retire nothing, or an armed
// interrupt can cut a block that is still streaming. The guard alone does not
// ensure this for the parser's `assistant_message`: it can carry both fields, so
// one whose key differs from an open block's retires that block.
//
// TOOL SPANS ARE STRICT AND STAY STRICT: `pendingTools` is discharged only by a
// matching `tool_result` or a turn boundary — never by progression. In the
// outer tool spans measured, on the identity and substitution backends, every
// msgId change with a span open was on a dangling span, so progression would
// buy nothing while risking the one failure that discards live work. A renamed
// tool id is unattested (no orphan `tool_result` ids in that measurement) and
// is left to the caller-side deadline backstop; if one is ever seen, re-run the
// orphan-`tool_result` scan.
// One open block: which `${msgId}:${blockIdx}` owns it, and whether it has
// already been counted as retired by path 2 (`stale`) — a stale block is still
// unfinished for `empty`'s purposes, but must not be counted a second time.
interface OpenBlock { owner: string; stale: boolean }

export class QuiescenceScan {
  openBlocks = new Map<string, OpenBlock>(); // `${msgId}:${blockIdx}:${type}` mid-stream
  pendingTools = new Set<string>();          // toolUseId awaiting its tool_result
  // Monotonic count of block retirements — its own close, a progression mark, or
  // a turn-boundary clear over blocks not already marked. THE ONLY THING PATH 2
  // PUBLISHES: read against an arm-time snapshot by
  // Instance._maybeFireArmedInterrupt, and never reset except with the whole scan.
  boundarySeq = 0;
  get empty(): boolean { return this.openBlocks.size === 0 && this.pendingTools.size === 0; }
  _open(key: string, ev: BlockEvent): void {
    this.openBlocks.set(key, { owner: blockOwner(ev), stale: false });
  }
  // Path 1: a block's own close. Counts once — a block already marked stale by
  // path 2 was counted there.
  _close(key: string): void {
    const open = this.openBlocks.get(key);
    if (!open) return;
    this.openBlocks.delete(key);
    if (!open.stale) this.boundarySeq += 1;
  }
  apply(ev: UiEvent): void {
    if (!ev || ev.parentToolUseId) return; // nested — group integrity covers these
    // Path 2. Before the switch, so an event that opens a block first marks
    // whatever block it displaced and then adds its own.
    const named = namedBlock(ev);
    if (named !== null) {
      for (const open of this.openBlocks.values()) {
        if (open.stale || open.owner === named) continue;
        open.stale = true;
        this.boundarySeq += 1;
      }
    }
    switch (ev.kind) {
      case 'user_echo':
      case 'turn_end':
      case 'turn_boundary': // replay's only mark of an unprompted turn's start
        for (const open of this.openBlocks.values()) if (!open.stale) this.boundarySeq += 1;
        this.openBlocks.clear(); this.pendingTools.clear(); break;
      case 'text_delta':     this._open(blockKey(ev, 'text'), ev); break;
      case 'text_end':       this._close(blockKey(ev, 'text')); break;
      case 'thinking_start':
      case 'thinking_delta': this._open(blockKey(ev, 'thinking'), ev); break;
      case 'thinking_end':   this._close(blockKey(ev, 'thinking')); break;
      case 'tool_use_start':
      case 'tool_use_input_delta':
        this._open(blockKey(ev, 'tool'), ev);
        if (typeof ev.toolUseId === 'string') this.pendingTools.add(ev.toolUseId);
        break;
      case 'tool_use': // block finalized; the SPAN stays open until tool_result
        this._close(blockKey(ev, 'tool'));
        if (typeof ev.toolUseId === 'string') this.pendingTools.add(ev.toolUseId);
        break;
      case 'tool_result':
        if (typeof ev.toolUseId === 'string') this.pendingTools.delete(ev.toolUseId);
        break;
      default: break; // message_start / system / assistant_message / … are state-neutral
    }
  }
}

// Nearest index <= i where the scan state is known: index 0 (array start),
// `resetIdx` (an externally-declared discontinuity, e.g. the archive→ring
// seam — state must never be scanned across it), or an outer
// user_echo/turn_end (both force-reset).
function nearestResetOrigin(arr: UiEvent[], i: number, resetIdx: number): number {
  for (let j = i; j > 0; j--) {
    if (j === resetIdx || isOuterUserEcho(arr[j]) || isOuterTurnEnd(arr[j])) return j;
  }
  return 0;
}

// Core quiescent search. Returns `start` when it is already quiescent, else
// (allowForward) the first quiescent index inside (start, end) — keeps the
// window small — else the nearest quiescent index below `start`. A backward
// result always exists within the current turn (its reset origin is
// reachable), so the reach is bounded by one turn / one giant block run,
// never unbounded. Index 0, `resetIdx` and outer user_echo indices are
// quiescent BY FIAT (cutting right before a turn boundary is the legacy
// behavior; the seam and the array start are boundaries by construction).
function quiesceStart(arr: UiEvent[], start: number, end: number, resetIdx: number, allowForward: boolean): number {
  if (start <= 0) return 0;
  if (start === resetIdx || isOuterUserEcho(arr[start])) return start;
  const r = nearestResetOrigin(arr, start - 1, resetIdx);
  // At a turn_end origin the state BEFORE the event is unknown — it only
  // becomes known-empty after applying it, so index r itself is not claimable.
  const originValid = r === 0 || r === resetIdx || isOuterUserEcho(arr[r]);
  const scan = new QuiescenceScan();
  let best = -1;
  for (let i = r; i < end; i++) {
    const fiat = i === resetIdx || isOuterUserEcho(arr[i]);
    const quiescent = fiat || (scan.empty && (i > r || originValid));
    if (quiescent) {
      if (i === start) return start;
      if (i < start) best = i;
      else if (allowForward) return i;
      else break;
    } else if (i > start && !allowForward) break;
    scan.apply(arr[i]);
  }
  return best !== -1 ? best : start; // nothing reachable — raw start stands
}

function collectQuiescentCuts(arr: UiEvent[], end: number, resetIdx: number): number[] {
  const cuts: number[] = [];
  let scan = new QuiescenceScan();
  for (let i = 0; i < end; i++) {
    if (i === resetIdx) scan = new QuiescenceScan();
    const fiat = i === resetIdx || isOuterUserEcho(arr[i]);
    if (fiat || scan.empty) cuts.push(i);
    scan.apply(arr[i]);
  }
  cuts.push(end); // the empty suffix is always a safe final fallback
  return cuts;
}

function lowerBound(values: number[], target: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function firstCombinedBoundary(cuts: number[], components: BoundaryInterval[], from: number): number {
  let i = lowerBound(cuts, from);
  while (i < cuts.length) {
    const cut = cuts[i];
    const component = forbiddenComponentAt(components, cut);
    if (!component) return cut;
    i = lowerBound(cuts, component.right + 1);
  }
  return cuts[cuts.length - 1];
}

function lastCombinedBoundary(cuts: number[], components: BoundaryInterval[], through: number): number {
  let i = lowerBound(cuts, through + 1) - 1;
  while (i >= 0) {
    const cut = cuts[i];
    const component = forbiddenComponentAt(components, cut);
    if (!component) return cut;
    if (component.headless) return -1; // its interval starts at index 0
    i = lowerBound(cuts, component.left) - 1;
  }
  return -1;
}

// Smallest quiescent index in [from, bound), or -1. Used by EventLog._trim
// to keep the post-eviction ring head on whole blocks when no turn boundary
// is in reach. Assumes arr[0] opens on a boundary (true by induction over
// trims, except after a plain-cut last resort — a documented degradation).
export function firstQuiescentAtOrAfter(arr: UiEvent[], from: number, bound: number): number {
  if (from <= 0) return 0;
  const r = nearestResetOrigin(arr, from, -1);
  const originValid = r === 0 || isOuterUserEcho(arr[r]);
  const scan = new QuiescenceScan();
  for (let i = r; i < bound; i++) {
    const fiat = isOuterUserEcho(arr[i]);
    const quiescent = fiat || (scan.empty && (i > r || originValid));
    if (quiescent && i >= from) return i;
    scan.apply(arr[i]);
  }
  return -1;
}

// Largest quiescent index at or below `at` (bounded, like every backward
// quiescent search here, by `at`'s own reset origin), or `at` itself when its
// turn holds none — the same "raw start stands" degradation quiesceStart
// documents. eventArchive.ts's pageCombined uses this as the backstop when
// snapStartToQuiescent rejects a whole backward window (its only content was
// headless sub-agent children): the pre-snap window start is under no
// obligation to be quiescent, so back off to the last quiescent cut instead
// of serving nothing. Instance.snapshotTail uses it the same way for a
// would-be-empty tail.
export function lastQuiescentAtOrBefore(
  arr: UiEvent[], at: number, { resetIdx = -1 }: { resetIdx?: number } = {},
): number {
  const start = Math.max(0, Math.min(at, arr.length - 1));
  if (start <= 0) return 0;
  return quiesceStart(arr, start, start + 1, resetIdx, false);
}

// Snap a window-start index to a cut that is both quiescent and preserves
// sub-agent group integrity. `resetIdx` marks the archive→ring seam inside a
// combined array (see eventArchive.ts): it resets only quiescence state, while
// group heads remain visible across the seam.
//
// Group constraints are merged before resolution. A surviving-only forbidden
// component prefers the nearest combined-valid cut on its left (keep the
// complete group); a component connected to a headless group searches right
// (exclude every unavailable group). Both searches move monotonically across
// finite quiescent cuts/components, so they cannot oscillate.
export function snapStartToQuiescent(arr: UiEvent[], start: number, end: number, { resetIdx = -1 }: { resetIdx?: number } = {}): number {
  end = Math.max(0, Math.min(end, arr.length));
  start = Math.max(0, Math.min(start, end));
  if (start === end) return end;

  const components = groupBoundaryComponents(arr, end);
  start = quiesceStart(arr, start, end, resetIdx, true);
  const component = forbiddenComponentAt(components, start);
  if (!component) return start;

  const cuts = collectQuiescentCuts(arr, end, resetIdx);
  if (component.headless) {
    return firstCombinedBoundary(cuts, components, component.right + 1);
  }

  const backward = lastCombinedBoundary(cuts, components, component.left - 1);
  if (backward >= 0) return backward;
  return firstCombinedBoundary(cuts, components, component.right + 1);
}

export default Parser;
