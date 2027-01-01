// The conversation as data. Consumes the server's parser-style UI events
// (kind: text_delta, tool_use, user_echo, …) and maintains a tree of plain
// nodes that React renders (./Conversation.tsx). No DOM here, so every
// sequencing rule — dedupe by `_seq`, one assistant envelope per streak of
// calls, the machinery run folded into an action group, sub-agent nesting,
// parked child events, compaction, segment provenance, the lazy-history splice —
// lives in one testable place.
//
// Mutation model: nodes are mutable; every change bumps the node's `rev` and its
// ancestors', and schedules one notification. Components memoize on `rev`.

import { parseWakeCallback, type ParsedWake } from '@shared/wakeCallback';
import { parseIdleRenewNudge } from '@shared/idleRenewNudge';
import { parseRenewSeed } from '@shared/renewSeed';
import { parseForwardFrame, splitForwardedMessages } from '@shared/forwardFrame';
import { pluginAuthor, promptOrigin } from '@shared/promptOrigin';
import { parseLeadingChip } from '@shared/contextChip';
import { pluginToolOf, SUBMIT_OUTPUT_WIRE_NAME } from '@shared/toolName';
import { splitWidgetResult, type Widget, type WidgetReply } from '@shared/widget';
import { normalizeQuestions, parseCanonicalUserQuestionAnswers } from '@shared/userQuestionAnswers';
import type { CompletedTask, SystemData, UiEvent, UiEventOf } from '@shared/uiEvent';
import { splitResultContent } from './format';
import type { CardInputs } from './cardInputs';

// ── Node types ───────────────────────────────────────────────────────────

type Base = { id: string; rev: number; parent: ParentRef };
type ParentRef = NodeT | ConversationModel | null;

// Collapse state: a node's `reader` holds the open/closed and rendered/raw choices the
// reader makes on it. It lives on the node, so it outlives the view's remounts and a
// closed card's unmounted content; a transcript replaced in place builds new nodes,
// which start at the defaults their creation sets.

/** A text's two views: markdown rendered, or its literal source. */
export type TextView = 'rendered' | 'raw';

export type TextNode = Base & { type: 'text'; buffer: string; finalized: boolean };
/** A progress note Claude sends as thinking straight after a redacted block: shown in the flow, never copied or spoken. */
export type NarrationNode = Base & { type: 'narration'; buffer: string; finalized: boolean };
export type ThinkingNode = Base & { type: 'thinking'; buffer: string; finalized: boolean; redacted: boolean; tokens: number; reader: { open: boolean } };
export type ResultNode = Base & {
  type: 'result';
  toolUseId: string | null;
  content: unknown;
  isError: boolean;
  yielded: boolean;
  agentUsage: { tokens: number; toolUses: number | null } | null;
  /** `full`: the reader asked for the whole of a truncated output. `folds`: the reader's JSON-tree folds, keyed `part:nodeId`; absent = the default. */
  reader: { open: boolean; full: boolean; folds: Record<string, boolean> };
};
export type ToolStatus = 'streaming' | 'running' | 'done' | 'errored' | 'handed to user' | 'incomplete';
export type ToolNode = Base & {
  type: 'tool';
  name: string;
  toolUseId: string | null;
  partialJson: string;
  input: Record<string, any> | null;
  status: ToolStatus;
  startedAt: number | null;
  elapsedMs: number | null;
  agentUsage: { tokens: number; toolUses: number | null } | null;
  result: ResultNode | null;
  sub: ConversationModel | null;
  /** The context hooks added to this call, in arrival order. */
  hookContexts: HookContextNode[];
  /** The card, its sub-agent section, and its Arguments. `argsFolds`: the reader's folds in the Arguments JSON tree, keyed by container id; absent = the default. */
  reader: { open: boolean; subOpen: boolean; argsOpen: boolean; argsFolds: Record<string, boolean> };
};
export type CallUsageNode = Base & { type: 'call_usage'; ev: UiEventOf<'call_usage'> };
export type GroupChild = ThinkingNode | ToolNode | ResultNode | CallUsageNode;
export type GroupNode = Base & { type: 'group'; children: GroupChild[]; open: boolean; userToggled: boolean };
/** A plugin page shown in the chat right after the tool call that asked for it (docs/plugins/widgets.md). */
export type WidgetNode = Base & {
  type: 'widget';
  toolUseId: string;
  pluginId: string;
  tool: string;
  widget: Widget;
  arguments: Record<string, any>;
  /** The call's result text, without the widget block. */
  result: string;
  /** What the user has sent from this widget, oldest first. Replaced, never mutated. */
  replies: readonly string[];
  /** `expanded`: the reader lifted the height cap. */
  reader: { expanded: boolean };
};
/** A `ToolNode` here is the session's `submit_output` call, which stands outside the action groups. */
export type AssistantChild = TextNode | NarrationNode | GroupNode | CallUsageNode | WidgetNode | ToolNode;
export type AssistantNode = Base & {
  type: 'assistant';
  children: AssistantChild[];
  view: 'rendered' | 'raw';
  planText: string | null;
  /** The open action group, while the machinery run continues. */
  openGroup: GroupNode | null;
};
export type UserVariant = 'plain' | 'wake' | 'wake-message' | 'idle-nudge' | 'renew' | 'forward' | 'answer' | 'plugin';
export type UserNode = Base & {
  type: 'user';
  variant: UserVariant;
  /** The raw event text (what rewind/fork send back). */
  rawText: string;
  /** The user-text body shown below any folded part ('' when none). */
  displayText: string;
  transcribed: boolean;
  /** The id of the plugin that wrote this message (several joined by `,`); `displayText` is its text as sent. */
  plugin: string | null;
  /** Sent from a chat widget; `displayText` is what it sent. */
  fromWidget: boolean;
  /** The context chip the composer sent this message with (shared/contextChip.ts); `displayText` is what was typed after it. */
  contextChip: { title: string; data: string } | null;
  skill: { name: string; text: string } | null;
  /** What cc woke this conductor with: its report about a session, or that session's own message. */
  wake: ParsedWake | null;
  idleNudge: { summary: string; body: string } | null;
  renew: { text: string } | null;
  forward: { payload: string; count: number } | null;
  answer: { questions: any[]; answers: any[] | null } | null;
  attachments: any[];
  /** The context a UserPromptSubmit hook added to this prompt, in arrival order. */
  hookContexts: HookContextNode[];
  userIndex: number | null;
  segmentId: string | null;
  origin: string;
  /** The prompt's view, and its fold (skill, wake or mid-turn message, idle nudge, renew or forward) with the fold body's view. */
  reader: { view: TextView; foldOpen: boolean; foldView: TextView };
};
/**
 * `reader.open`: a task notification's fold. `inCard`: the notification's Agent card already shows its
 * report: its transcript's last text, trimmed, is the notification's `summary`.
 */
export type SystemNode = Base & { type: 'system'; ev: UiEventOf<'system'>; inCard: boolean; reader: { open: boolean } };
export type TurnEndNode = Base & { type: 'turn_end'; ev: UiEventOf<'turn_end'> };
export type PlanNode = Base & {
  type: 'plan';
  ev: UiEventOf<'plan_request'>;
  autoApproved: boolean;
  submitted: false | 'approve' | 'reject';
  failedReason: string | null;
  /** The feedback typed into the card; its decision sends it, and it stays shown after. */
  feedback: string;
};
export type AnswerState =
  | { kind: 'none' }
  | { kind: 'option'; label: string; note?: string }
  | { kind: 'multi'; labels: string[]; note?: string }
  | { kind: 'custom'; text: string };
export type QuestionNode = Base & {
  type: 'question';
  toolUseId: string | null;
  questions: any[];
  answers: AnswerState[];
  drafts: string[];
  /** The question whose tab is showing. */
  tab: number;
  submitted: boolean;
  answered: boolean;
  failedReason: string | null;
};
export type TaskCompletionNode = Base & { type: 'task_completion'; tasks: CompletedTask[] };
export type QueuedNode = Base & { type: 'queued'; ev: UiEventOf<'overage_message_queued'>; delivered: boolean };
export type CompactionNode = Base & {
  type: 'compaction';
  state: 'running' | 'done' | 'failed';
  trigger: string | null;
  preTokens: number | null;
  postTokens: number | null;
  error: string | null;
  summary: string | null;
  /** The summary's fold and its view. */
  reader: { open: boolean; view: TextView };
};
export type DividerNode = Base & { type: 'divider'; kind: 'gap' | 'seam' | 'replayed'; segmentId?: string | null; count?: number };
/**
 * Text a hook added to the model's context. It hangs off its prompt or its tool card; a root item only while its
 * target is not rendered (a tool context then moves into its card when the card appears). `reader`: its fold.
 */
export type HookContextNode = Base & { type: 'hook_context'; ev: UiEventOf<'hook_context'>; reader: { open: boolean; view: TextView } };

