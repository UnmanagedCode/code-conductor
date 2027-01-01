// Idle-wake graph, a collaborator composed into InstanceManager. Waking is a
// property of OWNERSHIP, not of a registration verb:
//
//   an owned session enters a turn, therefore its owner is woken when that
//   turn ends — unless the session ends it still waiting on work of its own.
//
// That exception is the HOLD (_holds): a session that ends a turn while it is
// itself still waiting on a live worker (_waitsOnWork) keeps its owners' wakes
// armed, so an owner is woken when its child needs it rather than at every
// dispatch the child makes to its own workers. A question or plan for the user
// (_asked) and a force-aborted turn pass through. A wait that ends without a turn
// (the worker removed, a wake to the child refused, a disarm) releases the hold at
// that point (_releaseHeld).
//
// A conductor OWNS a target it spawned or adopted (`target.callerInstanceId`), and
// any other session below it in the spawn tree (`InstanceManager.isBelow`) once it
// has prompted it (noteDispatch, called by every turn-starting MCP handler). A
// session outside its tree never wakes it. On every transition into `turn` — a
// prompt() write, or the CLI's opener of a turn it started on its own
// (Instance._resultSinceTurnStart) — the manager calls onTurnStart(), which ARMS
// one entry per live owner; the entry is consumed when the turn ends and a
// wake-stub user prompt is injected into the owner.
//
// A turn end whose wake cannot reach the spawner because the spawner is stopped is
// marked instead (_unreported), to be reported after the spawner is back.
//
// Keyed internally by the stable `instanceId` (NOT a sessionId): the
// event stream carries the instanceId, and an in-place `/clear` rotates a
// session's backingSessionId while keeping its instanceId, so instanceId keying
// needs no migration across a rotation. Nothing here is persisted.
//
// An ARMED entry is consumed by whichever of FIVE trigger paths lands first:
//   1. turn_end (see _onTurnEnd and its defer gate),
//   2. the idle task-drain settle (_onTaskEvent/_fireSettle — a background
//      task finishing while the worker is already idle, with NO re-invocation
//      turn ever coming),
//   3. rotation completion (_onRotationComplete — a rotation that comes up IDLE
//      with no turn at all),
//   4. the target's CLI exiting on its own (onTargetExit — no turn_end can ever
//      follow, so the exit is the wake, reported as EXITED),
//   5. the release of a hold whose wait ended without a turn (_releaseHeld).
// Paths 1–3 and 5 each decide the hold first; the exit path never holds.
// Alongside those runs a repeating HEARTBEAT (_arm's setInterval) that reports
// "did NOT finish" and, unless the target is gone for good (see _arm), consumes
// nothing: a hung worker keeps pinging its owner, and the real turn_end wake is
// still there when the turn finally ends.
//
// Everything sent to a conductor goes through deliver(): the wakes of the five
// paths, the heartbeat's "did NOT finish", a session's own message
// (notifyOwners, behind notify_conductor), and the end of a background run_code
// program. A message shares the hold, steer and drop rules and nothing else — it
// consumes no armed entry, note or human prompt, so whatever wake the sender
// owed, it still owes.
//
// A background program is no session: its run id stands as the target, it is
// never armed and has no heartbeat (its time limit bounds it), and its registry
// (BackgroundRuns.owes, src/codeMode/backgroundRuns.ts) is what says its caller
// is waiting. Its wake carries the only copy of the result, so it is held in cases
// where a worker's is not (_runWakeWaits).
//
// Cross-instance lookups and event emission go through the owning
// InstanceManager passed in at construction.

import { buildRecentMessages } from './mcp/handlers.ts';
import { flattenPayload } from './toolContent.ts';
import { humanizeDuration } from './duration.ts';
import { backgroundJobsNote } from './backgroundJobs.ts';
import { buildRunWake, buildWakeMessage, buildWakeStub, markPlainStub, type RunOutcomeKind } from '../shared/wakeCallback.ts';
import { askFactsOfEvent } from './awaitingUser.ts';
import { outsidePromptsNote, type OutsidePrompt } from './promptAuthor.ts';
import { pluginAuthor } from '../shared/promptOrigin.ts';
import type { InstanceLike, InstanceManagerLike } from './instanceTypes.ts';
import type { UiEvent, UiEventOf } from '../shared/uiEvent.ts';
import type { RunWake } from './codeMode/backgroundRuns.ts';

// The default heartbeat interval of every armed wake, and the ceiling that
// `set_idle_timeout` / `idleTimeoutSeconds` accept (see
// DEFAULT_SUBSCRIBE_TIMEOUT_SECONDS), so those inputs can only shorten it. One
// number for both, on purpose: it is the longest a mid-turn session may go
// without telling its owner it is still running. The heartbeat is what reports a
// stuck subagent or grandchild while the real wake is deferred (_onTurnEnd) or
// held (_holds).
export const DEFAULT_SUBSCRIBE_TIMEOUT_MS = Number(process.env.ORCH_SUBSCRIBE_TIMEOUT_MS) || 1_800_000;

// The same ceiling in the unit the MCP params take. FLOOR, not round: it is what
// makes "can only shorten" survive the unit change — every accepted integer
// v ∈ [1, this] satisfies v*1000 ≤ DEFAULT_SUBSCRIBE_TIMEOUT_MS.
// Degenerate corner, deliberate: a sub-second ORCH_SUBSCRIBE_TIMEOUT_MS makes
// this 0 while the schemas' `minimum` is 1, so every value is refused. At a
// sub-second heartbeat there is nothing a second-precision knob can shorten,
// and a Math.max(1, …) floor would let a 1s value LENGTHEN a 400ms window.
export const DEFAULT_SUBSCRIBE_TIMEOUT_SECONDS = Math.floor(DEFAULT_SUBSCRIBE_TIMEOUT_MS / 1000);

// The JSON schema of notify_conductor's message argument.
export const NOTIFY_MESSAGE_SCHEMA = { type: 'string', pattern: '\\S' } as const;

// How long a parked wake hold (`_parked`) may outlive its caller's turn_end before
// the backstop releases it. The hold normally clears when the queued turn starts,
// at the CLI's opener of that turn (see Instance._resultSinceTurnStart), so it
// spans the old turn's `result` → one CLI dequeue, and neither the hooks nor the
// API time-to-first-byte. The value must clear that span with margin
// (measurement: docs/architecture.md → "Wake delivery gap"), so that the
// backstop fires only for a queue the CLI never started (a model of the CLI that
// is wrong for some case, such as a write prompt() marked queued that the CLI
// took into the turn it was already opening), where a stuck "awaiting a wake"
// would otherwise last forever and hide a real finish.
export const PARKED_BACKSTOP_MS = 30_000;
// Settle window for the idle task-drain wake path (_onTaskEvent). A
// re-invocation turn announces itself with CLI-local `system/init` +
// `system/status` writes within milliseconds of the task notification (only its
// message_start waits on the API), so a stream frozen for the whole window means
// no turn is coming. 5s is far above that gap even under heavy device throttle.
export const IDLE_DRAIN_SETTLE_MS = Number(process.env.ORCH_IDLE_DRAIN_SETTLE_MS) || 5_000;

// An ARMED wake for a single caller→target pair: the repeating heartbeat and the
// window it repeats on (kept so setIdleTimeout can re-arm a running one).
interface SubscriptionEntry {
  timerId: NodeJS.Timeout;
  timeoutMs: number;
}

// What a caller's prompt or set_idle_timeout recorded about a target in its tree
// (the spawner's ownership is read off `Instance.callerInstanceId` instead — see
// ownersOf). `timeoutMs` is that owner's preferred heartbeat window for this
// target, null until it names one.
interface OwnerEntry {
  timeoutMs: number | null;
}

// A pending idle task-drain settle, keyed by target instanceId. `proc` pins the
// arm to one subprocess run and `armSeq` is the ring's nextSeq at arm time;
// _fireSettle checks both.
interface PendingSettle {
  timerId: NodeJS.Timeout;
  proc: unknown;
  armSeq: number;
}

// Prefixed into a wake that was held while its recipient was mid-turn and whose
// worker has started ANOTHER turn since. Marked, never dropped: dropping loses a
// wake the conductor may be blocked on, while the note removes the "it's done"
// reading the plain stub would otherwise carry.
const STALE_WAKE_NOTE = 'NOTE: this report was held while you were mid-turn, and the worker has '
  + 'since started another turn — it is no longer idle.';

// Options threaded through deliver(). `note` is a pre-taken decline note (a
// deferred wake takes it at defer time); `stale` marks a deferred wake whose
// target went busy again before the wake could be delivered.
interface DeliverOpts {
  timedOut?: boolean;
  timeoutMs?: number;
  note?: string | null;
  stale?: boolean;
  // The target's sessionId as of when the wake was held, for a target that has
  // left the registry by the time it is sent. Set by deliver() itself.
  heldSessionId?: string | null;
  // The turn being reported was force-aborted, so its output is partial and the
  // worker did not finish. Never folded — see deliver().
  interrupted?: boolean;
  // The target's CLI exited on its own mid-turn (onTargetExit). Carries the
  // sessionId because a held wake can outlive the target's byId entry. Never folded.
  exited?: { sessionId: string | null; code: number | null; signal: string | null };
  // The target's still-running background Bash jobs, rendered at build time
  // (backgroundJobsNote). Set by deliver() itself, never by a caller.
  jobsNote?: string | null;
  // The user's and plugins' prompts into the target since its owners' last wake,
  // taken at consume time (_takeOutsidePrompts). The heartbeat never carries them.
  outsidePrompts?: OutsidePrompt[];
  // outsidePrompts rendered as the stub's leading notice. Set by deliver() itself.
  outsideNote?: string | null;
  // The target's own words (notifyOwners). Set, this is a message and not a wake:
  // it is sent as buildWakeMessage renders it, never folded and never annotated.
  message?: string;
  // The end of a background run_code program, whose run id is the target. Set,
  // the wake is buildRunWake's, with the result whatever the caller is doing.
  run?: RunWake;
}