export type RootItem =
  | UserNode | AssistantNode | SystemNode | TurnEndNode | PlanNode | QuestionNode
  | TaskCompletionNode | QueuedNode | CompactionNode | DividerNode | HookContextNode;
export type NodeT = RootItem | AssistantChild | GroupChild;
/** The nodes that carry a `reader`. */
export type ReaderNode = ThinkingNode | ResultNode | ToolNode | UserNode | SystemNode | CompactionNode | HookContextNode | WidgetNode;

// ── Rules shared with the old renderer ───────────────────────────────────

// System annotations that END the machinery run (interrupt, process death).
const RUN_ENDING_SYSTEM_SUBTYPES = new Set(['soft_interrupted', 'exit', 'crashed']);
// Account and cache notices, and a background task's notification: one landing after a turn's last
// item renders below that turn's turn-end row.
const TURN_TAIL_NOTICES = new Set(['rate_limit_event', 'cache_miss']);
const isTurnTailNotice = (it: RootItem | undefined) => it?.type === 'system'
  && (TURN_TAIL_NOTICES.has(it.ev.subtype) || (it.ev.subtype === 'task_notification' && it.ev.data?.notified === true));
/** Where a turn-end row goes in `items`: above the run of turn-tail notices `items` ends with. */
function turnEndSlot(items: RootItem[]): number {
  let at = items.length;
  while (at > 0 && isTurnTailNotice(items[at - 1])) at--;
  return at;
}
// Content that ends the window in which a compaction's own command output is absorbed.
const COMPACTION_WINDOW_ENDERS = new Set(['text_delta', 'thinking_start', 'tool_use_start', 'tool_result', 'turn_end', 'turn_boundary']);
const TRANSCRIBED_PREFIX = '<transcribed>\n';
// A result outside its call's card longer than this many characters starts collapsed.
const LOOSE_RESULT_OPEN_MAX = 600;

const SHOWN_SYSTEM_SUBTYPES = new Set([
  'init', 'stderr', 'exit', 'spawn_error', 'crashed',
  'permission_denied', 'history_load_error', 'auto_stop_overage',
  'auto_resume', 'auto_resume_skipped', 'soft_interrupted', 'drain_abort',
  'model_changed', 'model_switch_failed', 'cache_miss', 'playbook_warn', 'event_log_blocked', 'renew_error',
]);

/** Which system events the conversation shows; the rest is per-turn noise. */
export function shouldRenderSystem(ev: UiEventOf<'system'>): boolean {
  const sub = ev.subtype;
  if (sub === 'rate_limit_event') {
    const status = ev.data?.rate_limit_info?.status;
    return !!status && status !== 'allowed';
  }
  if (sub === 'status') return false;
  if (sub === 'task_progress' || sub === 'task_started' || sub === 'task_updated') return false;
  if (sub === 'task_notification') return ev.data?.notified === true;
  return SHOWN_SYSTEM_SUBTYPES.has(sub);
}

export const isCompactCommandText = (t: string) => /^<command-name>\/compact<\/command-name>/.test(t);
export const isClearCommandText = (t: string) => /^<command-name>\/clear<\/command-name>/.test(t);

// A renewal's `/clear` command line is replay-only: the live clear emits no echo. The reseed directly below it is
// sent only by cc, so it proves a managed renewal and the line is dropped; a typed `/clear` has no reseed and keeps its bubble.
function isRenewalClearEcho(echo: RootItem | undefined, below: RootItem | undefined): boolean {
  return echo?.type === 'user' && echo.variant === 'plain' && isClearCommandText(echo.rawText)
    && below?.type === 'user' && below.variant === 'renew';
}
export const isLocalCommandStdoutText = (t: string) => /^<local-command-stdout>[\s\S]*<\/local-command-stdout>$/.test(t.trim());

/** Which user-bubble actions an instance in `status` takes. Rewind needs idle; fork works mid-turn. */
export function userActionsForStatus(status: string | null | undefined) {
  return { rewind: status === 'idle', fork: status === 'idle' || status === 'turn' };
}

/** Whether a result outside its call's card starts open: short or showing an image, and neither failed nor handed to the user. */
function looseResultOpens(ev: { content: unknown; isError: boolean; yielded?: boolean }): boolean {
  if (ev.isError || ev.yielded) return false;
  const { text, images } = splitResultContent(ev.content);
  return images.length > 0 || text.length < LOOSE_RESULT_OPEN_MAX;
}

/** The last text block a (sub-)conversation shows, trimmed; null when it shows none. */
function lastText(m: ConversationModel): string | null {
  for (let i = m.items.length - 1; i >= 0; i--) {
    const it = m.items[i];
    if (it.type !== 'assistant') continue;
    for (let k = it.children.length - 1; k >= 0; k--) {
      const c = it.children[k];
      if (c.type === 'text') return c.buffer.trim();
    }
  }
  return null;
}

/**
 * Whether the reader has something open in `n` that folding its run would take off the screen. A row that is
 * open without the reader (a short loose result, a sub-agent's section, its collecting group) does not count.
 */
function readerExpanded(n: NodeT): boolean {
  switch (n.type) {
    case 'tool': return n.reader.open || (n.reader.subOpen && !!n.sub && n.sub.items.some(readerExpanded));
    case 'thinking': return n.reader.open && !n.redacted;
    case 'result': return n.reader.open && !looseResultOpens(n);
    case 'widget': return n.reader.expanded;
    case 'group': return n.open && (n.userToggled || n.children.some(readerExpanded));
    case 'assistant': return n.children.some(readerExpanded);
    case 'user': return n.reader.foldOpen || n.hookContexts.some(readerExpanded);
    case 'system': case 'compaction': case 'hook_context': return n.reader.open;
    default: return false;
  }
}

function answersToLock(questions: any[], text: string): AnswerState[] {
  return parseCanonicalUserQuestionAnswers(questions, text) ?? questions.map(() => ({ kind: 'none' as const }));
}

let nextId = 1;
const newId = () => `n${nextId++}`;

/** A content block's address, as the streamed events and the envelope reconcile both supply it. */
type BlockRef = { kind: UiEvent['kind']; msgId: string | null; blockIdx: number };

// ── The model ────────────────────────────────────────────────────────────

export type ModelOptions = {
  isSub?: boolean;
  /** The tool node hosting this sub-conversation. */
  host?: ToolNode | null;
  /** The top-level model (notifications go through it). */
  root?: ConversationModel | null;
  /** Backing segment of the first rendered event (a lazy page's `pageSegment`). */
  segmentId?: string | null;
  /** For a batch rendered off the live model: reads the live current segment. */
  currentSegmentGetter?: (() => string | null) | null;
  answeredQuestions?: Map<string | null, string> | null;
  questionNodes?: Map<string | null, QuestionNode> | null;
  planNodes?: Map<string | null, PlanNode> | null;
  /** Where a card's unsent input outlives a transcript replaced in place; without it the input lives on the node alone. */
  cardInputs?: CardInputs | null;
  /** Fired when an outer assistant text block finalizes (TTS auto-speak). */
  onAssistantText?: ((node: TextNode) => void) | null;
};

export class ConversationModel {
  items: RootItem[] = [];
  rev = 0;
  /** How many times clear() ran: a view tells the transcript it was showing from a replacement by it. */
  clears = 0;
  readonly isSub: boolean;
  readonly host: ToolNode | null;
  readonly root: ConversationModel;
  segmentId: string | null;
  currentSegmentId: string | null = null;
  /** The current segment a lazy page reported, used until the live view learns its own. */
  private pageCurrentSegmentId: string | null = null;
  private currentSegmentGetter: (() => string | null) | null;
  onAssistantText: ((node: TextNode) => void) | null;

  readonly cardInputs: CardInputs | null;
  questionNodes: Map<string | null, QuestionNode>;
  planNodes: Map<string | null, PlanNode>;
  answeredQuestions: Map<string | null, string>;
  private blocksByKey = new Map<string, TextNode | NarrationNode | ThinkingNode | ToolNode>();
  toolBlocks = new Map<string | null, ToolNode>();
  private seenSeq = new Set<number>();
  private messageWraps = new Map<string | null, AssistantNode>();
  private reconcileCounts = new Map<string | null, number>();
  private subConvs = new Map<string, ConversationModel>();
  /**
   * Root model only: the backgrounded runs still going, run key → the toolUseId hosting the run. An outer
   * run-ender does not end such an agent's run, so its sub-agent's groups stay open until its
   * task_notification or the process dies. A run key is the run's `task_id`, else its toolUseId: a
   * resumed Agent starts a new run on the same tool use.
   */
  private backgroundTasks = new Map<string, string>();
  /** Root model only: the run keys whose notification has arrived; a task_started read after it does not reopen them. */
  private endedTasks = new Set<string>();
  private activeWrap: AssistantNode | null = null;
  private activeThinkingKey: string | null = null;
  /**
   * A mid-turn prompt left a live run open. The next message this model starts renders below that
   * prompt, so it closes the run instead of continuing it.
   */
  private heldLiveRun = false;
  /** First assistant wrap before any segment-closer: the merge target for a page spliced above. */
  leadingAssistantWrap: AssistantNode | null = null;
  private sawSegmentCloser = false;
  /** Live sub-agent events whose parent Agent block isn't rendered yet. */
  orphanChildEvents = new Map<string | null, UiEvent[]>();
  /** Live call_usage events whose message isn't rendered yet, by msgId: a tail or page can start between the two. */
  orphanCallUsage = new Map<string, UiEventOf<'call_usage'>>();
  /** Root items holding a tool's hook context while its card is not rendered, by toolUseId; a page's pass to the live model on prependPage. */
  private looseHookContexts = new Map<string, HookContextNode[]>();
  /** Outermost model only: what the user sent from each widget, oldest first, by toolUseId. A page's pass to the live model on prependPage. */
  private widgetReplies = new Map<string, string[]>();
  /** Outermost model only: every widget, sub-agents' included, by toolUseId. */
  private widgetNodes = new Map<string, WidgetNode>();
  private pendingCompaction: CompactionNode | null = null;
  private compaction: CompactionNode | null = null;

  // Notification (top-level model only).
  private listeners = new Set<() => void>();
  private holds = 0;
  private dirty = false;
  private scheduled = false;

  constructor(opts: ModelOptions = {}) {
    this.isSub = !!opts.isSub;
    this.host = opts.host ?? null;
    this.root = opts.root ?? this;
    this.segmentId = opts.segmentId ?? null;
    this.currentSegmentGetter = opts.currentSegmentGetter ?? null;
    this.answeredQuestions = opts.answeredQuestions ?? new Map();
    this.questionNodes = opts.questionNodes ?? new Map();
    this.planNodes = opts.planNodes ?? new Map();
    this.cardInputs = opts.cardInputs ?? null;
    this.onAssistantText = opts.onAssistantText ?? null;
  }

  // ── Subscription ──────────────────────────────────────────────────────

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getRev = () => this.rev;

  /** Run fn with notifications held until it returns (one render for a replay). */
  batch<T>(fn: () => T): T {
    const r = this.root;
    r.holds++;
    try {
      return fn();
    } finally {
      if (--r.holds === 0 && r.dirty) r.flush();
    }
  }

  private changed() {
    const r = this.root;
    r.rev++;
    r.dirty = true;
    if (r.holds > 0 || r.scheduled) return;
    r.scheduled = true;
    queueMicrotask(() => {
      r.scheduled = false;
      if (r.holds === 0 && r.dirty) r.flush();
    });
  }

  private flush() {
    this.dirty = false;
    for (const fn of this.listeners) fn();
  }

  /**
   * Bump a node and every ancestor up to the model (and through a sub-model's host), then
   * notify the outermost model the walk reached: a sub-agent that arrived on an older page
   * keeps its page as its root, while the page's items now hang under the live model.
   * Returns that model.
   */
  touch(node: NodeT | null): ConversationModel {
    let n: ParentRef = node;
    let top: ConversationModel = this;
    while (n) {
      if (n instanceof ConversationModel) {
        n.rev++;
        top = n;
        n = n.host;
        continue;
      }
      n.rev++;
      n = n.parent;
    }
    top.changed();
    return top;
  }

  private make<T extends NodeT>(fields: Omit<T, 'id' | 'rev' | 'parent'>, parent: ParentRef): T {
    return { id: newId(), rev: 0, parent, ...fields } as T;
  }

  private pushRoot(item: RootItem, at = this.items.length) {
    item.parent = this;
    this.items.splice(at, 0, item);
    this.rev++;
    this.touch(null);
    if (this.host) this.touch(this.host);
  }

  // ── Public API ────────────────────────────────────────────────────────

  clear() {
    this.items = [];
    this.blocksByKey.clear();
    this.toolBlocks.clear();
    this.seenSeq.clear();
    this.messageWraps.clear();
    this.reconcileCounts.clear();
    this.subConvs.clear();
    this.backgroundTasks.clear();
    this.endedTasks.clear();
    this.questionNodes.clear();
    this.answeredQuestions.clear();
    this.planNodes.clear();
    this.activeWrap = null;
    this.activeThinkingKey = null;
    this.heldLiveRun = false;
    this.leadingAssistantWrap = null;
    this.sawSegmentCloser = false;
    this.orphanChildEvents.clear();
    this.orphanCallUsage.clear();
    this.looseHookContexts.clear();
    this.widgetReplies.clear();
    this.widgetNodes.clear();
    this.pendingCompaction = null;
    this.compaction = null;
    this.segmentId = null;
    this.currentSegmentId = null;
    this.pageCurrentSegmentId = null;
    this.clears++;
    this.rev++;
    this.changed();
  }

  setCurrentSegment(id: string | null) {
    this.currentSegmentId = id ?? null;
    this.rev++;
    this.changed();
  }

  currentSegment(): string | null {
    return this.currentSegmentGetter ? this.currentSegmentGetter() : this.currentSegmentId ?? this.pageCurrentSegmentId;
  }

  applyEvents(events: UiEvent[]) {
    this.batch(() => { for (const ev of events) this.apply(ev); });
  }

  apply(ev: UiEvent) {
    if (ev._seq != null) {
      if (this.seenSeq.has(ev._seq)) return;
      this.seenSeq.add(ev._seq);
    }
    if (ev.parentToolUseId) {
      if (this.routeChildEvent(ev, ev.parentToolUseId)) return;
      if (!this.isSub && !this.toolBlocks.has(ev.parentToolUseId)) {
        this.parkChildEvent(ev, ev.parentToolUseId);
        return;
      }
    }
    this.renderEvent(ev);
  }

  /** For a static batch (a lazy page): settle every block still streaming. */
  finalizeDanglingBlocks() {
    for (const b of this.blocksByKey.values()) {
      if (b.type !== 'tool') this.finalizeNode(b);
    }
    for (const t of this.toolBlocks.values()) {
      if (t.status === 'streaming' || t.status === 'running') {
        t.status = 'incomplete';
        this.touch(t);
      }
    }
    this.root.backgroundTasks.clear();
    this.closeAllActionGroups();
    for (const sub of this.subConvs.values()) sub.finalizeDanglingBlocks();
  }

  // Card state transitions driven by the UI.
  questionPick(node: QuestionNode, idx: number, label: string) {
    if (node.submitted) return;
    const q = node.questions[idx];
    const current = node.answers[idx];
    const draft = node.drafts[idx];
    let labels: string[];
    if (q.multiSelect) {
      labels = current.kind === 'multi' ? [...current.labels] : [];
      const at = labels.indexOf(label);
      if (at >= 0) labels.splice(at, 1);
      else labels.push(label);
    } else {
      labels = current.kind === 'option' && current.label === label ? [] : [label];
    }
    if (labels.length === 0) node.answers[idx] = draft.length > 0 ? { kind: 'custom', text: draft } : { kind: 'none' };
    else if (q.multiSelect) node.answers[idx] = draft.length > 0 ? { kind: 'multi', labels, note: draft } : { kind: 'multi', labels };
    else node.answers[idx] = draft.length > 0 ? { kind: 'option', label: labels[0], note: draft } : { kind: 'option', label: labels[0] };
    this.cardInputs?.saveQuestion(node);
    this.touch(node);
  }

  questionDraft(node: QuestionNode, idx: number, text: string) {
    if (node.submitted) return;
    node.drafts[idx] = text;
    const current = node.answers[idx];
    if (current.kind === 'option' || current.kind === 'multi') {
      const next = { ...current } as AnswerState & { note?: string };
      if (text.length > 0) next.note = text;
      else delete next.note;
      node.answers[idx] = next;
    } else {
      node.answers[idx] = text.length === 0 ? { kind: 'none' } : { kind: 'custom', text };
    }
    this.cardInputs?.saveQuestion(node);
    this.touchNow(node);
  }

  questionTab(node: QuestionNode, idx: number) {
    node.tab = idx;
    if (!node.answered) this.cardInputs?.saveQuestion(node);
    this.touch(node);
  }

  static questionAnswered(a: AnswerState): boolean {
    return a.kind === 'none' ? false : a.kind === 'custom' ? a.text.trim().length > 0 : true;
  }

  static questionReady(node: QuestionNode): boolean {
    return node.answers.length > 0 && node.answers.every(ConversationModel.questionAnswered);
  }

  // Cyclic, starting after the showing tab; never the showing tab itself.
  static nextUnansweredQuestion(node: QuestionNode): number | null {
    const n = node.answers.length;
    for (let k = 1; k < n; k++) {
      const i = (node.tab + k) % n;
      if (!ConversationModel.questionAnswered(node.answers[i])) return i;
    }
    return null;
  }