// Does this delivery report a turn's end, rather than a beat, a session's own
// message or a program's end?
function isTurnReport(opts: DeliverOpts | undefined): boolean {
  return !opts?.timedOut && opts?.message === undefined && !opts?.run;
}

function runOutcomeOf({ cancelReason, meta }: RunWake): RunOutcomeKind {
  if (cancelReason) return cancelReason;
  if (meta.timedOut) return 'timed-out';
  return meta.error ? 'failed' : 'finished';
}

// What became of one deliver(): the recipient has it, it is queued on
// _deferredWakes, or nobody will get it.
type DeliverOutcome = 'sent' | 'held' | 'dropped';

// notifyOwners' answer: how many conductors have the message and how many get it
// once they can take one, or why nobody will.
export type NotifyResult =
  | { delivered: number; held: number }
  | { code: 'NO_CONDUCTOR' | 'CONDUCTOR_UNREACHABLE'; reason: string };

const NO_CONDUCTOR: NotifyResult = {
  code: 'NO_CONDUCTOR',
  reason: 'No live conductor is waiting on this session, so the message was not delivered. '
    + 'Put it in your final message instead.',
};
const CONDUCTOR_UNREACHABLE: NotifyResult = {
  code: 'CONDUCTOR_UNREACHABLE',
  reason: 'Your conductor cannot be woken by this turn, so the message was not delivered. '
    + 'Put it in your final message instead.',
};

// The wording for a declined renewal request, prefixed into the wake stub's
// summary. One sentence, true whether or not the conductor supplied a followUp.
// Server-only — the client never builds it.
function declineNote(targetSessionId: string): string {
  return `Renewal request DECLINED by \`${targetSessionId}\` — it ended its turn without calling `
    + 'renew_session, so nothing was cleared.';
}

export class IdleSubscriptionHub {
  manager: InstanceManagerLike;
  // ARMED wakes, targetInstanceId → Map<callerInstanceId, SubscriptionEntry>.
  // Armed by onTurnStart, or by noteDispatch on a running turn; the file header
  // says what consumes them.
  subscribers: Map<string, Map<string, SubscriptionEntry>>;
  // Which sessions prompted a target in their tree, targetInstanceId →
  // Map<callerInstanceId, OwnerEntry>. Durable across wakes, dropped only by
  // purge. An edge makes its session an owner only while the target is below it
  // (ownersOf). The spawner's ownership is NOT mirrored here: it already lives on
  // `Instance.callerInstanceId`.
  _owners: Map<string, Map<string, OwnerEntry>>;
  // targetInstanceId → the callers armed on it when its turn_end fired, so that
  // _isWaitingOn still sees a caller whose wake this dispatch has consumed. A
  // microtask clears it. turn_end-ONLY by contract: the settle path never
  // touches it (a renewal expiry runs only in a turn_end dispatch).
  _justConsumed: Map<string, Set<string>>;
  // Pending idle task-drain settles, keyed by targetInstanceId (see
  // PendingSettle).
  _pendingSettles: Map<string, PendingSettle>;
  // Notes to prefix into a wake stub (a declined renewal request),
  // targetInstanceId → callerInstanceId. See noteRenewalDeclined and _takeDecline.
  _pendingDeclines: Map<string, Map<string, string>>;
  // Wakes held back because the RECIPIENT (a conductor) cannot take them now:
  // mid-turn on a model that cannot take an injected message, or waiting on its
  // own transition (`SessionTransition.deliveryWaits`); a background program's
  // wake also for the reasons of _runWakeWaits. Keyed by callerInstanceId.
  _deferredWakes: Map<string, Array<{ targetInstanceId: string; opts?: DeliverOpts; note: string | null }>>;
  // Wakes consumed but not yet taken in by the CLI, callerInstanceId → count.
  // deliver() sends on a microtask, after (for a folded stub) an async transcript
  // read, so meanwhile the conductor is idle with no armed wake, which looks like
  // "finished". isCaller() counts these, so `awaitingWake` holds until prompt()
  // has run and the CLI has the message (for a send the CLI may queue, see
  // _parked).
  _inFlight: Map<string, number>;
  // In-flight wakes whose send the CLI may queue (queuedPromptPending set after
  // prompt(); see Instance._queuedPromptPending), callerInstanceId → target ids.
  // Each stays counted in `_inFlight` until _releaseParked sees the flag clear or
  // the backstop fires.
  _parked: Map<string, string[]>;
  // The per-caller PARKED_BACKSTOP_MS timers, armed at a parked caller's turn_end.
  // Cancelled on turn start, release, purge and exit. The scheduler is a field so
  // a test captures the callback instead of waiting.
  _parkTimers: Map<string, unknown>;
  _setTimer: (fn: () => void, ms: number) => unknown;
  _clearTimer: (handle: unknown) => void;
  // Targets whose current turn put a question or a plan to the user (a top-level
  // AskUserQuestion, or an ExitPlanMode that was not auto-approved). Such a turn
  // end is never held. Cleared with the abort qualifier — at a turn start no
  // armed wake survived into — and by purge.
  _asked: Set<string>;
  // Set by suspend() for the resume-restart drain: while set nothing is
  // delivered, so no session in the draining process starts a turn; a background
  // program's wake is held, every other dropped. Cleared by
  // resume() when the restart is aborted.
  _suspended: boolean;
  // Targets whose owners' wakes a hold decision is holding (_holds returned
  // true at their last decision point). Cleared when those wakes are consumed,
  // dropped or purged, and when the target starts a turn. It is what tells
  // _waitsOnWork a held target (recurse into its own waits) from an idle target
  // whose armed wake is still owed for any other reason (owed work).
  _holding: Set<string>;
  // The user's and plugins' prompts into a target since its owners' last wake,
  // oldest first (the user is recorded on a conducted worker only, a plugin on
  // every session — src/promptAuthor.ts). Taken by every consuming path
  // (_consume, onTargetExit), put back when that wake is dropped for a stopped
  // spawner (_noteUnreported), dropped by purge and by a turn_end with nobody
  // armed and no spawner to come back. Never cleared at a turn start: prompt()
  // emits its echo BEFORE the turn begins, so that clear would lose the prompt
  // that started the turn.
  _outsidePrompts: Map<string, OutsidePrompt[]>;
  // Targets whose last turn end never reached their spawner because it was away
  // (_spawnerAway, _noteUnreported). Reported by _reportUnreported once the
  // spawner is back. Only sending the spawner's armed wake (_sendArmed) and the
  // target leaving the registry drop a mark.
  _unreported: Set<string>;

  constructor(manager: InstanceManagerLike) {
    this.manager = manager;
    this.subscribers = new Map();
    this._owners = new Map();
    this._justConsumed = new Map();
    this._pendingSettles = new Map();
    this._pendingDeclines = new Map();
    this._deferredWakes = new Map();
    this._inFlight = new Map();
    this._parked = new Map();
    this._parkTimers = new Map();
    this._setTimer = (fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; };
    this._clearTimer = (h) => clearTimeout(h as NodeJS.Timeout);
    this._asked = new Set();
    this._suspended = false;
    this._holding = new Set();
    this._outsidePrompts = new Map();
    this._unreported = new Set();
  }

  // Stop every delivery until resume(). Called by the resume-restart drain,
  // whose process normally exits after it.
  suspend(): void {
    this._suspended = true;
  }

  // Deliver again: the restart that suspended delivery was aborted. A wake
  // dropped meanwhile stays dropped; abortDrain's notice carries those waits.
  resume(): void {
    this._suspended = false;
    for (const callerInstanceId of [...this._deferredWakes.keys()]) this._flushDeferredWakes(callerInstanceId);
  }

  // The InstanceManager's `event` feed, without replayed events. Task-lifecycle
  // completions get their own path (_onTaskEvent): a background task can finish
  // while the worker is ALREADY idle with no re-invocation turn ever following, so
  // waiting for the next turn_end would orphan the wake until the next heartbeat.
  onEvent({ id, ev }: { id: string; ev: UiEvent | null }): void {
    // A top-level tool_result (a fold) or the exit clears the caller's
    // queuedPromptPending before its event reaches here.
    this._releaseParked(id);
    if (ev && askFactsOfEvent(ev).some(f => f.t === 'toolAsk')) this._asked.add(id);
    if (ev?.kind === 'user_echo' && !ev.parentToolUseId) {
      const plugin = pluginAuthor(ev.author);
      if (plugin !== null || ev.author === 'human') {
        this._addOutsidePrompts(id, [{ text: ev.text, plugin }]);
      }
    }
    // An overage resume's echo is cc's text; its plugins' messages come beside it.
    if (ev?.kind === 'system' && ev.subtype === 'auto_resume') {
      this._addOutsidePrompts(id, (ev.data as { pluginPrompts?: OutsidePrompt[] }).pluginPrompts ?? []);
    }
    if (ev?.kind === 'turn_end') {
      this._armParkBackstop(id);
      this._onTurnEnd(id);
      // …and, as the RECIPIENT of a held-back wake, this is the boundary that
      // makes it deliverable. Synchronously, so a steer queued on this instance
      // is still `steerPending` when _flushDeferredWakes reads it (its own flush
      // runs on a microtask) and the wake correctly re-defers behind it.
      this._flushDeferredWakes(id);
    } else if (ev?.kind === 'system' && ev.subtype === 'steer_settled') {
      // A queued steer drained WITHOUT starting a turn (delivery failed, or the
      // process died) — no turn_end is coming, so flush here or the wake strands.
      this._flushDeferredWakes(id);
    } else if (ev?.kind === 'system'
        && (ev.subtype === 'task_updated' || ev.subtype === 'task_notification')) {
      this._onTaskEvent(id);
    } else if (ev?.kind === 'system' && ev.subtype === 'rotation_complete') {
      this._onRotationComplete(id, ev);
    }
  }