  questionSubmitted(node: QuestionNode) {
    node.submitted = true;
    node.failedReason = null;
    this.touch(node);
  }

  questionSendFailed(toolUseId: string | null, reason: string) {
    const node = this.questionNodes.get(toolUseId);
    if (!node || !node.submitted || node.answered) return;
    node.submitted = false;
    node.failedReason = reason;
    this.touch(node);
  }

  planFeedback(node: PlanNode, text: string) {
    node.feedback = text;
    this.cardInputs?.savePlan(node.ev.toolUseId, text);
    this.touchNow(node);
  }

  planSubmitted(node: PlanNode, decision: 'approve' | 'reject') {
    node.submitted = decision;
    node.failedReason = null;
    this.cardInputs?.dropPlan(node.ev.toolUseId);
    this.touch(node);
  }

  planSendFailed(toolUseId: string | null, reason: string) {
    const node = this.planNodes.get(toolUseId);
    if (!node || !node.submitted || node.autoApproved) return;
    node.submitted = false;
    node.failedReason = reason;
    this.cardInputs?.savePlan(toolUseId, node.feedback);
    this.touch(node);
  }

  setGroupOpen(node: GroupNode, open: boolean) {
    node.open = open;
    node.userToggled = true;
    this.touch(node);
  }

  /** Records the reader's toggle on its node and renders it at once, as a click on a local toggle would. */
  setReader<N extends ReaderNode>(node: N, patch: Partial<N['reader']>) {
    Object.assign(node.reader, patch);
    this.touchNow(node);
  }

  /**
   * Touches `node` and renders at once instead of on the next microtask: a field the reader
   * types into must render each keystroke within its own event, or the browser moves the caret
   * to the end. Called while a `batch()` holds notifications, it renders anyway and defeats the
   * batch's coalescing, so only setters the reader types or toggles through use it.
   */
  private touchNow(node: NodeT) {
    this.touch(node).root.flush();
  }

  setAssistantView(node: AssistantNode, view: 'rendered' | 'raw') {
    node.view = view;
    this.touch(node);
  }

  /** Text a whole assistant bubble copies: its text blocks, then the plan it closed. */
  static assistantCopyText(node: AssistantNode): string {
    const parts = node.children.filter((c): c is TextNode => c.type === 'text').map((t) => t.buffer).filter((t) => t.trim() !== '');
    if (node.planText) parts.push(node.planText);
    return parts.join('\n\n');
  }

  // ── Routing ───────────────────────────────────────────────────────────

  private routeChildEvent(ev: UiEvent, parentId: string): boolean {
    const parent = this.toolBlocks.get(parentId);
    if (!parent || parent.name !== 'Agent') {
      for (const sub of this.subConvs.values()) if (sub.routeChildEvent(ev, parentId)) return true;
      return false;
    }
    let sub = this.subConvs.get(parentId);
    if (!sub) {
      sub = new ConversationModel({ isSub: true, host: parent, root: this.root, onAssistantText: null });
      this.subConvs.set(parentId, sub);
      parent.sub = sub;
      this.touch(parent);
    }
    sub.apply(ev);
    return true;
  }

  private parkChildEvent(ev: UiEvent, parentId: string) {
    let parked = this.orphanChildEvents.get(parentId);
    if (!parked) {
      parked = [];
      this.orphanChildEvents.set(parentId, parked);
    }
    parked.push(ev);
    if (parked.length > 500) parked.shift();
  }

  /** Register a tool block a lazy page rendered and replay its parked children in arrival order. */
  adoptToolBlock(toolUseId: string | null, block: ToolNode) {
    if (!toolUseId || !block || this.toolBlocks.has(toolUseId)) return;
    this.toolBlocks.set(toolUseId, block);
    const parked = this.orphanChildEvents.get(toolUseId);
    this.orphanChildEvents.delete(toolUseId);
    if (!parked) return;
    this.batch(() => {
      for (const ev of parked) if (!this.routeChildEvent(ev, toolUseId)) this.renderEvent(ev);
    });
  }

  private renderEvent(ev: UiEvent) {
    if (ev.kind === 'user_question') return this.renderUserQuestion(ev);
    if (ev.kind === 'plan_request') return this.renderPlanRequest(ev);
    if (ev.kind === 'call_usage') return this.renderCallUsage(ev);
    if (COMPACTION_WINDOW_ENDERS.has(ev.kind)) this.compaction = null;
    switch (ev.kind) {
      case 'compaction': return this.renderCompaction(ev);
      case 'user_echo':
        this.lockAnsweredCard(ev);
        return this.renderUserEcho(ev);
      case 'text_delta': return this.appendStreaming(ev, 'text', ev.text ?? '');
      case 'text_end': return this.finalizeBlock(ev);
      case 'thinking_start': return this.renderThinkingStart(ev);
      case 'thinking_delta': return ev.narration ? this.appendNarration(ev) : this.appendStreaming(ev, 'thinking', ev.text ?? '');
      case 'thinking_end': return this.finalizeBlock(ev);
      case 'thinking_redacted': return this.renderThinkingRedacted(ev);
      case 'tool_use_start': return this.renderToolStart(ev);
      case 'tool_use_input_delta': return this.renderToolInputDelta(ev);
      case 'tool_use': return this.renderToolFinal(ev);
      case 'tool_result': return this.renderToolResult(ev);
      case 'task_completion':
        return this.pushRoot(this.make<TaskCompletionNode>({ type: 'task_completion', tasks: ev.tasks ?? [] }, this));
      case 'history_gap': return this.renderHistoryGap();
      case 'segment_seam': return this.renderSegmentSeam(ev);
      case 'overage_message_queued':
        return this.pushRoot(this.make<QueuedNode>({ type: 'queued', ev, delivered: false }, this));
      case 'system': return this.renderSystemEvent(ev);
      case 'hook_context': return this.renderHookContext(ev);
      case 'turn_end':
        this.failPendingCompaction(null);
        // A turn the CLI starts unprompted (a background task's notification) has no user_echo to end this one.
        this.closeAssistantSegment();
        return this.pushRoot(this.make<TurnEndNode>({ type: 'turn_end', ev }, this), turnEndSlot(this.items));
      // Replay's mark of an unprompted turn's start, where the jsonl kept no turn_end: no row.
      case 'turn_boundary': return this.closeAssistantSegment();
      case 'assistant_message':
        // Outer turns are driven by stream deltas; sub-agent turns arrive only as envelopes.
        if (this.isSub) this.reconcileAssistantMessage(ev);
        return;
      case 'raw':
        return this.pushRoot(this.make<SystemNode>({ type: 'system', ev: { kind: 'system', subtype: 'raw', data: { line: ev.line } }, inCard: false, reader: { open: false } }, this));
      // Drawn by nothing in the transcript (the header trackers read some of them).
      case 'message_start':
      case 'context_usage':
      case 'hook':
      case 'control_response':
        return;
      default:
        // Exhaustive: a kind added to UiEvent without a case above fails typecheck here.
        // At runtime an unknown kind (a newer server) still lands here and is dropped.
        ev satisfies never;
        return;
    }
  }

  private renderSystemEvent(ev: UiEventOf<'system'>) {
    if (ev.subtype === 'thinking_tokens') {
      const n = ev.data?.estimated_tokens ?? 0;
      const block = this.activeThinkingKey ? this.blocksByKey.get(this.activeThinkingKey) : null;
      if (block?.type === 'thinking' && !block.redacted) {
        block.tokens = n;
        this.touch(block);
      }
      return;
    }
    if (ev.subtype === 'history_replayed') {
      this.pushRoot(this.make<DividerNode>({ type: 'divider', kind: 'replayed', count: ev.data?.count ?? 0 }, this));
      this.closeAssistantSegment();
      return;
    }
    this.trackBackgroundTask(ev);
    // A background task dies with its process.
    if (ev.subtype === 'exit' || ev.subtype === 'crashed') this.root.backgroundTasks.clear();
    if (RUN_ENDING_SYSTEM_SUBTYPES.has(ev.subtype)) this.closeAllActionGroups();
    if (ev.subtype === 'exit' || ev.subtype === 'crashed') this.failPendingCompaction(null);
    if (this.renderCompactionStatus(ev)) return;
    if (ev.subtype === 'auto_resume') {
      for (const it of this.items) {
        if (it.type === 'queued' && !it.delivered) {
          it.delivered = true;
          this.touch(it);
        }
      }
    }
    if (!shouldRenderSystem(ev)) return;
    // An Agent's children (its final report included) precede its notification, live and on replay alike. A
    // failed agent's summary is the CLI's failure sentence, which no card holds, so the test is the text itself.
    const card = ev.subtype === 'task_notification' && ev.toolUseId ? this.toolBlocks.get(ev.toolUseId) : null;
    const summary = ev.data?.summary;
    const inCard = card?.name === 'Agent' && card.sub != null && typeof summary === 'string' && lastText(card.sub) === summary;
    this.pushRoot(this.make<SystemNode>({ type: 'system', ev, inCard, reader: { open: false } }, this));
  }