  // When a target instance's turn_end fires, deliver to every caller
  // armed for it and consume the armed set (stopping each heartbeat — turn_end
  // won).
  //
  // Deferral: a backgrounded Agent-tool call resolves its tool_result
  // immediately (isAsync:true), so a worker's turn_end can fire while it still
  // has live subagents (Instance._activeAgentTasks non-empty). We want the wake
  // to mean "the agent AND all its subagents finished, and no re-invocation
  // turn is still owed," so we DEFER (targetDefers), keeping the wake (and its
  // heartbeat) armed:
  //   1. activeAgentTaskCount > 0 — a subagent is still running.
  //   2. taskNotificationPending — a task_notification fired during the turn
  //      now ending and NO top-level tool_result followed it, so the CLI still
  //      owes an unprompted re-invocation turn (see the _taskNotificationPending
  //      comment in instances.ts). Firing here would wake the caller one turn
  //      early, on output from before the result was processed.
  // A completion between turns (worker idle) does NOT set the flag: the wake
  // then comes from the re-invocation turn's turn_end or, when no such turn
  // follows, from the idle task-drain settle path (_onTaskEvent). A CLI that
  // never flushes its queue, like a subagent that never finishes, is reported by
  // the repeating heartbeat.
  _onTurnEnd(targetInstanceId: string): void {
    // The event payload carries the instanceId — the graph's key directly.
    const target = this.manager.byId.get(targetInstanceId);
    if (!target) return;
    // A turn a commanded stop interrupted is not a turn finishing: the armed
    // wake resolves through the exit path instead. With none armed, nobody is
    // left to report this turn's outside prompts to.
    if (target._stopInterruptedTurn) {
      if (!this.subscribers.get(targetInstanceId)?.size) this._outsidePrompts.delete(targetInstanceId);
      return;
    }
    // A turn_end supersedes any pending idle-drain settle (the eager form: its
    // fire-time freeze check would drop it anyway).
    this._cancelSettle(targetInstanceId);
    const spawnerAway = this._spawnerAway(target);
    if (spawnerAway) this._unreported.add(targetInstanceId);
    const subs = this.subscribers.get(targetInstanceId);
    if (!subs || subs.size === 0) {
      // Nobody to report this turn's outside prompts to, now or later.
      if (!spawnerAway) this._outsidePrompts.delete(targetInstanceId);
      return;
    }
    // Mark BEFORE the defer check / clearing so _isWaitingOn can still see that
    // the target had a watcher when its turn_end fired — on a deferred
    // intermediate turn_end as well as the final one.
    this._justConsumed.set(targetInstanceId, new Set(subs.keys()));
    queueMicrotask(() => this._justConsumed.delete(targetInstanceId));
    // Defer while a context ROTATION is in flight: this is the turn_end it was
    // armed in, so firing would wake the caller a turn early with the
    // pre-rotation state. The window is read off the Instance (set at arm time),
    // not off controller state, so listener registration order does not matter.
    // Defer likewise while a steer is parked for a block-edge stop (see
    // Instance.queueSteerAfterStop): this turn_end is the one the stop produced,
    // so the worker was CUT OFF, not finished.
    if (this.targetDefers(target)) return;
    // Still waiting on its own workers, with nothing for the owner: hold. The
    // entries and their heartbeats stay armed for a later decision point.
    if (this._holds(target)) return;
    this._consume(targetInstanceId, { announce: false });
  }

  // The target-side defer reasons _onTurnEnd documents: a wake decided now would
  // report this target one turn early. Also a "turn still coming" clause of the
  // headless completion predicate (InstanceManager.isTreeQuiescent).
  targetDefers(target: InstanceLike): boolean {
    return target.activeAgentTaskCount > 0 || target.taskNotificationPending
      || target.transition.wakeWaits || target.steerPending;
  }

  // Is `x` still waiting on work — will something still open a turn on it, or is
  // something it waits on still working? True when a wake is on its way to x
  // (in flight, or, while x has a process or `deliveryWaits`, deferred until x's
  // own boundary or owed by a background program — one kept for a dead x opens no
  // turn), or when x is armed
  // on a live target that is busy, carries a target-side defer, still owes x a wake that is
  // NOT being held (a settle pending, or one that dropped or was refused on a
  // dirty idle window — which the target's next turn end, or, once the target is
  // gone for good, the heartbeat's retirement, ends), or is held and itself
  // waiting on work. The last
  // clause recurses, and `seen` makes it visit each session once: a session can
  // have several owners, so x can wait on one target along several paths. Callers
  // seed `seen` with the session being decided.
  _waitsOnWork(x: string, seen: Set<string>): boolean {
    if (this._inFlight.has(x)) return true;
    const xi = this.manager.byId.get(x);
    if ((this._deferredWakes.get(x)?.length || this.manager.backgroundRuns.owes(x))
        && (xi?.proc || xi?.transition.deliveryWaits)) return true;
    for (const [t, callers] of this.subscribers) {
      if (seen.has(t) || !callers.has(x)) continue;
      const ti = this.manager.byId.get(t);
      if (!ti || this._goneForGood(t)) continue;
      if (ti.status !== 'idle' || this.targetDefers(ti) || !this._holding.has(t)) return true;
      seen.add(t);
      if (this._waitsOnWork(t, seen)) return true;
    }
    return false;
  }

  // Should the wake this target owes its owners be held at this decision point?
  // Yes while it still waits on work — unless the turn put a question or a plan to
  // the user, or was force-aborted (reported now, so the INTERRUPTED qualifier
  // describes the turn it belongs to).
  // Called only at decision points, and records a true answer in _holding.
  _holds(target: InstanceLike): boolean {
    if (this._asked.has(target.id) || target.turnForceAborted === true) return false;
    const held = this._waitsOnWork(target.id, new Set([target.id]));
    if (held) this._holding.add(target.id);
    return held;
  }

  // Consume every armed wake on a target and deliver each: stop the heartbeats,
  // drop any pending settle, and (`announce`) emit the graph change. The tail
  // every non-exit consuming path shares.
  _consume(targetInstanceId: string, { announce }: { announce: boolean }): void {
    const subs = this.subscribers.get(targetInstanceId);
    if (!subs || subs.size === 0) return;
    const entries = [...subs.entries()];
    subs.clear();
    this.subscribers.delete(targetInstanceId);
    this._holding.delete(targetInstanceId);
    this._cancelSettle(targetInstanceId);
    if (announce) this.manager.emit('subscription_changed', { targetId: targetInstanceId });
    const abort = this._abortQualifier(this.manager.byId.get(targetInstanceId));
    const outsidePrompts = this._takeOutsidePrompts(targetInstanceId);
    const opts = outsidePrompts ? { ...abort, outsidePrompts } : abort;
    for (const [callerInstanceId, { timerId }] of entries) {
      clearInterval(timerId);
      this._sendArmed(callerInstanceId, targetInstanceId, opts);
    }
  }

  // Deliver an armed wake just consumed. The spawner's covers every turn the worker
  // ended before it, so the mark must not send a second one. Do not drop the mark
  // when the wake is armed: an armed wake can be severed without being sent.
  _sendArmed(callerInstanceId: string, targetInstanceId: string, opts?: DeliverOpts): void {
    if (this.manager.byId.get(targetInstanceId)?.callerInstanceId === callerInstanceId) this._unreported.delete(targetInstanceId);
    this.deliver(callerInstanceId, targetInstanceId, opts);
  }

  // A wait of `x` ended without x opening a turn. If x is idle with its owners'
  // wakes held and nothing still holds them, this is their decision point:
  // deliver now. A no-op for an x mid-turn — its own turn_end decides — and for
  // wakes armed but not held: those are owed by x's own pending turn or settle.
  _releaseHeld(x: string): void {
    if (this._suspended || !this._holding.has(x)) return;
    const ti = this.manager.byId.get(x);
    if (!ti?.proc || ti.status !== 'idle' || !this.subscribers.get(x)?.size) return;
    if (this.targetDefers(ti) || this._holds(ti)) return;
    this._consume(x, { announce: true });
  }

  // The INTERRUPTED qualifier, or undefined for an ordinary resolution. Read for
  // every wake that goes through _consume, not just turn_end: which path happens
  // to resolve an armed wake is an accident of what the worker was doing, and the
  // report must not change with it. A force-abort whose turn_end defers on a live
  // subagent is resolved by the idle-drain settle instead; a prune resolves the
  // same deferred wake through rotation completion. Both would otherwise say
  // "finished its turn" AND fold the partial aborted output in as the result.
  //
  // A pure read: do not clear the flag here. onTurnStart and Instance.prompt()
  // own its lifetime.
  _abortQualifier(target: InstanceLike | null | undefined): DeliverOpts | undefined {
    return target?.turnForceAborted === true ? { interrupted: true } : undefined;
  }