  /**
   * A backgrounded task's start and end: its end (any status) folds its sub-agent's open groups. Assumes a
   * run's task_started and its notification carry the same `task_id`, or both lack it.
   */
  private trackBackgroundTask(ev: UiEventOf<'system'>) {
    const { backgroundTasks: tasks, endedTasks: ended } = this.root;
    const runKey = (toolUseId: string) => (typeof ev.data?.task_id === 'string' ? ev.data.task_id : toolUseId);
    if (ev.subtype === 'task_started' && ev.data?.is_backgrounded === true && typeof ev.data.tool_use_id === 'string') {
      const key = runKey(ev.data.tool_use_id);
      if (!ended.has(key)) tasks.set(key, ev.data.tool_use_id);
    } else if (ev.subtype === 'task_notification' && ev.toolUseId) {
      const key = runKey(ev.toolUseId);
      tasks.delete(key);
      ended.add(key);
      this.root.findSub(ev.toolUseId)?.closeAllActionGroups();
    }
  }

  /** Whether a backgrounded run on this tool use is still going. */
  private hostsBackgroundRun(toolUseId: string): boolean {
    for (const host of this.root.backgroundTasks.values()) if (host === toolUseId) return true;
    return false;
  }

  private findSub(toolUseId: string): ConversationModel | null {
    const own = this.subConvs.get(toolUseId);
    if (own) return own;
    for (const sub of this.subConvs.values()) {
      const found = sub.findSub(toolUseId);
      if (found) return found;
    }
    return null;
  }

  /** The card for `toolUseId` in this model or any sub-agent model under it. */
  private findToolBlock(toolUseId: string): ToolNode | null {
    const own = this.toolBlocks.get(toolUseId);
    if (own) return own;
    for (const sub of this.subConvs.values()) {
      const found = sub.findToolBlock(toolUseId);
      if (found) return found;
    }
    return null;
  }

  // ── Hook context ──────────────────────────────────────────────────────

  /**
   * A UserPromptSubmit context goes under the latest prompt: live, the echo is emitted at send and the hook's
   * frame follows; on replay, the attachment line follows its prompt line. A tool context goes into its card,
   * wherever in the sub-agent tree that card is: the broker's events carry no parent tag. With no target
   * rendered, the context is a loose root row.
   */
  private renderHookContext(ev: UiEventOf<'hook_context'>) {
    const node = this.make<HookContextNode>({ type: 'hook_context', ev, reader: { open: false, view: 'rendered' } }, null);
    if (ev.toolUseId == null) {
      const prompt = this.items.findLast((i): i is UserNode => i.type === 'user');
      if (prompt) return this.attachHookContext(prompt, node);
      return this.pushRoot(node);
    }
    const block = this.root.findToolBlock(ev.toolUseId);
    if (block) return this.attachHookContext(block, node);
    const loose = this.root.looseHookContexts;
    const list = loose.get(ev.toolUseId) ?? [];
    list.push(node);
    loose.set(ev.toolUseId, list);
    this.root.pushRoot(node);
  }

  private attachHookContext(target: UserNode | ToolNode, node: HookContextNode) {
    node.parent = target;
    target.hookContexts.push(node);
    this.touch(node);
  }

  /** Move the loose contexts waiting for `toolUseId` into its card, now rendered. */
  private claimLooseHookContexts(toolUseId: string, block: ToolNode) {
    const nodes = this.looseHookContexts.get(toolUseId);
    if (!nodes) return;
    this.looseHookContexts.delete(toolUseId);
    this.items = this.items.filter((i) => !(nodes as RootItem[]).includes(i));
    for (const n of nodes) this.attachHookContext(block, n);
    this.rev++;
    this.touch(null);
  }

  // ── Widgets ───────────────────────────────────────────────────────────

  /**
   * The model this one now hangs under: a sub-agent that arrived on an older page keeps its page as `root`,
   * while its card sits in the live transcript (see `touch`).
   */
  private outermost(): ConversationModel {
    let top: ConversationModel = this;
    for (let n: ParentRef = this.host; n;) {
      if (n instanceof ConversationModel) {
        top = n;
        n = n.host;
      } else {
        n = n.parent;
      }
    }
    return top;
  }

  /**
   * Show the widget a finished call asked for, right after that call, and take its block off the card's result.
   * Runs when either half lands, as a result can precede its final tool_use on replay, and acts once both are in:
   * the block it looks for is gone afterwards.
   */
  private placeWidget(block: ToolNode) {
    const { result, toolUseId, input } = block;
    const tool = pluginToolOf(block.name);
    if (!result || !input || !toolUseId || !tool) return;
    const split = splitWidgetResult(block.name, result.content, result.isError);
    if (!split) return;
    result.content = split.content;
    this.touch(result);
    const top = this.outermost();
    if (top.widgetNodes.has(toolUseId)) return;
    const node = this.make<WidgetNode>({
      type: 'widget', toolUseId, pluginId: tool.pluginId, tool: tool.tool, widget: split.widget, arguments: input, result: split.text,
      replies: [...(top.widgetReplies.get(toolUseId) ?? [])], reader: { expanded: false },
    }, null);
    top.widgetNodes.set(toolUseId, node);
    this.insertAfterCall(block, node);
  }

  /**
   * Split the call's action group at the call: `[…call] · widget · [later actions]`. The place depends on the call
   * alone, never on when its result landed. Call-usage lines straight after the call stay with it, so no group holds only those.
   */
  private insertAfterCall(block: ToolNode, node: WidgetNode) {
    const g = block.parent as GroupNode;
    const wrap = g.parent as AssistantNode;
    let cut = g.children.indexOf(block) + 1;
    while (g.children[cut]?.type === 'call_usage') cut++;
    const later = g.children.slice(cut);
    const following: AssistantChild[] = [node];
    const wasOpenGroup = wrap.openGroup === g;
    if (later.length) {
      g.children = g.children.slice(0, cut);
      const right = this.make<GroupNode>({ type: 'group', children: later, open: g.open, userToggled: g.userToggled }, wrap);
      for (const c of later) c.parent = right;
      following.push(right);
    }
    if (wasOpenGroup) {
      this.closeGroup(wrap);
      if (later.length) wrap.openGroup = following[1] as GroupNode;
    }
    node.parent = wrap;
    wrap.children.splice(wrap.children.indexOf(g) + 1, 0, ...following);
    this.touch(g);
  }

  private addWidgetReplies(replies: readonly WidgetReply[]) {
    for (const { toolUseId, text } of replies) this.setWidgetReplies(toolUseId, [...(this.widgetReplies.get(toolUseId) ?? []), text]);
  }

  private setWidgetReplies(toolUseId: string, texts: string[]) {
    this.widgetReplies.set(toolUseId, texts);
    const node = this.widgetNodes.get(toolUseId);
    if (!node) return;
    node.replies = texts;
    this.touch(node);
  }

  // ── Assistant envelopes and action groups ─────────────────────────────

  private ensureMessageWrap(msgId: string | null | undefined): AssistantNode {
    const key = msgId || '__floating__';
    const existing = this.messageWraps.get(key);
    if (existing) return existing;
    if (this.activeWrap) {
      this.messageWraps.set(key, this.activeWrap);
      return this.activeWrap;
    }
    if (this.heldLiveRun) this.closeAllActionGroups();
    const w = this.make<AssistantNode>({ type: 'assistant', children: [], view: 'rendered', planText: null, openGroup: null }, this);
    this.pushRoot(w);
    this.messageWraps.set(key, w);
    this.activeWrap = w;
    if (!this.sawSegmentCloser && !this.leadingAssistantWrap) this.leadingAssistantWrap = w;
    return w;
  }

  private appendToWrap(wrap: AssistantNode, node: AssistantChild | GroupChild, grouped: boolean) {
    if (!grouped) {
      this.closeGroup(wrap);
      node.parent = wrap;
      wrap.children.push(node as AssistantChild);
      this.touch(wrap);
      return;
    }
    let g = wrap.openGroup;
    if (!g || !wrap.children.includes(g)) {
      g = this.make<GroupNode>({ type: 'group', children: [], open: true, userToggled: false }, wrap);
      wrap.children.push(g);
      wrap.openGroup = g;
    }
    node.parent = g;
    g.children.push(node as GroupChild);
    this.touch(g);
  }

  private closeGroup(wrap: AssistantNode | null | undefined) {
    const g = wrap?.openGroup;
    if (!wrap || !g) return;
    if (!g.userToggled && !g.children.some(readerExpanded)) g.open = false;
    wrap.openGroup = null;
    this.touch(g);
  }