  // The idle task-drain settle path (docs/architecture.md → "Idle task-drain
  // settle"). Called on every task_updated / task_notification event. If the
  // event leaves a WATCHED target fully drained (`drained` below), it arms (or
  // re-arms) a settle timer. The timer delivers the wake only if the target's
  // stream stays COMPLETELY frozen for the whole window (_fireSettle).
  // Two-sided guard against waking one turn early:
  //   pre-arm:  a re-invocation that STARTED opening before this drain event
  //             has moved the status to `turn` at its opener; one whose opener
  //             did not start a turn (see Instance._resultSinceTurnStart) still
  //             left idleWindowDirty set — either refuses the arm;
  //   post-arm: one opening AFTER the arm advances the ring within ms and the
  //             fire-time freeze check drops.
  // Deliberately task-shape agnostic: no task_type / nesting / init-counting.
  _onTaskEvent(targetInstanceId: string): void {
    const target = this.manager.byId.get(targetInstanceId);
    if (!target) return;
    const subs = this.subscribers.get(targetInstanceId);
    if (!subs || subs.size === 0) return;
    const drained = target.status === 'idle'
      && target.activeAgentTaskCount === 0
      && !target.taskNotificationPending
      && !target.idleWindowDirty
      // Also guards instances without a real ring (malformed / test fakes):
      // never arm on a baseline the freeze check can't verify.
      && Number.isInteger(target.ring?.nextSeq);
    if (!drained) {
      // The state moved (a new task started, a re-invocation is opening, …) —
      // whatever was pending is stale. turn_end owns the wake.
      this._cancelSettle(targetInstanceId);
      return;
    }
    this._cancelSettle(targetInstanceId); // re-arm: reset countdown and baseline
    const timerId = setTimeout(() => this._fireSettle(targetInstanceId), IDLE_DRAIN_SETTLE_MS);
    timerId.unref?.(); // a lone settle must not keep the process alive
    this._pendingSettles.set(targetInstanceId, {
      timerId,
      proc: target.proc,
      armSeq: target.ring.nextSeq,
    });
  }

  // Settle-timer callback. Every check re-derives current state; failing ANY
  // of them drops the settle silently — the wake and its heartbeat stay
  // armed, so the worst wrong outcome here is "wake later than ideal", never
  // "wake one turn early" or "wake twice".
  _fireSettle(targetInstanceId: string): void {
    const pending = this._pendingSettles.get(targetInstanceId);
    this._pendingSettles.delete(targetInstanceId); // always self-clean, even on drop
    if (!pending) return;
    const subs = this.subscribers.get(targetInstanceId);
    if (!subs || subs.size === 0) return; // consumed meanwhile (turn_end)
    const inst = this.manager.byId.get(targetInstanceId);
    if (!inst) return;
    // Same subprocess run: respawn/rewind mint a new proc (and reset the
    // ring), which would make the seq comparison below meaningless.
    if (inst.proc == null || inst.proc !== pending.proc) return;
    if (inst.status !== 'idle' || inst.activeAgentTaskCount > 0
        || inst.taskNotificationPending || inst.idleWindowDirty) return;
    // The freeze check: zero events of any kind since the arming task event.
    if (inst.ring?.nextSeq !== pending.armSeq) return;
    if (this._holds(inst)) return;
    // Consume with the normal "finished" stub. NOTE: _justConsumed is
    // intentionally NOT marked (it is turn_end-only; _isWaitingOn reads it for a
    // renewal expiry, which runs in the turn_end dispatch).
    this._consume(targetInstanceId, { announce: true });
  }

  // A rotation finished. `comesUpIdle` means no turn follows, so this event is
  // the only wake point (who declares it: Instance._emitRotationComplete). Do not
  // read `inst.status` instead: it is 'idle' at this moment both for a prune and
  // for a renewal whose reseed turn is still to come.
  _onRotationComplete(targetInstanceId: string, ev: UiEventOf<'system'>): void {
    if (ev.data?.comesUpIdle !== true) return;
    const inst = this.manager.byId.get(targetInstanceId);
    if (inst && this._holds(inst)) return;
    this._consume(targetInstanceId, { announce: true });
  }

  // The target's CLI exited ON ITS OWN, whatever the code: no turn_end will ever
  // arrive, so every armed owner is woken now with the EXITED stub. Must run
  // BEFORE a normal target's purge, which would otherwise clear the entries and
  // wake nobody.
  onTargetExit(targetInstanceId: string, exited: { sessionId: string | null; code: number | null; signal: string | null }): void {
    const subs = this.subscribers.get(targetInstanceId);
    // Taken either way: an exit with no wake armed has nobody to report to.
    const outsidePrompts = this._takeOutsidePrompts(targetInstanceId);
    if (!subs || subs.size === 0) return;
    const callers = [...subs.keys()];
    for (const callerInstanceId of callers) {
      this._dropArmed(targetInstanceId, callerInstanceId);
      this._sendArmed(callerInstanceId, targetInstanceId, outsidePrompts ? { exited, outsidePrompts } : { exited });
    }
    this.manager.emit('subscription_changed', { targetId: targetInstanceId });
  }

  // A conductor's renewal request expired unconsumed on this target — the worker
  // declined (see src/sessionRenew.ts). The note is filed against the conductor
  // that ASKED (`requestedBy`), never against the target alone, since another
  // conductor may watch the same worker.
  //
  // Recorded ONLY if that caller is actually waiting (_isWaitingOn), so a note can
  // never linger for a wake that never comes; and consumed by whichever path ends
  // the wait (_takeDecline), so it can never surface on a later, unrelated one.
  //
  // Called SYNCHRONOUSLY inside the same event dispatch as the expiry: a wake
  // being sent reads the note on a microtask, so it finds it set. A wake held in
  // that dispatch has already looked, and picks it up on its next deliver().
  noteRenewalDeclined(targetInstanceId: string, requestedBy: string | null): void {
    // sessionId in, instanceId thereafter — the same boundary translation
    // noteDispatch() does. A requester that is gone has nothing to be told.
    const callerInstanceId = requestedBy ? this.manager.liveForSession(requestedBy)?.id ?? null : null;
    if (!callerInstanceId) return;
    if (!this._isWaitingOn(targetInstanceId, callerInstanceId)) return;
    const sid = this.manager.byId.get(targetInstanceId)?.sessionId ?? targetInstanceId;
    let notes = this._pendingDeclines.get(targetInstanceId);
    if (!notes) { notes = new Map(); this._pendingDeclines.set(targetInstanceId, notes); }
    notes.set(callerInstanceId, declineNote(sid));
  }

  // Is the conductor that spawned this worker stopped: recorded, but with no
  // instance registered? It gets the worker back when it is resumed.
  _spawnerAway(target: InstanceLike): boolean {
    return !!target.conducted && !target.runId && !!target.parentSessionId
      && !(target.callerInstanceId && this.manager.byId.has(target.callerInstanceId));
  }

  // A wake about `target` did not reach `caller`. If that is the target's spawner,
  // the turn is reported when it is back (_reportUnreported), with the outside
  // prompts the lost wake carried.
  _noteUnreported(targetInstanceId: string, callerInstanceId: string, prompts: OutsidePrompt[] = []): void {
    const target = this.manager.byId.get(targetInstanceId);
    if (!target?.proc || target.runId || target.callerInstanceId !== callerInstanceId) return;
    this._unreported.add(targetInstanceId);
    if (prompts.length) {
      this._outsidePrompts.set(targetInstanceId, [...prompts, ...this._outsidePrompts.get(targetInstanceId) ?? []]);
    }
  }

  // A resumed conductor has its workers again (InstanceManager
  // ._reclaimWorkers). Those mid-turn are armed here, since onTurnStart has been
  // and gone for that turn.
  onOwnerBack(ownerInstanceId: string): void {
    for (const targetId of this.manager.byId.keys()) {
      if (this.ownersOf(targetId).includes(ownerInstanceId)) this._armRunningTurn(targetId, ownerInstanceId);
    }
    this._reportUnreported(ownerInstanceId);
  }

  // A conductor took a running session over (InstanceManager.adoptSession): it is
  // owed the turn under way, and a turn end the stopped conductor before it missed.
  onAdopted(ownerInstanceId: string, targetInstanceId: string): void {
    this._armRunningTurn(targetInstanceId, ownerInstanceId);
    this._reportUnreported(ownerInstanceId);
  }

  _armRunningTurn(targetId: string, ownerInstanceId: string): void {
    if (this.manager.byId.get(targetId)?.status !== 'turn') return;
    if (this._arm(targetId, ownerInstanceId)) this.manager.emit('subscription_changed', { targetId });
  }

  // Send the owner one wake for each worker it spawned whose last turn end never
  // reached it, once it can take one. A worker mid-turn is skipped and keeps its
  // mark: the next wake sent to the owner for it covers the mark. The rest go
  // through the hold decision, so a worker with live subagents or waiting on its
  // own workers stays armed.
  _reportUnreported(ownerInstanceId: string): void {
    const owner = this.manager.byId.get(ownerInstanceId);
    if (!owner?.proc || owner.transition.deliveryWaits || owner.replayPending || owner.overageLocked) return;
    for (const targetId of [...this._unreported]) {
      const target = this.manager.byId.get(targetId);
      if (target?.callerInstanceId !== ownerInstanceId || !target.proc || target.status === 'turn') continue;
      if (this._arm(targetId, ownerInstanceId)) this.manager.emit('subscription_changed', { targetId });
      this._holding.add(targetId);
      this._releaseHeld(targetId);
    }
  }

  // Cancel the pending settle for a target instance, if any. Idempotent.
  _cancelSettle(targetInstanceId: string): void {
    const pending = this._pendingSettles.get(targetInstanceId);
    if (!pending) return;
    clearTimeout(pending.timerId);
    this._pendingSettles.delete(targetInstanceId);
  }

  // Drop every pending settle. Test teardown hook — suites that reach into
  // the subscriber map directly need a way to also drop the (unref'd) timers
  // so a stale settle can't fire into a later test's manager state.
  _cancelAllSettles(): void {
    for (const { timerId } of this._pendingSettles.values()) clearTimeout(timerId);
    this._pendingSettles.clear();
  }

  // Every owner of a target (the file header's rule) that is still in byId (such an
  // owner can have no process). The tree is read now, so a target that moves to
  // another parent changes owners with no cleanup. The spawner of a background
  // program's agent owns it only once it has prompted it: the program waits for the
  // agent, and the spawner for the program (BackgroundRuns.owes).
  ownersOf(targetInstanceId: string): string[] {
    const target = this.manager.byId.get(targetInstanceId);
    if (!target) return [];
    const out = new Set<string>();
    for (const id of this._owners.get(targetInstanceId)?.keys() ?? []) {
      const owner = this.manager.byId.get(id);
      if (owner && this._mayOwn(owner, target)) out.add(id);
    }
    if (target.callerInstanceId && !target.runId && this.manager.byId.has(target.callerInstanceId)) out.add(target.callerInstanceId);
    return [...out];
  }