  /** A run is live while a call in it has no result yet or the model is still thinking in it. */
  private groupIsLive(g: GroupNode): boolean {
    const active = this.activeThinkingKey ? this.blocksByKey.get(this.activeThinkingKey) : null;
    return g.children.some((c) => c === active || (c.type === 'tool' && (c.status === 'streaming' || c.status === 'running')));
  }

  /** `keepLive` (a mid-turn prompt) leaves runs that are still working open, and a running sub-agent's. */
  private closeAllActionGroups(keepLive = false) {
    if (!keepLive) this.heldLiveRun = false;
    for (const w of new Set(this.messageWraps.values())) {
      if (keepLive && w.openGroup && this.groupIsLive(w.openGroup)) { this.heldLiveRun = true; continue; }
      this.closeGroup(w);
    }
    for (const [id, sub] of this.subConvs) {
      if (this.hostsBackgroundRun(id)) continue;
      if (keepLive && sub.host && (sub.host.status === 'streaming' || sub.host.status === 'running')) { this.heldLiveRun = true; continue; }
      sub.closeAllActionGroups(keepLive);
    }
  }

  private closeAssistantSegment(keepLive = false) {
    this.closeAllActionGroups(keepLive);
    this.activeWrap = null;
    this.sawSegmentCloser = true;
  }

  private appendStreaming(ev: BlockRef, type: 'text' | 'thinking', delta: string) {
    const key = `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:${type}`;
    let block = this.blocksByKey.get(key) as TextNode | ThinkingNode | undefined;
    if (!block) {
      block = type === 'text'
        ? this.make<TextNode>({ type: 'text', buffer: '', finalized: false }, null)
        : this.make<ThinkingNode>({ type: 'thinking', buffer: '', finalized: false, redacted: false, tokens: 0, reader: { open: false } }, null);
      this.blocksByKey.set(key, block);
      const wrap = this.ensureMessageWrap(ev.msgId);
      this.appendToWrap(wrap, block, type !== 'text');
    }
    block.buffer += delta;
    this.touch(block);
  }

  /**
   * A flagged delta of a narration block. Its thinking_start already put an empty thinking node in the open group:
   * that node leaves the group (and an emptied group goes) and the note joins the flow like prose, closing the group.
   */
  private appendNarration(ev: UiEventOf<'thinking_delta'>) {
    const key = `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:thinking`;
    let block = this.blocksByKey.get(key);
    if (block?.type !== 'narration') {
      if (block?.type === 'thinking') this.removeFromGroup(block);
      block = this.make<NarrationNode>({ type: 'narration', buffer: '', finalized: false }, null);
      this.blocksByKey.set(key, block);
      this.appendToWrap(this.ensureMessageWrap(ev.msgId), block, false);
      if (this.activeThinkingKey === key) this.activeThinkingKey = null;
    }
    block.buffer += ev.text;
    this.touch(block);
  }

  /** Take a grouped node out of its group, and the group out of its bubble once it is empty. */
  private removeFromGroup(node: GroupChild) {
    const g = node.parent as GroupNode;
    g.children = g.children.filter((c) => c !== node);
    if (g.children.length) {
      this.touch(g);
      return;
    }
    const wrap = g.parent as AssistantNode;
    wrap.children = wrap.children.filter((c) => c !== g);
    if (wrap.openGroup === g) wrap.openGroup = null;
    this.touch(wrap);
  }

  private finalizeNode(block: TextNode | NarrationNode | ThinkingNode) {
    if (block.finalized) return false;
    if ((block.type === 'text' || block.type === 'narration') && !block.buffer.trim()) return false;
    if (block.type === 'thinking' && block.redacted) return false;
    block.finalized = true;
    this.touch(block);
    return true;
  }

  private finalizeBlock(ev: BlockRef) {
    const t = ev.kind === 'text_end' ? 'text' : 'thinking';
    const key = `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:${t}`;
    const block = this.blocksByKey.get(key) as TextNode | NarrationNode | ThinkingNode | undefined;
    if (block) this.finalizeNode(block);
    if (t === 'thinking') this.activeThinkingKey = null;
    if (t === 'text' && !this.isSub && block?.type === 'text' && block.buffer) this.onAssistantText?.(block);
  }

  private renderThinkingStart(ev: BlockRef) {
    const key = `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:thinking`;
    if (this.blocksByKey.has(key)) return;
    const block = this.make<ThinkingNode>({ type: 'thinking', buffer: '', finalized: false, redacted: false, tokens: 0, reader: { open: false } }, null);
    this.blocksByKey.set(key, block);
    this.appendToWrap(this.ensureMessageWrap(ev.msgId), block, true);
    this.activeThinkingKey = key;
  }

  private renderThinkingRedacted(ev: BlockRef & { estimatedTokens?: number }) {
    const key = `${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:thinking`;
    let block = this.blocksByKey.get(key) as ThinkingNode | undefined;
    if (!block) {
      block = this.make<ThinkingNode>({ type: 'thinking', buffer: '', finalized: false, redacted: false, tokens: 0, reader: { open: false } }, null);
      this.blocksByKey.set(key, block);
      this.appendToWrap(this.ensureMessageWrap(ev.msgId), block, true);
    }
    if (ev.estimatedTokens != null) block.tokens = ev.estimatedTokens;
    block.redacted = true;
    this.touch(block);
  }

  private renderToolStart(ev: UiEventOf<'tool_use_start' | 'tool_use'>) {
    if (ev.toolUseId) {
      if (this.toolBlocks.has(ev.toolUseId)) return;
    } else if (this.blocksByKey.has(`${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:tool`)) {
      return;
    }
    // A session's result is read as part of its answer: out of the groups, open.
    const result = ev.name === SUBMIT_OUTPUT_WIRE_NAME;
    const block = this.make<ToolNode>({
      type: 'tool', name: ev.name ?? 'tool', toolUseId: ev.toolUseId ?? null, partialJson: '', input: null,
      status: 'streaming', startedAt: null, elapsedMs: null, agentUsage: null, result: null, sub: null,
      hookContexts: [],
      reader: { open: result, subOpen: true, argsOpen: result, argsFolds: {} },
    }, null);
    this.blocksByKey.set(`${ev.msgId ?? '?'}:${ev.blockIdx ?? 0}:tool`, block);
    if (ev.toolUseId) this.toolBlocks.set(ev.toolUseId, block);
    this.appendToWrap(this.ensureMessageWrap(ev.msgId), block, !result);
    // The broker's HTTP hook can beat the CLI's stdout line that starts the card.
    if (ev.toolUseId) this.root.claimLooseHookContexts(ev.toolUseId, block);
  }

  private renderToolInputDelta(ev: UiEventOf<'tool_use_input_delta'>) {
    const block = this.toolBlocks.get(ev.toolUseId);
    if (!block) return;
    block.partialJson += ev.partialJson ?? '';
    try {
      const parsed = JSON.parse(block.partialJson);
      if (parsed && typeof parsed === 'object') block.input = parsed;
    } catch { /* not complete yet */ }
    this.touch(block);
  }

  private renderToolFinal(ev: UiEventOf<'tool_use'>) {
    let block = this.toolBlocks.get(ev.toolUseId);
    if (!block) {
      this.renderToolStart(ev);
      block = this.toolBlocks.get(ev.toolUseId);
    }
    if (!block) return;
    if (ev.name) block.name = ev.name;
    block.input = ev.input ?? {};
    // A result can land before the final tool_use on replay; keep its terminal state.
    if (!block.result) {
      block.status = 'running';
      block.startedAt = ev.startedAt ?? Date.now();
    }
    this.touch(block);
    this.placeWidget(block);
  }

  private renderToolResult(ev: UiEventOf<'tool_result'>) {
    const block = this.toolBlocks.get(ev.toolUseId);
    const agentUsage = Number.isFinite(ev.agentTokens)
      ? { tokens: ev.agentTokens as number, toolUses: Number.isFinite(ev.agentToolUses) ? ev.agentToolUses as number : null }
      : null;
    const result = this.make<ResultNode>({
      type: 'result', toolUseId: ev.toolUseId ?? null, content: ev.content, isError: !!ev.isError, yielded: !!ev.yielded, agentUsage,
      reader: { open: !!block || looseResultOpens(ev), full: false, folds: {} },
    }, null);
    if (block) {
      result.parent = block;
      block.result = result;
      if (block.startedAt) {
        const end = ev.finishedAt ?? Date.now();
        const s = Math.floor((end - block.startedAt) / 1000);
        block.elapsedMs = s > 0 ? s * 1000 : null;
      }
      block.status = result.yielded ? 'handed to user' : result.isError ? 'errored' : 'done';
      block.agentUsage = agentUsage;
      this.touch(block);
      this.placeWidget(block);
    } else {
      this.appendToWrap(this.ensureMessageWrap(null), result, true);
    }
  }