  // Is `target` in the caller's tree: does prompting it make the caller its owner?
  _mayOwn(caller: InstanceLike, target: InstanceLike): boolean {
    if (target.callerInstanceId === caller.id) return true;
    return !!caller.sessionId && !!target.sessionId && this.manager.isBelow(target.sessionId, caller.sessionId);
  }

  // Every instance in byId that `rootId` owns transitively, excluding the root,
  // each once: a session can have several owners.
  ownedTreeOf(rootId: string): string[] {
    const seen = new Set<string>([rootId]);
    const out: string[] = [];
    const queue = [rootId];
    for (let owner = queue.shift(); owner !== undefined; owner = queue.shift()) {
      for (const id of this.manager.byId.keys()) {
        if (seen.has(id) || !this.ownersOf(id).includes(owner)) continue;
        seen.add(id);
        out.push(id);
        queue.push(id);
      }
    }
    return out;
  }

  // Record that `caller` prompted `target` — called by every turn-starting
  // MCP handler BEFORE the send, because the arm itself happens synchronously
  // inside prompt() → _setStatus('turn'), so a record made afterwards is already
  // too late for the turn it was made for. Returns whether the caller is woken
  // when the target's turns end: false for a target outside its tree, where
  // nothing is recorded or armed.
  //
  // If the target is ALREADY mid-turn, arm right here: onTurnStart has been and
  // gone for that turn, and a mid-turn steer from a conductor that did not
  // previously own the target would otherwise get no wake for the very turn it
  // just steered. An owner already armed has its heartbeat restarted instead, so
  // the window counts from this dispatch — a held wake can stay armed across many
  // of the target's turns, and a beat timed from an older one would report a
  // target the owner just prompted as not finishing.
  noteDispatch(callerSessionId: string, targetSessionId: string, timeoutMs?: number): boolean {
    if (typeof callerSessionId !== 'string' || !callerSessionId) {
      throw new Error('callerSessionId required');
    }
    if (typeof targetSessionId !== 'string' || !targetSessionId) {
      throw new Error('targetSessionId required');
    }
    if (callerSessionId === targetSessionId) {
      throw new Error('cannot wait on self');
    }
    const caller = this.manager.liveForSession(callerSessionId);
    if (!caller) throw new Error(`caller session not live: ${callerSessionId}`);
    const target = this.manager.liveForSession(targetSessionId);
    if (!target) throw new Error(`target session not live: ${targetSessionId}`);
    if (!this._mayOwn(caller, target)) return false;
    this._recordOwner(target.id, caller.id, timeoutMs);
    const armed = this.subscribers.get(target.id)?.get(caller.id);
    if (armed) {
      clearInterval(armed.timerId);
      this.subscribers.get(target.id)!.delete(caller.id);
      this._arm(target.id, caller.id);
    } else if (target.status === 'turn' && this._arm(target.id, caller.id)) {
      this.manager.emit('subscription_changed', { targetId: target.id });
    }
    return true;
  }

  // A target entered a turn, prompted or opened by the CLI itself. Arm one wake
  // per owner (ownersOf); owners already armed are left alone, which is what makes
  // a mid-turn steer deliver ONE wake rather than two.
  onTurnStart(targetInstanceId: string): void {
    // As CALLER: a queued wake's turn has started, so the CLI took it in.
    this._cancelParkBackstop(targetInstanceId);
    this._releaseParked(targetInstanceId);
    // Read BEFORE arming: did a wake survive from the previous turn into this
    // transition? If something WAS armed, it is the deferred wake of the aborted
    // turn and the qualifier still belongs to it (the CLI resolves a deferred
    // wake by opening exactly this kind of unprompted re-invocation turn). If
    // nothing was armed, no wake is left for the qualifier to describe, so a flag
    // still set here is stale: uncleared, the wake armed now would report a
    // finished turn as INTERRUPTED.
    const survived = (this.subscribers.get(targetInstanceId)?.size ?? 0) > 0;
    // A turn is the target's next decision point; until it ends it is busy.
    this._holding.delete(targetInstanceId);
    let armed = false;
    for (const callerInstanceId of this.ownersOf(targetInstanceId)) {
      if (this._arm(targetInstanceId, callerInstanceId)) armed = true;
    }
    if (!survived) {
      this.manager.byId.get(targetInstanceId)?.consumeTurnForceAborted?.();
      // An ask belongs to the wake it travelled with, the same lifetime as the
      // abort qualifier: kept for a deferred wake's re-invocation turn, dropped
      // once its wake was delivered.
      this._asked.delete(targetInstanceId);
    }
    if (armed) this.manager.emit('subscription_changed', { targetId: targetInstanceId });
  }

  // Adjust one owner's heartbeat window: records the preference for every future
  // turn AND re-arms a RUNNING heartbeat, so it applies to the wait under way.
  // `armed` is whether a heartbeat was live to re-arm, `owned` whether the target is
  // in the caller's tree: outside it nothing is recorded.
  setIdleTimeout(callerSessionId: string, targetSessionId: string, timeoutMs: number): { armed: boolean; owned: boolean } {
    const caller = this.manager.liveForSession(callerSessionId);
    if (!caller) throw new Error(`caller session not live: ${callerSessionId}`);
    const target = this.manager.liveForSession(targetSessionId);
    if (!target) throw new Error(`target session not live: ${targetSessionId}`);
    if (caller.id === target.id) throw new Error('cannot wait on self');
    if (!this._mayOwn(caller, target)) return { armed: false, owned: false };
    // The preference lives on the ownership edge, so naming one makes the caller an
    // owner, as a prompt does.
    this._recordOwner(target.id, caller.id, timeoutMs);
    const entry = this.subscribers.get(target.id)?.get(caller.id);
    if (!entry) return { armed: false, owned: true };
    clearInterval(entry.timerId);
    this.subscribers.get(target.id)!.delete(caller.id);
    this._arm(target.id, caller.id);
    this.manager.emit('subscription_changed', { targetId: target.id });
    return { armed: true, owned: true };
  }

  // Send a session's own words to the conductors waiting on it, without
  // ending a turn (notify_conductor). The recipients are the live owners with an ARMED
  // wake on the sender, not every owner: ownership by spawn survives an overage
  // stop, and a delivery there would start a turn on a stopped conductor. Reads
  // the armed entries and changes none of the sender's wake state.
  async notifyOwners(senderSessionId: string, message: string): Promise<NotifyResult> {
    const sender = this.manager.liveForSession(senderSessionId);
    if (!sender) throw new Error(`caller session not live: ${senderSessionId}`);
    const owners = this.ownersOf(sender.id).filter(id => {
      const owner = this.manager.byId.get(id);
      return owner?.proc || owner?.transition.deliveryWaits;
    });
    if (!owners.length) return NO_CONDUCTOR;
    const armed = this.subscribers.get(sender.id);
    const recipients = owners.filter(id => armed?.has(id));
    if (this._suspended || !recipients.length) return CONDUCTOR_UNREACHABLE;
    const outcomes = await Promise.all(recipients.map(id => this.deliver(id, sender.id, { message })));
    const delivered = outcomes.filter(o => o === 'sent').length;
    const held = outcomes.filter(o => o === 'held').length;
    return delivered + held ? { delivered, held } : NO_CONDUCTOR;
  }

  // Clear ONE caller's armed wake on a target and deliver nothing to it — the
  // forced `interrupt_turn` path. `_owners` is deliberately left intact, since the
  // conductor still owns the worker, it just wants no report on the turn it
  // killed.
  //
  // Scoped to the CALLER on purpose: a target can have several owners (and the
  // interrupter need not be one at all), and clearing the
  // whole per-target map would leave every other owner with no stub, no
  // heartbeat, and a wait that could never end. Those owners are woken instead,
  // and told the turn was interrupted rather than finished — see
  // `Instance.turnForceAborted` and `_plainStub`'s interrupted variant.
  disarmSilently(targetInstanceId: string, callerInstanceId: string): void {
    if (!this.subscribers.get(targetInstanceId)?.has(callerInstanceId)) return;
    this._dropArmed(targetInstanceId, callerInstanceId);
    this._takeDecline(targetInstanceId, callerInstanceId); // this wait is over
    this.manager.emit('subscription_changed', { targetId: targetInstanceId });
    this._releaseHeld(callerInstanceId);
  }

  // Create/update one `_owners` edge. A usable timeoutMs wins; anything
  // else preserves whatever window this owner already asked for.
  _recordOwner(targetInstanceId: string, callerInstanceId: string, timeoutMs?: number): void {
    let owners = this._owners.get(targetInstanceId);
    if (!owners) { owners = new Map(); this._owners.set(targetInstanceId, owners); }
    const prev = owners.get(callerInstanceId)?.timeoutMs ?? null;
    const wanted = (typeof timeoutMs === 'number' && isFinite(timeoutMs) && timeoutMs > 0)
      ? timeoutMs
      : prev;
    owners.set(callerInstanceId, { timeoutMs: wanted });
  }

  // Arm the repeating heartbeat for one caller→target pair. Returns false when
  // the pair is already armed (the idempotency that makes one turn = one wake).
  //
  // The heartbeat delivers the timeout-flagged "did NOT finish" stub and touches
  // NO other state, so the turn_end wake it reports about stays armed. The single
  // exception is a target that is gone for good (_goneForGood): no turn_end can
  // ever follow, so that ping is the last one. "Gone for good" is NOT just
  // `!proc` — a prune/rewind/respawn kills the subprocess and relaunches it, and
  // retiring the entry in that gap would drop a wake that is still owed (the
  // rotation's own completion, or the reseed turn's turn_end, would find nothing
  // armed and the owner would be left with "did NOT finish" as its last word).
  _arm(targetInstanceId: string, callerInstanceId: string): boolean {
    let subs = this.subscribers.get(targetInstanceId);
    if (!subs) { subs = new Map(); this.subscribers.set(targetInstanceId, subs); }
    if (subs.has(callerInstanceId)) return false;
    const timeoutMs = this._owners.get(targetInstanceId)?.get(callerInstanceId)?.timeoutMs
      ?? DEFAULT_SUBSCRIBE_TIMEOUT_MS;
    const timerId = setInterval(() => {
      if (this._goneForGood(targetInstanceId)) {
        this._dropArmed(targetInstanceId, callerInstanceId);
        this.manager.emit('subscription_changed', { targetId: targetInstanceId });
      }
      this.deliver(callerInstanceId, targetInstanceId, { timedOut: true, timeoutMs });
    }, timeoutMs);
    timerId.unref?.();
    subs.set(callerInstanceId, { timerId, timeoutMs });
    return true;
  }

  // Is this target past every possible wake point: no subprocess, and no wake
  // still owed (`SessionTransition.wakeOwed`)?
  //
  // An absent instance reads as gone (retire), the only safe answer. It is not
  // expected: InstanceManager._forget, the one `byId.delete`, purges the target's
  // heartbeat too.
  _goneForGood(targetInstanceId: string): boolean {
    const t = this.manager.byId.get(targetInstanceId);
    if (t?.proc) return false;
    return !t?.transition.wakeOwed;
  }

  // Remove one armed entry (clearing its heartbeat) and tidy the maps behind it.
  _dropArmed(targetInstanceId: string, callerInstanceId: string): void {
    const subs = this.subscribers.get(targetInstanceId);
    const entry = subs?.get(callerInstanceId);
    if (!subs || !entry) return;
    clearInterval(entry.timerId);
    subs.delete(callerInstanceId);
    if (subs.size === 0) {
      this.subscribers.delete(targetInstanceId);
      this._holding.delete(targetInstanceId);
      // No watchers left — a pending idle-drain settle has nothing to deliver
      // to (its fire-time re-check would drop it; this is the eager form so the
      // map stays clean).
      this._cancelSettle(targetInstanceId);
    }
  }

  // The currently ARMED wake graph, projected to sessionIds. Test/debug-only.
  snapshot(): Record<string, string[]> {
    const sid = (id: string): string => this.manager.byId.get(id)?.sessionId ?? id;
    const out: Record<string, string[]> = {};
    for (const [targetId, callers] of this.subscribers) {
      out[sid(targetId)] = [...callers.keys()].map(sid);
    }
    return out;
  }

  // Each caller that lost a wait on the purged instance then gets _releaseHeld:
  // the removal may have ended the last thing holding that caller's own owners'
  // wakes. `release: false` is the overage sever's: a release there would prompt
  // into the throttled account the sever exists to keep quiet. `removing` names
  // the sessions a project deletion is taking down (InstanceManager._removing): a
  // caller among them is never released, since it is going too — and the sweep's
  // kill order must not decide whether its owner is woken.
  purge(instanceId: string, { release = true, removing }: { release?: boolean; removing?: ReadonlySet<string> } = {}): void {
    if (!instanceId) return;
    // A spawner that left the registry can be resumed: the wakes it was still owed
    // for turns already ended are reported then. An instance the overage stop
    // severs is still registered: it is owed nothing new, and keeps its own mark.
    if (!this.manager.byId.has(instanceId)) {
      for (const { targetInstanceId, opts } of this._deferredWakes.get(instanceId) ?? []) {
        if (isTurnReport(opts)) this._noteUnreported(targetInstanceId, instanceId, opts?.outsidePrompts);
      }
      for (const [target, callers] of this.subscribers) {
        if (callers.has(instanceId) && this.manager.byId.get(target)?.status === 'idle') this._noteUnreported(target, instanceId);
      }
      this._unreported.delete(instanceId);
    }
    const waiters = [...this.subscribers.get(instanceId)?.keys() ?? []];
    this._asked.delete(instanceId);
    this._outsidePrompts.delete(instanceId);
    this._holding.delete(instanceId);
    this._cancelSettle(instanceId); // as target: drop any pending idle-drain settle
    this._owners.delete(instanceId); // as target: every owner edge pointing at it
    for (const [target, owners] of this._owners) { // as owner of something else
      if (!owners.delete(instanceId)) continue;
      if (owners.size === 0) this._owners.delete(target);
    }
    // As RECIPIENT: wakes held for this instance have nowhere to go now. (As a
    // deferred wake's TARGET it needs no cleanup — deliver() resolves a missing
    // target to its raw id and still reports honestly.)
    this._deferredWakes.delete(instanceId);
    this._inFlight.delete(instanceId);
    this._parked.delete(instanceId);
    this._cancelParkBackstop(instanceId);
    this._pendingDeclines.delete(instanceId); // …and every note about it
    // As CALLER: a note filed for this instance under some other target can no
    // longer reach anyone either.
    for (const [target] of this._pendingDeclines) this._takeDecline(target, instanceId);
    const asTarget = this.subscribers.get(instanceId);
    if (asTarget) {
      for (const [, { timerId }] of asTarget) clearInterval(timerId);
      this.subscribers.delete(instanceId);
    }
    for (const [target, subs] of this.subscribers) {
      const entry = subs.get(instanceId);
      if (entry) {
        clearInterval(entry.timerId);
        subs.delete(instanceId);
        if (subs.size === 0) {
          this.subscribers.delete(target);
          this._holding.delete(target);
          this._cancelSettle(target); // that target lost its last watcher
        }
      }
    }
    for (const caller of waiters) {
      if (removing?.has(caller)) continue;
      if (release) this._releaseHeld(caller);
      else this._redecideHold(caller);
    }
  }

  // Sever every wake edge touching a session the overage stop is stopping (why:
  // _severOverageWakes in src/instances/overageRouting.ts), and return the
  // instanceIds of the callers that lost a wait on it — the overage stop marks
  // each so its own resume prompt says the callbacks are gone. Key this on THIS
  // graph, not on `callerInstanceId`: a conductor can be waiting on a session
  // further down its tree, which it never spawned.
  //
  // Both directions, because the session is stopped: its turn_end must wake nobody,
  // and nothing may later wake it. purge() covers all of that except one case it is
  // deliberately wrong for here — a wake ALREADY held for another recipient
  // that names this session as its target. purge() leaves those (a
  // REMOVED target still reports honestly through deliver()), but a
  // stopped-and-alive one must not be reported at all: _flushDeferredWakes would
  // deliver it at the recipient's next boundary and restart the burn.
  //
  // A background program's wake held for this session is neither cut nor reported
  // as lost: it waits out the lockout and is then sent.
  severForOverageStop(instanceId: string): string[] {
    if (!instanceId) return [];
    // Every id read BEFORE purge() empties the maps.
    const lost = new Set<string>();
    for (const caller of this.subscribers.get(instanceId)?.keys() ?? []) lost.add(caller);
    // The stopped session's OWN waits end here too, so it is reported alongside the
    // callers waiting on it — a stopped conductor needs the same "your callbacks are
    // gone" line as one that merely lost a worker.
    const lostFrom = [...this.subscribers]
      .filter(([, subs]) => subs.has(instanceId)).map(([target]) => target);
    const queued = this._deferredWakes.get(instanceId) ?? [];
    const runWakes = queued.filter(q => q.opts?.run);
    if (lostFrom.length || runWakes.length < queued.length) lost.add(instanceId);
    this.purge(instanceId, { release: false });
    if (runWakes.length) this._deferredWakes.set(instanceId, runWakes);
    for (const [callerInstanceId, queue] of [...this._deferredWakes]) {
      const kept = queue.filter(q => q.targetInstanceId !== instanceId);
      if (kept.length === queue.length) continue;
      if (kept.length) this._deferredWakes.set(callerInstanceId, kept);
      else this._deferredWakes.delete(callerInstanceId);
      lost.add(callerInstanceId);
    }
    for (const target of lostFrom) this.manager.emit('subscription_changed', { targetId: target });
    this.manager.emit('subscription_changed', { targetId: instanceId });
    return [...lost];
  }

  // Deliver every wake held back for this recipient, now that it has reached a
  // boundary. Returns, keeping the queue, while it has no process,
  // `deliveryWaits` or `replayPending` (a held wake follows the replayed
  // history) — the end of a replacement, respawn or replay flushes again, and
  // purge() drops the queue when the recipient leaves the registry — and while a
  // steer is still parked on it: that steer starts a turn in a microtask, and
  // delivering here would race a second prompt() into the same instant.
  _flushDeferredWakes(callerInstanceId: string): void {
    const pending = this._deferredWakes.get(callerInstanceId);
    if (!pending) return;
    const caller = this.manager.byId.get(callerInstanceId);
    if (!caller) {
      this._deferredWakes.delete(callerInstanceId);
      return;
    }
    if (!caller.proc || caller.transition.deliveryWaits || caller.replayPending || caller.steerPending) return;
    this._deferredWakes.delete(callerInstanceId);
    for (const p of pending) {
      // The worker may have gone busy again while the wake waited — say so
      // rather than let a "finished its turn" stub misreport it. A removed
      // worker may be live again under its sessionId.
      const sid = p.opts?.heldSessionId;
      const target = this.manager.byId.get(p.targetInstanceId) ?? (sid ? this.manager.liveForSession(sid) : null);
      const stale = target != null && target.status === 'turn';
      this.deliver(callerInstanceId, p.targetInstanceId, { ...p.opts, note: p.note, stale });
    }
  }