  private reconcileAssistantMessage(ev: UiEventOf<'assistant_message'>) {
    const msgId = ev.msgId;
    const blocks: any[] = Array.isArray(ev.message?.content) ? ev.message.content : [];
    const base = this.reconcileCounts.get(msgId) ?? 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || typeof b !== 'object') continue;
      const idx = base + i;
      if (b.type === 'tool_use') {
        if (b.id && this.toolBlocks.has(b.id)) continue;
        this.renderToolStart({ kind: 'tool_use_start', msgId, blockIdx: idx, toolUseId: b.id, name: b.name });
        this.renderToolFinal({ kind: 'tool_use', msgId, blockIdx: idx, toolUseId: b.id, name: b.name, input: b.input ?? {} });
      } else if (b.type === 'text') {
        if (this.blocksByKey.has(`${msgId ?? '?'}:${idx}:text`)) continue;
        this.appendStreaming({ kind: 'text_delta', msgId, blockIdx: idx }, 'text', b.text ?? '');
        this.finalizeBlock({ kind: 'text_end', msgId, blockIdx: idx });
      } else if (b.type === 'thinking') {
        if (this.blocksByKey.has(`${msgId ?? '?'}:${idx}:thinking`)) continue;
        const txt = b.thinking ?? b.text ?? '';
        this.renderThinkingStart({ kind: 'thinking_start', msgId, blockIdx: idx });
        if (txt) this.appendStreaming({ kind: 'thinking_delta', msgId, blockIdx: idx }, 'thinking', txt);
        else this.renderThinkingRedacted({ kind: 'thinking_redacted', msgId, blockIdx: idx });
        this.finalizeBlock({ kind: 'thinking_end', msgId, blockIdx: idx });
      }
    }
    this.reconcileCounts.set(msgId, base + blocks.length);
  }

  private renderCallUsage(ev: UiEventOf<'call_usage'>) {
    const wrap = this.messageWraps.get(ev.msgId);
    if (!wrap) {
      // A message's blocks precede its call_usage, so with no wrap yet the message is on an older page: only renderPage consumes this.
      if (ev.msgId) this.orphanCallUsage.set(ev.msgId, ev);
      return;
    }
    const node = this.make<CallUsageNode>({ type: 'call_usage', ev }, null);
    // Straight after a widget the line joins the widget's call, where it would be had it come before the call's result.
    const beforeWidget = wrap.children.at(-1)?.type === 'widget' ? wrap.children.at(-2) : null;
    const g = beforeWidget?.type === 'group' ? beforeWidget : wrap.openGroup;
    if (g && wrap.children.includes(g)) {
      node.parent = g;
      g.children.push(node);
      this.touch(g);
    } else {
      node.parent = wrap;
      wrap.children.push(node);
      this.touch(wrap);
    }
  }

  // ── Cards ─────────────────────────────────────────────────────────────

  private renderPlanRequest(ev: UiEventOf<'plan_request'>) {
    if (this.planNodes.has(ev.toolUseId)) return;
    const node = this.make<PlanNode>({ type: 'plan', ev, autoApproved: !!ev.autoApproved, submitted: false, failedReason: null, feedback: this.cardInputs?.plan(ev.toolUseId) ?? '' }, this);
    this.planNodes.set(ev.toolUseId, node);
    this.pushRoot(node);
    const w = this.activeWrap;
    if (w && typeof ev.plan === 'string' && ev.plan.trim()) {
      w.planText = ev.plan;
      this.touch(w);
    }
    this.closeAssistantSegment();
  }

  private renderUserQuestion(ev: UiEventOf<'user_question'>) {
    if (this.questionNodes.has(ev.toolUseId)) return;
    const questions = normalizeQuestions(ev.questions);
    const node = this.make<QuestionNode>({
      type: 'question', toolUseId: ev.toolUseId, questions,
      answers: questions.map(() => ({ kind: 'none' as const })),
      drafts: questions.map(() => ''),
      tab: 0,
      submitted: false, answered: false, failedReason: null,
    }, this);
    const saved = this.cardInputs?.question(ev.toolUseId);
    if (saved) Object.assign(node, saved);
    this.questionNodes.set(ev.toolUseId, node);
    const answered = this.answeredQuestions.get(ev.toolUseId);
    if (answered !== undefined) this.lockQuestion(node, answersToLock(questions, answered));
    this.pushRoot(node);
    this.closeAssistantSegment();
  }

  private lockQuestion(node: QuestionNode, answers: AnswerState[] | null) {
    if (!node.submitted && Array.isArray(answers)) {
      node.answers = answers;
      node.drafts = node.questions.map((_, i) => {
        const a = answers[i];
        if (a?.kind === 'custom') return a.text;
        return a?.kind === 'option' || a?.kind === 'multi' ? (a.note ?? '') : '';
      });
    }
    node.submitted = true;
    node.answered = true;
    node.failedReason = null;
    this.cardInputs?.dropQuestion(node.toolUseId);
    this.touch(node);
  }

  private lockAnsweredCard(ev: UiEventOf<'user_echo'>) {
    const toolUseId = ev.questionAnswer?.toolUseId;
    if (!toolUseId) return;
    this.answeredQuestions.set(toolUseId, ev.text ?? '');
    const q = this.questionNodes.get(toolUseId);
    if (q) this.lockQuestion(q, answersToLock(q.questions, ev.text ?? ''));
  }

  // ── User echoes ───────────────────────────────────────────────────────

  private renderUserEcho(ev: UiEventOf<'user_echo'>) {
    const compaction = this.compaction;
    let compactionBelow: CompactionNode | null = null;
    const evText: string = ev.text ?? '';
    if (ev.compactSummary) {
      if (!compaction) {
        this.compaction = this.appendCompaction();
        this.fillCompaction(this.compaction, {});
      }
      this.compaction!.summary = evText;
      this.touch(this.compaction);
      return;
    }
    if (compaction && isLocalCommandStdoutText(evText)) {
      this.compaction = null;
      return;
    }
    if (compaction && isCompactCommandText(evText)) {
      if (this.items[this.items.length - 1] === compaction) compactionBelow = compaction;
    } else {
      this.compaction = null;
    }

    const widgetReplies = ev.widgetReplies ?? [];
    if (!this.isSub) this.addWidgetReplies(widgetReplies);
    let text = evText;
    const plugin = pluginAuthor(ev.author);
    // A chip leads a message the composer sent and nothing else: no injected or forwarded turn carries one.
    const chipParsed = ev.skillLoad || plugin !== null ? null : parseLeadingChip(text);
    const contextChip = chipParsed ? { title: chipParsed.title, data: chipParsed.data } : null;
    if (chipParsed) text = chipParsed.rest;
    const skill = ev.skillLoad ? { name: ev.skillLoad.skill ?? 'skill', text } : null;
    // What follows a chip is the composer's typed text, a widget's reply is the user's, a plugin's message says who wrote it: none is an injected turn, whatever marker it holds.
    const theirs = !!chipParsed || widgetReplies.length > 0 || plugin !== null;
    const wake = skill || theirs ? null : parseWakeCallback(text);
    const idleNudge = skill || wake || theirs ? null : parseIdleRenewNudge(text);
    const injectedFold = !!(skill || wake || idleNudge);
    const renew = injectedFold || theirs ? null : parseRenewSeed(text) ? { text } : null;
    const fwd = injectedFold || renew || chipParsed || plugin !== null ? null : parseForwardFrame(text);
    const forward = fwd ? { payload: fwd.payload, count: splitForwardedMessages(fwd.payload).length } : null;
    if (fwd) text = fwd.instruction;
    const qa = injectedFold || renew || forward || plugin !== null ? null : ev.questionAnswer ?? null;
    const transcribed = !injectedFold && !renew && !forward && plugin === null && text.startsWith(TRANSCRIBED_PREFIX);
    if (transcribed) text = text.slice(TRANSCRIBED_PREFIX.length);

    const answerQuestions = qa ? normalizeQuestions(qa.questions) : [];
    const answer = qa ? { questions: answerQuestions, answers: parseCanonicalUserQuestionAnswers(answerQuestions, text) } : null;
    const hasUserText = !!answer || (!injectedFold && !renew && text.length > 0);
    const variant: UserVariant = wake ? (wake.kind === 'message' ? 'wake-message' : 'wake') : idleNudge ? 'idle-nudge' : renew ? 'renew' : forward ? 'forward' : answer ? 'answer' : plugin !== null ? 'plugin' : 'plain';

    const node = this.make<UserNode>({
      type: 'user', variant, rawText: evText,
      displayText: !injectedFold && !renew ? text : '',
      transcribed, plugin, fromWidget: variant === 'plain' && widgetReplies.length > 0, contextChip, skill, wake, idleNudge, renew, forward, answer,
      attachments: Array.isArray(ev.attachments) ? ev.attachments : [],
      hookContexts: [],
      userIndex: Number.isInteger(ev.userIndex) ? ev.userIndex as number : null,
      segmentId: this.segmentId,
      origin: this.isSub ? 'synthetic' : hasUserText ? promptOrigin(ev) : 'synthetic',
      reader: { view: 'rendered', foldOpen: false, foldView: 'rendered' },
    }, this);
    if (isRenewalClearEcho(this.items.at(-1), node)) this.items.pop();
    this.pushRoot(node);
    if (compactionBelow) {
      this.items.splice(this.items.indexOf(compactionBelow), 1);
      this.items.push(compactionBelow);
    }
    this.closeAssistantSegment(true);
  }

  // ── Compaction ────────────────────────────────────────────────────────

  private appendCompaction(): CompactionNode {
    this.closeAssistantSegment();
    const node = this.make<CompactionNode>({
      type: 'compaction', state: 'running', trigger: null, preTokens: null, postTokens: null, error: null, summary: null,
      reader: { open: false, view: 'rendered' },
    }, this);
    this.pushRoot(node);
    return node;
  }

  private fillCompaction(node: CompactionNode, ev: { trigger?: string | null; preTokens?: number | null; postTokens?: number | null }) {
    node.state = 'done';
    node.trigger = ev.trigger ?? null;
    node.preTokens = ev.preTokens ?? null;
    node.postTokens = ev.postTokens ?? null;
    this.touch(node);
  }

  private renderCompaction(ev: UiEventOf<'compaction'>) {
    const node = this.pendingCompaction ?? this.appendCompaction();
    this.pendingCompaction = null;
    this.fillCompaction(node, ev);
    this.compaction = node;
  }

  private renderCompactionStatus(ev: UiEventOf<'system'>): boolean {
    const d: SystemData = ev.data ?? {};
    if (ev.subtype === 'status') {
      if (d.status === 'compacting') {
        if (!this.pendingCompaction) this.compaction = this.pendingCompaction = this.appendCompaction();
        return true;
      }
      if (d.status == null && d.compact_result === 'failed') {
        this.failPendingCompaction(d.compact_error);
        return true;
      }
      return false;
    }
    return !!this.pendingCompaction && (ev.subtype === 'init' || ev.subtype === 'model_changed');
  }

  private failPendingCompaction(error: string | null | undefined) {
    const node = this.pendingCompaction;
    if (!node) return;
    node.state = 'failed';
    node.error = error ?? null;
    this.touch(node);
    this.pendingCompaction = null;
    if (this.compaction === node) this.compaction = null;
  }

  // ── Dividers ──────────────────────────────────────────────────────────

  private renderHistoryGap() {
    const last = this.items[this.items.length - 1];
    if (!(last?.type === 'divider' && last.kind === 'gap')) {
      this.pushRoot(this.make<DividerNode>({ type: 'divider', kind: 'gap' }, this));
    }
    this.closeAssistantSegment();
  }

  private renderSegmentSeam(ev: UiEventOf<'segment_seam'>) {
    this.pushRoot(this.make<DividerNode>({ type: 'divider', kind: 'seam', segmentId: ev.segmentId ?? null }, this));
    this.closeAssistantSegment();
    this.segmentId = ev.segmentId ?? null;
  }

  // ── Lazy history ──────────────────────────────────────────────────────

  /** Render a page of older events into a detached model sharing this one's card registries. */
  renderPage(events: UiEvent[], pageSegment: string | null, fallbackCurrent: string | null): ConversationModel {
    if (fallbackCurrent != null) this.pageCurrentSegmentId = fallbackCurrent;
    const page = new ConversationModel({
      segmentId: pageSegment,
      currentSegmentGetter: () => this.currentSegmentId ?? fallbackCurrent,
      answeredQuestions: this.answeredQuestions,
      questionNodes: this.questionNodes,
      planNodes: this.planNodes,
      cardInputs: this.cardInputs,
    });
    page.applyEvents(events);
    // Before finalizing and the splice's merge, so it lands where the page's own copy would.
    for (const [msgId, ev] of this.orphanCallUsage) {
      if (!page.messageWraps.has(msgId)) continue;
      this.orphanCallUsage.delete(msgId);
      page.apply(ev);
    }
    page.finalizeDanglingBlocks();
    return page;
  }

  /**
   * Splice a page above everything rendered. `oldestLeadingWrap` is the
   * current top chunk's leading assistant envelope; a page ending mid-turn
   * merges its trailing envelope into it. Returns the new top chunk's leading
   * envelope.
   */
  prependPage(page: ConversationModel, oldestLeadingWrap: AssistantNode | null): AssistantNode | null {
    let merged = false;
    const incoming = page.items;
    // Rehome the page's root items.
    for (const it of incoming) it.parent = this;
    // A renewal seam already shown (the live tail started on it) is replaced by the page's copy.
    for (const seam of incoming) {
      if (seam.type !== 'divider' || seam.kind !== 'seam') continue;
      this.items = this.items.filter((o) => !(o.type === 'divider' && o.kind === 'seam' && o.segmentId === seam.segmentId));
    }
    // One evicted-content seam marked from both sides is one divider.
    const pageTail = incoming[incoming.length - 1];
    const liveHead = this.items[0];
    let pageItems = incoming;
    if (pageTail?.type === 'divider' && pageTail.kind === 'gap' && liveHead?.type === 'divider' && liveHead.kind === 'gap') {
      pageItems = incoming.slice(0, -1);
    }
    // The renewal's /clear echo ending this page, with the reseed heading what is below, is dropped.
    if (isRenewalClearEcho(pageItems.at(-1), this.items[0])) pageItems = pageItems.slice(0, -1);
    const trailing = page.activeWrap;
    if (trailing && oldestLeadingWrap && trailing !== oldestLeadingWrap) {
      const seamAdjacent = pageItems[pageItems.length - 1] === trailing && this.items[0] === oldestLeadingWrap;
      const upperLast = trailing.children[trailing.children.length - 1];
      const lowerFirst = oldestLeadingWrap.children[0];
      for (const c of trailing.children) c.parent = oldestLeadingWrap;
      if (seamAdjacent && upperLast?.type === 'group' && lowerFirst?.type === 'group') {
        // One run cut by the page boundary: the older half goes to the front of the live group.
        for (const c of upperLast.children) c.parent = lowerFirst;
        lowerFirst.children = [...upperLast.children, ...lowerFirst.children];
        oldestLeadingWrap.children = [...trailing.children.slice(0, -1), ...oldestLeadingWrap.children];
      } else {
        oldestLeadingWrap.children = [...trailing.children, ...oldestLeadingWrap.children];
      }
      if (!oldestLeadingWrap.planText && trailing.planText) oldestLeadingWrap.planText = trailing.planText;
      pageItems = pageItems.filter((i) => i !== trailing);
      merged = true;
      this.touch(oldestLeadingWrap);
    }
    // A turn-end row heading the chunk below goes above the turn-tail notices the page ends with.
    const head = this.items[0];
    if (head?.type === 'turn_end') {
      const at = turnEndSlot(pageItems);
      if (at < pageItems.length) {
        pageItems = [...pageItems.slice(0, at), head, ...pageItems.slice(at)];
        this.items = this.items.slice(1);
      }
    }
    this.items = [...pageItems, ...this.items];
    for (const [pid, block] of page.toolBlocks) {
      if (this.orphanChildEvents.has(pid)) this.adoptToolBlock(pid, block);
    }
    // A context loose below the seam belongs to a card the page brings; the page's own loose ones wait for an older page.
    for (const id of [...this.looseHookContexts.keys()]) {
      const block = page.findToolBlock(id);
      if (block) this.claimLooseHookContexts(id, block);
    }
    for (const [id, nodes] of page.looseHookContexts) this.looseHookContexts.set(id, [...(this.looseHookContexts.get(id) ?? []), ...nodes]);
    // The page is older, so what it holds of a widget's replies goes in front.
    for (const [id, node] of page.widgetNodes) this.widgetNodes.set(id, node);
    for (const id of new Set([...page.widgetReplies.keys(), ...page.widgetNodes.keys()])) {
      const texts = [...(page.widgetReplies.get(id) ?? []), ...(this.widgetReplies.get(id) ?? [])];
      if (texts.length) this.setWidgetReplies(id, texts);
    }
    // A call_usage at the page's head waits for the older page holding its message.
    for (const [msgId, ev] of page.orphanCallUsage) this.orphanCallUsage.set(msgId, ev);
    this.rev++;
    this.changed();
    return merged && page.leadingAssistantWrap === trailing ? oldestLeadingWrap : page.leadingAssistantWrap ?? null;
  }
}