  // Must a background program's wake for this caller wait, where a worker's
  // would be dropped (a restart drain, a caller with no process) or sent into a
  // turn that loses it (one a renewal's `/clear` ends, one the overage lockout
  // stops)? Each reason's end flushes the queue: resume(), a respawn's
  // `prompts_unblocked`, Instance.openRenewal and flushHeldWakes
  // (src/instances/overageRouting.ts). False once the caller has left the registry.
  _runWakeWaits(caller: InstanceLike): boolean {
    if (this.manager.byId.get(caller.id) !== caller) return false;
    return this._suspended || !caller.proc || caller.transition.deliveryWaits
      || caller.transition.renewing || caller.overageLocked;
  }

  // Send one wake to a recipient, hold it (see `_deferredWakes`) or drop it. A
  // caller may ignore the outcome: every failed send is handled here, so the
  // promise does not reject.
  async deliver(callerInstanceId: string, targetInstanceId: string, opts?: DeliverOpts): Promise<DeliverOutcome> {
    const run = opts?.run;
    if (this._suspended && !run) return 'dropped';
    // A decline note belongs to the turn-end wake, so a message leaves it there.
    const takeNote = (): string | null => opts?.message === undefined
      ? this._takeDecline(targetInstanceId, callerInstanceId) : null;
    // Resolve the live caller instance directly by instanceId.
    const caller = this.manager.byId.get(callerInstanceId);
    const mustWait = (c: InstanceLike): boolean => run ? this._runWakeWaits(c) : c.transition.deliveryWaits;
    const waits = caller != null && mustWait(caller);
    const noteDropped = (): void => {
      if (isTurnReport(opts)) this._noteUnreported(targetInstanceId, callerInstanceId, opts?.outsidePrompts);
    };
    if (!caller || (!caller.proc && !waits)) {
      // Caller gone — drop silently, but consume its note: this wake is the one
      // that note was for, and nothing else will ever read it.
      takeNote();
      noteDropped();
      if (run) this.manager.backgroundRuns.close(targetInstanceId);
      return 'dropped';
    }
    // Boundary: the stub names the worker by sessionId and points at
    // get_recent_messages (sessionId-addressed), so translate the target's
    // CURRENT sessionId here (a /clear-rotated target resolves to its new id).
    const sessionId = opts?.exited?.sessionId
      ?? this.manager.byId.get(targetInstanceId)?.sessionId ?? opts?.heldSessionId ?? null;
    // A recipient that cannot take a message injected into a running turn gets
    // the wake HELD until its own next turn_end, never a block-edge stop: an
    // idle report is not urgent, and aborting a conductor mid-turn would sever
    // the orchestration it has in flight. One whose transition makes it wait (a
    // rewrite that makes prompt() refuse, or a respawn) is held the same way and
    // released by onPromptsUnblocked. The decline note is taken NOW,
    // synchronously, because it belongs to this wake (see noteRenewalDeclined).
    const hold = (note: string | null): 'held' => {
      const queue = this._deferredWakes.get(callerInstanceId) ?? [];
      queue.push({ targetInstanceId, opts: { ...opts, heldSessionId: sessionId }, note });
      this._deferredWakes.set(callerInstanceId, queue);
      return 'held';
    };
    const midTurnUnsteerable = (): boolean =>
      caller.status === 'turn' && caller.acceptsMidTurnSteering === false;
    if (waits || midTurnUnsteerable()) return hold(takeNote());
    const targetSessionId = sessionId ?? targetInstanceId;
    // The id the event-log wake signal names. Deliberately WITHOUT the instanceId
    // fallback above: an instanceId is not a public id, so a target whose
    // sessionId is not known is not reported at all.
    const wakeTarget = sessionId;
    // Whether to fold the worker's recent output into the stub is decided here,
    // synchronously, on the caller's status at delivery time. STALE, INTERRUPTED
    // and EXITED wakes keep the plain pointer stub: the body separator IS the
    // client's "this is the finished result" signal, so a busy worker's
    // mid-flight output or partial aborted output must not be folded in, and an
    // exit has no finished result. A message is not a report at all.
    const fold = opts?.message === undefined && !opts?.timedOut && !opts?.stale && !opts?.interrupted && !opts?.exited
      && caller.status !== 'turn';
    this._inFlight.set(callerInstanceId, (this._inFlight.get(callerInstanceId) ?? 0) + 1);
    // The run's record goes once its wake is sent or never will be — before
    // `finally` releases the in-flight count, so the caller counts as waiting
    // until then and _releaseHeld decides on the final state.
    const over = (outcome: 'sent' | 'dropped'): DeliverOutcome => {
      if (run) this.manager.backgroundRuns.close(targetInstanceId);
      if (outcome === 'dropped') noteDropped();
      return outcome;
    };
    const send = async (): Promise<DeliverOutcome> => {
      // Read-and-delete BEFORE any await: the expiry that recorded this note ran
      // synchronously in the dispatch that queued this microtask, and the note
      // belongs to exactly one wake. A deferred wake already took its note at
      // defer time and carries it in `opts`.
      const note = opts?.note ?? takeNote();
      let parked = false;
      try {
        // Asked again, for a caller that changed since the check above.
        if (run && mustWait(caller)) return hold(null);
        if (!caller.proc) return over('dropped');
        // The jobs live NOW, at build time — a deferred wake lists what is still
        // running when it finally goes out. A heartbeat carries none: the wake it
        // stands in for will list them.
        const jobsNote = opts?.timedOut ? null : backgroundJobsNote(targetSessionId,
          this.manager.byId.get(targetInstanceId)?.backgroundJobs ?? [], Date.now());
        const outsideNote = outsidePromptsNote(opts?.outsidePrompts ?? []);
        const stub = run
          ? buildRunWake({
              runId: targetInstanceId, title: run.title, outcome: runOutcomeOf(run),
              payloadText: flattenPayload({ runId: targetInstanceId, ...run.meta },
                [`--- result ---\n${run.result ?? ''}`, `--- logs ---\n${run.logs}`]),
            })
          : opts?.message !== undefined
          ? buildWakeMessage({
              targetSessionId, message: opts.message,
              turnOver: this.manager.byId.get(targetInstanceId)?.status !== 'turn',
            })
          : fold
          ? await this._buildFoldedStub(targetSessionId, note, jobsNote, outsideNote)
          : this._plainStub(targetSessionId, { ...opts, note, jobsNote, outsideNote });
        // Asked again: the recipient can have entered a turn since the check above.
        // Wakes flushed together are the usual case — the first one's prompt() is
        // in `turn` before the next one's microtask runs — so such a recipient gets
        // one per turn. Queued before `finally` releases the in-flight count.
        if (midTurnUnsteerable()) return hold(note);
        // `internal:true` — this is an orchestrator-injected wake, not a user
        // takeover, so it must NOT cancel a pending overage auto-resume armed on
        // the caller (an overage-stopped conductor still gets woken when its
        // worker finishes). `annotateIfMidTurn:false` — MID_TURN_NOTE says "the
        // user sent this message", which is wrong for an orchestrator wake; a
        // mid-turn wake is delivered live into the caller's running turn as a
        // clean steering stub (its WAKE_CALLBACK_MARKER still leads the echoed
        // text, so the UI renders the wake bubble unchanged).
        await caller.prompt(stub, [], { internal: true, annotateIfMidTurn: false });
        // Decided from the flag AFTER the send, not from the status read at
        // delivery time: an idle caller can have gone `turn` before this ran.
        // Written into a running turn, the CLI may still queue the message past
        // that turn's end, so the wait is not over until it is taken in.
        if (caller.queuedPromptPending) {
          const ids = this._parked.get(callerInstanceId) ?? [];
          ids.push(targetInstanceId);
          this._parked.set(callerInstanceId, ids);
          parked = true;
        }
        // Only a wake that reached the caller. The playbook gate logs it; this
        // module never imports the event log.
        if (wakeTarget && typeof caller.sessionId === 'string' && caller.sessionId) {
          this.manager.emit('wake_delivered', {
            callerSessionId: caller.sessionId, callerProject: caller.project,
            targetSessionId: wakeTarget, heartbeat: !!opts?.timedOut,
            ...(opts?.message !== undefined ? { message: true as const } : {}),
          });
        }
        return over('sent');
      } catch (err) {
        // A caller that has a process, or one on its way, is owed this wake — it
        // is the only report the conductor will get of that worker's turn — so it
        // goes back on the deferred queue, redelivered at the caller's next
        // boundary. Queued BEFORE finally releases the in-flight count, so isCaller never dips.
        const requeue = !!caller.proc || mustWait(caller);
        if (requeue) hold(note);
        caller._emitUi({
          kind: 'system', subtype: 'stderr',
          data: { line: `idle-callback delivery failed: ${(err as Error).message}${requeue ? ' — the wake will be redelivered' : ''}` },
        });
        return requeue ? 'held' : over('dropped');
      } finally {
        if (!parked) this._endInFlight(callerInstanceId, targetInstanceId);
      }
    };
    // A mid-turn caller receives the wake live (steering); an idle caller gets
    // it folded. Either way it goes out on the next microtask.
    return new Promise(resolve => queueMicrotask(() => resolve(send())));
  }

  // Release the parked in-flight wakes of `id` once the CLI has taken them in
  // (queuedPromptPending clear) or the instance is gone.
  _releaseParked(id: string): void {
    const ids = this._parked.get(id);
    if (!ids) return;
    if (this.manager.byId.get(id)?.queuedPromptPending) return;
    this._parked.delete(id);
    this._cancelParkBackstop(id);
    for (const target of ids) this._endInFlight(id, target);
  }

  // A parked caller just ended its turn: the queued wake's turn should start
  // shortly. If nothing releases the hold within PARKED_BACKSTOP_MS, release it.
  _armParkBackstop(id: string): void {
    if (!this._parked.has(id) || this._parkTimers.has(id)) return;
    this._parkTimers.set(id, this._setTimer(() => {
      this._parkTimers.delete(id);
      const ids = this._parked.get(id);
      if (!ids) return;
      this._parked.delete(id);
      this.manager.byId.get(id)?._emitUi({
        kind: 'system', subtype: 'stderr',
        data: { line: `idle-callback hold released by the backstop: the queued wake's turn did not start within ${PARKED_BACKSTOP_MS} ms` },
      });
      for (const target of ids) this._endInFlight(id, target);
    }, PARKED_BACKSTOP_MS));
  }

  _cancelParkBackstop(id: string): void {
    const h = this._parkTimers.get(id);
    if (h === undefined) return;
    this._parkTimers.delete(id);
    this._clearTimer(h);
  }

  // Something that held the caller's wakes may have ended (a rewrite, a fork, a
  // respawn or a replay): deliver them if it can take them now.
  onPromptsUnblocked(callerInstanceId: string): void {
    this._flushDeferredWakes(callerInstanceId);
    this._reportUnreported(callerInstanceId);
  }

  // One in-flight wake ended. If that leaves the caller with nothing armed,
  // deferred or in flight, announce it: an abandoned delivery leaves the caller
  // idle and nothing else would say so. A wake the caller is still owed is put on
  // _deferredWakes before this runs, so the caller still counts. An ended wait
  // may release wakes the caller was holding; a sent one has already put the
  // caller into a turn, which makes the release a no-op.
  _endInFlight(callerInstanceId: string, targetInstanceId: string): void {
    const n = (this._inFlight.get(callerInstanceId) ?? 0) - 1;
    if (n > 0) this._inFlight.set(callerInstanceId, n);
    else this._inFlight.delete(callerInstanceId);
    if (!this.isCaller(callerInstanceId)) this.manager.emit('subscription_changed', { targetId: targetInstanceId });
    this._releaseHeld(callerInstanceId);
  }

  // Re-decide whether x is still holding, delivering nothing either way — for a
  // wait that ended where no release may be sent (the overage sever). A marker
  // left on an x with no waits would read as "held, nothing outstanding" to
  // x's owner's decision, though x still owes that owner its armed wake.
  _redecideHold(x: string): void {
    if (!this._holding.has(x)) return;
    const ti = this.manager.byId.get(x);
    if (!ti || !this._holds(ti)) this._holding.delete(x);
  }

  // The plain pointer stub. Tagged with the wake marker but no WAKE_BODY_SEP, so
  // the conductor UI renders it as a wake bubble with no fold.
  _plainStub(targetSessionId: string, opts?: DeliverOpts): string {
    // EXITED must never say "did NOT finish": that phrase is the heartbeat's, which
    // a conductor reads as "still running".
    const exited = opts?.exited;
    const summary = exited
      ? `Worker \`${targetSessionId}\` EXITED on its own mid-turn (`
        + (exited.signal ? `signal ${exited.signal}` : `exit code ${exited.code}`)
        + `) — it is no longer running. `
        + `\`mcp__code-conductor__describe_session({sessionId:"${targetSessionId}"})\` shows the cause.`
      : opts?.interrupted
      ? `Worker \`${targetSessionId}\` was INTERRUPTED — its turn was force-aborted, so it did ` +
        `NOT finish and whatever it produced is PARTIAL; work in progress was discarded. ` +
        `Call \`mcp__code-conductor__get_recent_messages({sessionId:"${targetSessionId}"})\` ` +
        `to see how far it got, then re-drive it or escalate — do not treat this as a result.`
      : opts?.timedOut
      ? `Worker \`${targetSessionId}\` did NOT finish — timed out after ${humanizeDuration(opts.timeoutMs ?? 0)}; ` +
        `it may still be busy or stuck. ` +
        `Call \`mcp__code-conductor__get_recent_messages({sessionId:"${targetSessionId}"})\` ` +
        `to check its current state, then decide whether to wait, ` +
        `call interrupt_turn, or escalate.`
      : `Worker \`${targetSessionId}\` finished its turn. ` +
        `Call \`mcp__code-conductor__get_recent_messages({sessionId:"${targetSessionId}"})\` ` +
        `to inspect the result.`;
    const prefix = [opts?.note, opts?.stale ? STALE_WAKE_NOTE : null].filter(Boolean).join(' ');
    const reported = prefix ? `${prefix} ${summary}` : summary;
    // The outside-prompts notice opens the whole summary, ahead of any decline or stale note.
    const text = opts?.outsideNote ? `${opts.outsideNote}\n${reported}` : reported;
    return markPlainStub(opts?.jobsNote ? `${text}\n${opts.jobsNote}` : text);
  }

  // The folded stub. It reuses buildRecentMessages, so its selection and bonding
  // are those of a default get_recent_messages call, but not that call's
  // result-budget fit (see getRecentMessages). Falls back to the plain stub on a
  // soft refusal (e.g. the worker has gone).
  async _buildFoldedStub(
    targetSessionId: string, note: string | null = null, jobsNote: string | null = null,
    outsideNote: string | null = null,
  ): Promise<string> {
    const r = await buildRecentMessages({ sessionId: targetSessionId }, { instances: this.manager });
    if ('soft' in r) return this._plainStub(targetSessionId, { note, jobsNote, outsideNote });
    return buildWakeStub({ targetSessionId, payloadText: flattenPayload(r.meta, r.bodies), note, jobsNote, outsideNote });
  }

  // Does this target have at least one ARMED wake on it — i.e. is someone due a
  // report when its running turn ends.
  hasArmedWake(instanceId: string): boolean {
    const subs = this.subscribers.get(instanceId);
    return subs != null && subs.size > 0;
  }

  // Is `callerInstanceId` waiting on `targetInstanceId` right now — either still
  // ARMED, or armed at the turn_end being dispatched (this hub's listener runs
  // FIRST, so by the time the renew controller expires a request the delivered
  // wake is already out of `subscribers`; `_justConsumed` is that record).
  // Keep both: on most `turn_end`s the second covers the first, but only the
  // first is true for a turn a commanded stop interrupted, which _onTurnEnd does
  // not mark, and for a direct `noteRenewalDeclined` call outside a dispatch
  // (only tests make one).
  _isWaitingOn(targetInstanceId: string, callerInstanceId: string): boolean {
    return (this.subscribers.get(targetInstanceId)?.has(callerInstanceId) ?? false)
      || (this._justConsumed.get(targetInstanceId)?.has(callerInstanceId) ?? false);
  }

  _addOutsidePrompts(targetInstanceId: string, prompts: OutsidePrompt[]): void {
    if (!prompts.length) return;
    this._outsidePrompts.set(targetInstanceId, [...this._outsidePrompts.get(targetInstanceId) ?? [], ...prompts]);
  }

  // Read AND delete a target's pending outside prompts — they belong to the wake
  // being delivered now. Null when there are none.
  _takeOutsidePrompts(targetInstanceId: string): OutsidePrompt[] | null {
    const prompts = this._outsidePrompts.get(targetInstanceId) ?? null;
    this._outsidePrompts.delete(targetInstanceId);
    return prompts;
  }

  // The outside prompts the caller's next wakes about the target will report,
  // without taking them, oldest first — for a conductor send that lands before
  // those wakes (send_prompt & co.): those already taken into a wake held for the
  // mid-turn caller (_deferredWakes, queued in order), then the target's pending
  // ones. A held wake for another caller is not this caller's to report.
  peekOutsidePrompts(targetInstanceId: string, callerInstanceId: string | null): OutsidePrompt[] {
    const held = (callerInstanceId ? this._deferredWakes.get(callerInstanceId) ?? [] : [])
      .filter(p => p.targetInstanceId === targetInstanceId)
      .flatMap(p => p.opts?.outsidePrompts ?? []);
    return [...held, ...this._outsidePrompts.get(targetInstanceId) ?? []];
  }

  // Read AND delete the note for one caller/target pair: a note belongs to
  // exactly ONE wake. Every path that ends a caller's wait calls this (purge of
  // the target drops all its notes at once instead), so a recorded note can never
  // linger and mis-report on a later, unrelated wake.
  _takeDecline(targetInstanceId: string, callerInstanceId: string): string | null {
    const notes = this._pendingDeclines.get(targetInstanceId);
    if (!notes) return null;
    const note = notes.get(callerInstanceId) ?? null;
    notes.delete(callerInstanceId);
    if (notes.size === 0) this._pendingDeclines.delete(targetInstanceId);
    return note;
  }

  // Whether instanceId, as a *caller* (conductor), is still owed a wake: one is
  // ARMED (a heartbeat reports without consuming it), or between its consume and
  // the CLI taking it in (`_inFlight`, `_parked`), or held for it
  // (`_deferredWakes`), or owed by a background program. Surfaced as
  // `awaitingWake`: a conductor must not read as finished while a wake is still to
  // be delivered. A wake kept for a dead conductor counts too, until it is
  // delivered or purged.
  isCaller(instanceId: string): boolean {
    if (this.manager.backgroundRuns.owes(instanceId)) return true;
    if (this._inFlight.has(instanceId) || this._deferredWakes.get(instanceId)?.length) return true;
    for (const callers of this.subscribers.values()) {
      if (callers.has(instanceId)) return true;
    }
    return false;
  }

  // The sessionIds of every target callerInstanceId OWNS. Owned rather than
  // currently armed, deliberately: an idle target normally has nothing armed,
  // which would gut `renew_session`'s "never orphan a worker" safety net
  // (src/sessionRenew.ts) precisely in the case it exists for.
  ownedWakeTargetsOf(callerInstanceId: string): string[] {
    const out: string[] = [];
    for (const targetId of this.manager.byId.keys()) {
      if (targetId === callerInstanceId) continue;
      if (!this.ownersOf(targetId).includes(callerInstanceId)) continue;
      out.push(this.manager.byId.get(targetId)?.sessionId ?? targetId);
    }
    return out;
  }
}
