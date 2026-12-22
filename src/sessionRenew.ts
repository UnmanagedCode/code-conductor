// Managed session renewal — the `renew_session` MCP tool. An agent calls
// `renew_session` on its OWN session with a self-authored handoff summary;
// code-conductor then drives a server-side `/clear` on that session at the
// caller's next turn_end. `/clear` rotates the CLI's sessionId to a fresh UUID
// IN PLACE (same OS process/pid, non-destructive to the old jsonl), clearing
// the accumulated conversation (a compaction primitive under the hood). The
// freshly-cleared session is then seeded with the summary — plus a
// server-generated mechanical state block, see buildStateBlock() below — as
// its first user turn, so work continues from a compact context.
//
// Keyed by instanceId (NOT sessionId): the whole point is that the sessionId
// rotates mid-operation, so only the stable instanceId (the `byId` key, which
// `/clear` leaves untouched) can track the caller across the rotation. The
// other internal side structures (idle-wake graph, overage timers) are
// likewise instanceId-keyed, so the rotation needs no migration at all.
//
// One pending renewal per instance. State machine, driven by the manager's
// `event` stream:
//   requested → a CONDUCTOR asked this worker to renew itself (the targeted
//              `renew_session` form). Holds the conductor's `followUp` for
//              exactly one turn: the worker's own renew_session self-call
//              consumes it (arm() folds the followUp in), and the worker's
//              turn_end expires it — which IS the decline signal, reported to
//              the waiting conductor via noteRenewalDeclined.  → armed | gone
//   armed    → the caller's turn_end (the turn the tool was called in): drive
//              `/clear`, remember the pre-clear sessionId.            → clearing
//   clearing → a turn_end where inst.backingSessionId has rotated off the pre-clear id
//              (i.e. `/clear`'s own turn_end, after its system/init): inject the
//              seed and finish. A turn_end that has NOT
//              rotated (e.g. a user turn the CLI had queued mid-turn and ran
//              before `/clear` took effect) is ignored, so an intervening turn
//              can never make us reseed into the wrong session.

import type { InstanceLike, InstanceManagerLike } from './instanceTypes.ts';
import { buildRenewSeed, RENEW_SUMMARY_SECTIONS, MECHANICAL_STATE_HEADER } from '../shared/renewSeed.ts';
import { RENEW_REQUEST_LEAD } from '../shared/injectedTurns.ts';
import { errMsg } from '../shared/basics.ts';

// The tool's MCP name (src/mcp/tools.ts registers it under this).
export const RENEW_SESSION_TOOL = 'renew_session';

// Defensive ceiling: if `/clear` never rotates the session (the real CLI always
// does — this only guards a wedged/hung subprocess), abandon the pending
// renewal rather than leaving the instance stuck in `clearing` forever.
const CLEAR_ROTATE_TIMEOUT_MS = Number(process.env.ORCH_RENEW_CLEAR_TIMEOUT_MS) || 60_000;

// Re-kicks of the rotation's durable lineage write after the first flush failed,
// on top of that first attempt (so the worst case is 1 + this flushes). NO sleep
// between them, which is what bounds WHICH failures this can recover — see the
// retry loop in _onClearingTurnEnd.
export const LINEAGE_RETRY_ATTEMPTS = 2;

export interface RenewalOpts {
  summary?: string;
  // The conductor's POST-renewal directive, carried by a `requested` entry and
  // folded in by arm() when the worker self-calls. Fenced into the seed under its
  // own marker, distinct from the summary section: the summary is the worker's
  // memory, this is the conductor's next task.
  followUp?: string | null;
  stateBlock?: string | null;
}

interface PendingRenewal {
  state: 'requested' | 'armed' | 'clearing';
  opts: RenewalOpts;
  // `requested` only: the sessionId of the conductor that asked. The decline is
  // reported to THAT conductor and no other — with two conductors watching one
  // worker, a target-keyed note would reach whichever woke first, which for the
  // one that never asked is a report about a request it did not make.
  requestedBy: string | null;
  oldSid: string | null;
  timerId: NodeJS.Timeout | null;
}

// The manager's event stream entry for this instance (instances.ts calls
// _sessionRenew.onEvent({ id, ev }) on every instance event).
interface ManagerEvent {
  id: string;
  ev: { kind?: string; subtype?: string } | null;
}

// The summary structure the worker is asked for. ONE home, two consumers: the
// `summary` argument description in src/mcp/tools.ts (a worker renewing on its
// own initiative reads it there) and buildRenewRequest below (a worker answering
// a conductor's request reads it in the prompt). The heading titles themselves
// are owned by RENEW_SUMMARY_SECTIONS (../shared/renewSeed.ts), which the client
// reads back to split the rendered summary into labelled sections.
const S = RENEW_SUMMARY_SECTIONS;
export const RENEW_SUMMARY_TEMPLATE =
  'Structure it under these headings: '
  + `\`## ${S.roster}\` — per still-running worker: sessionId, project/worktree, task, state, `
  + `agreed sentinel, next action. `
  + `\`## ${S.completed}\` — one line per landed job: outcome + pointers to where details live `
  + `(merge sha, worktree name, worker sessionId — transcripts and diffs remain recoverable from `
  + `these). `
  + `\`## ${S.userContext}\` — stated preferences, decisions made, pending promises. `
  + 'Write it as a note to your future self: everything not captured here is lost when the context '
  + 'clears.';

// The turn-A prompt for a conductor-REQUESTED renewal. The conductor triggers and
// guides; the worker authors and may refuse — so this asks, states the decline
// path, and carries the conductor's pre-directive under its own fence.
export function buildRenewRequest({ directive }: { directive?: string | null } = {}): string {
  const parts = [
    RENEW_REQUEST_LEAD,
    'DECLINE if you are mid-operation or holding state only you can land — an unfinished rebase, '
    + 'uncommitted work, a running check whose result nobody else has. Say so and end this turn '
    + 'WITHOUT calling renew_session; nothing is cleared.',
    'Otherwise write your handoff summary, call renew_session({summary}) with it, and do nothing '
    + 'else this turn.',
  ];
  if (directive && String(directive).trim()) {
    parts.push('--- YOUR CONDUCTOR\'S DIRECTIVE FOR THIS SUMMARY ---\n' + String(directive).trim());
  }
  parts.push(RENEW_SUMMARY_TEMPLATE);
  return parts.join('\n\n');
}

// The states in which work is in flight that a rotation would strand, or `null`
// when the instance is genuinely free. Named so the caller can say WHICH:
//   • 'overage-queue'    — a user turn parked waiting for the rate-limit window to
//     reset (server-visible `_overageQueue`, surfaced as queuedCount). Clearing now
//     would lose it and reseed against a still-throttled account; and `prompt()`
//     takes the queue branch, so nothing opens a turn at all.
//   • 'subagents'        — background subagents still running.
//   • 'task-notification'— a re-invocation turn is already OWED (see
//     Instance._taskNotificationPending): the CLI will open it to deliver a
//     notification, and it ends before any turn a new prompt would get.
// TWO consumers, one predicate: the controller defers the `/clear` on it, and the
// MCP request path refuses a target on it — a conductor's request needs a turn of
// its OWN, and none of these states gives it one promptly. An owed re-invocation
// turn ends before it and expires the request; an overage-parked send opens no turn
// at all. With live subagents it is a POLICY, not a hazard: an armed renewal behind
// them fires fine (that is what _onArmedDrain exists for), but the conductor's
// prescribed trigger is its own idle wake, which is gated on that same
// background work — so reaching this refusal means it asked without waiting for the
// wake, and the honest answer is to wait for it. A subset copy of this predicate in
// either place is the drift the extraction prevents.
export function renewalDeferredBy(inst: Pick<InstanceLike, '_overageQueue' | 'activeAgentTaskCount' | 'taskNotificationPending'>): 'overage-queue' | 'subagents' | 'task-notification' | null {
  if ((inst._overageQueue?.length ?? 0) > 0) return 'overage-queue';
  if (inst.activeAgentTaskCount > 0) return 'subagents';
  if (inst.taskNotificationPending) return 'task-notification';
  return null;
}

// The server-generated mechanical state block — a safety net for a degraded or
// incomplete self-authored summary. Enumerates, from live manager state, every
// instance the caller spawned (Instance.callerInstanceId, the same tracking
// `conductedSubtreeOf`/the sub-agent panel use) that is still live, plus the
// caller's own owned wake targets. If the summary's roster and this
// block disagree, this block wins for EXISTENCE (a worker it lists is really
// still live) while the summary wins for INTENT (task, state, next action) —
// so a worker the summary omitted is never silently orphaned.
function buildStateBlock(manager: InstanceManagerLike, callerInstanceId: string): string {
  const workers = manager.liveOwnedBy(callerInstanceId);
  const subs = manager.ownedWakeTargetsOf(callerInstanceId);
  const lines = [
    MECHANICAL_STATE_HEADER,
    'Live instances you spawned:',
  ];
  lines.push(workers.length
    ? workers.map((w) => `  - sessionId=${w.sessionId} project=${w.project} `
        + `worktree=${w.worktree ?? '(none)'} status=${w.status}`).join('\n')
    : '  (none)');
  lines.push('Workers you own (their next turn wakes you):');
  lines.push(subs.length ? subs.map((s) => `  - ${s}`).join('\n') : '  (none)');
  return lines.join('\n');
}

// A process that is gone, or being stopped on purpose, has no finished turn to report.
function staysUp(inst: InstanceLike): boolean { return inst.proc != null && !inst._killing; }

// A turn is under way or on its way, so its end is what wakes the owners: a wake
// sent now would report the session finished while it is not.
function turnComing(inst: InstanceLike): boolean {
  return inst.status === 'turn' || inst.promptPreparing || renewalDeferredBy(inst) !== null;
}

export class SessionRenewController {
  private readonly manager: InstanceManagerLike;
  // instanceId → { state:'requested'|'armed'|'clearing', opts, oldSid, timerId }
  private readonly pending = new Map<string, PendingRenewal>();

  constructor(manager: InstanceManagerLike) {
    this.manager = manager;
  }

  // Register a conductor's REQUEST that this worker renew itself. Deliberately
  // does NOT open the rotation window (beginRotation/beginRenewal stay in arm()):
  // a request may be declined, and with the window closed that decline rides the
  // worker's ordinary, undeferred turn_end back to the waiting conductor.
  //
  // Overwrites an existing request (the same idempotency arm() has for a second
  // call in one turn) but never an armed/clearing renewal — the MCP handler's
  // renewalPending interlock makes that unreachable, and this asserts it by
  // leaving the live renewal alone rather than clobbering it.
  request(instanceId: string, { followUp = null, requestedBy = null }: { followUp?: string | null; requestedBy?: string | null } = {}): { requested: boolean; rerequested: boolean } {
    const existing = this.pending.get(instanceId);
    if (existing && existing.state !== 'requested') return { requested: false, rerequested: false };
    this.pending.set(instanceId, {
      state: 'requested', opts: { followUp }, requestedBy, oldSid: null, timerId: null,
    });
    return { requested: true, rerequested: !!existing };
  }

  // Drop an unconsumed request WITHOUT recording a decline: used when the prompt
  // that would have carried the request never went out, so the caller already has
  // the error in hand and there is nothing to report on a later wake.
  dropRequest(instanceId: string): void {
    if (this.pending.get(instanceId)?.state === 'requested') this.pending.delete(instanceId);
  }

  // Arm (or re-arm) a renewal for an instance. Idempotent: re-arming while
  // already pending just refreshes opts (a second renew_session call in the
  // same turn), it never starts a second `/clear`.
  arm(instanceId: string, opts: RenewalOpts = {}): { armed: true; rearmed: boolean } {
    // Open the rotation window HERE — mid-turn, when the tool is called — not at
    // the clear. The idle hub's listener runs before this controller's, so a
    // window opened any later would already have let the ARMED turn_end consume a
    // waiting conductor's wake a turn early. beginRotation is idempotent for
    // the same mechanism, so a re-arm does not restart it.
    const armed = this.manager.byId.get(instanceId);
    armed?.beginRotation('renew');
    // The WIDER window, held until the reseed lands. beginRotation's closes at the
    // `/clear`'s turn_end so the idle hub can deliver; this one has to outlive that,
    // or a prune/rewind slipping into the gap makes the reseed 409 and the handoff
    // summary is lost. See Instance._renewing.
    armed?.beginRenewal();
    const existing = this.pending.get(instanceId);
    if (existing) {
      // The conductor's followUp is carried onto the refreshed opts: it belongs to
      // the conductor, so a second self-call refining the summary must not drop it.
      existing.opts = { ...opts, followUp: opts.followUp ?? existing.opts.followUp ?? null };
      // Consuming a pending REQUEST is the transition this whole path exists for,
      // not a re-arm — nothing was armed before it. (A `clearing` entry keeps its
      // state: the machine is already past the point a re-arm could change.)
      if (existing.state === 'requested') { existing.state = 'armed'; return { armed: true, rearmed: false }; }
      return { armed: true, rearmed: true };
    }
    this.pending.set(instanceId, { state: 'armed', opts, requestedBy: null, oldSid: null, timerId: null });
    return { armed: true, rearmed: false };
  }

  onEvent({ id, ev }: ManagerEvent): void {
    // The SECOND fire trigger for an armed renewal, mirroring the idle hub's
    // task-drain path exactly (IdleSubscriptionHub._onTaskEvent): the defer gate
    // below only re-fires on a turn_end, so a background task finishing while the
    // worker is ALREADY idle — with no re-invocation turn ever coming — would
    // strand the armed renewal until the rotate watchdog, and a conductor waiting
    // on it would be told a healthy worker "did NOT finish".
    //
    // Exactly these two subtypes, NOT "any event while idle": arming happens
    // mid-turn in production, but tests arm out-of-band while the worker is idle
    // and then drive the turn_end with send_prompt — a broader trigger would
    // `/clear` before that prompt and break the go1 < /clear < seed ordering.
    // No settle window either: the hub's exists to avoid waking one turn EARLY,
    // while the only risk here is a re-invocation turn opening concurrently, in
    // which case the CLI processes the queued `/clear` after it and `clearing`
    // still reseeds correctly — later than ideal, never wrong.
    if (ev?.kind === 'system' && (ev.subtype === 'task_updated' || ev.subtype === 'task_notification')) {
      const p = this.pending.get(id);
      if (p?.state === 'armed') this._onArmedDrain(id, p);
      return;
    }
    if (ev?.kind !== 'turn_end') return;
    const p = this.pending.get(id);
    if (!p) return;
    // A request lives exactly one turn. Expiry is SYNCHRONOUS inside this
    // dispatch so the decline note is recorded before the idle hub's already-
    // queued delivery microtask reads it — see noteRenewalDeclined.
    if (p.state === 'requested') this._expireRequest(id, p);
    else if (p.state === 'armed') this._onArmedTurnEnd(id, p);
    // Async since the reseed now waits on the durable lineage write. Deliberately
    // not awaited: onEvent is driven from the manager's synchronous event stream.
    // It handles its own failures (see the renew_error emissions), so the catch is
    // only a backstop against an unhandled rejection.
    else if (p.state === 'clearing') void this._onClearingTurnEnd(id, p).catch(() => {});
  }

  // The worker ended the turn the request opened without calling renew_session.
  // That IS the decline — it may be mid-rebase or holding uncommitted state, and
  // only it knows "not now" is the right answer — so drop the request and tell the
  // hub, which reports it on the conductor's wake.
  private _expireRequest(id: string, p: PendingRenewal): void {
    this.pending.delete(id);
    this.manager.noteRenewalDeclined(id, p.requestedBy);
  }

  private _onArmedTurnEnd(id: string, p: PendingRenewal): void {
    const inst = this.manager.byId.get(id);
    if (!inst || !inst.proc) { this._clear(id); return; }
    // Stay armed while there is queued or background work the rotation would
    // strand: a later turn_end (or the drain trigger above) fires the renewal.
    if (this._deferred(inst)) return;
    this._fireClear(id, p, inst);
  }

  // A terminal task event on an armed instance. Fires only from the fully-drained
  // IDLE state — the case no turn_end will ever follow.
  private _onArmedDrain(id: string, p: PendingRenewal): void {
    const inst = this.manager.byId.get(id);
    if (!inst || !inst.proc) return;
    if (inst.status !== 'idle' || this._deferred(inst)) return;
    this._fireClear(id, p, inst);
  }

  private _deferred(inst: InstanceLike): boolean {
    return renewalDeferredBy(inst) !== null;
  }

  // Send the `/clear` and move to `clearing`. ONE implementation, two triggers
  // (the armed turn_end and the drained-idle task event).
  private _fireClear(id: string, p: PendingRenewal, inst: InstanceLike): void {
    p.oldSid = inst.backingSessionId;
    p.state = 'clearing';
    p.timerId = setTimeout(() => {
      if (this.pending.get(id) === p) this._clear(id);
    }, CLEAR_ROTATE_TIMEOUT_MS);
    p.timerId.unref?.();
    try { inst.clearContext(); }
    catch { this._clear(id); }
  }

  private async _onClearingTurnEnd(id: string, p: PendingRenewal): Promise<void> {
    const inst = this.manager.byId.get(id);
    if (!inst || !inst.proc) { this._clear(id); return; }
    // The process that ran the `/clear`: the only one the reseed may go to.
    const proc = inst.proc;
    // Only `/clear`'s own turn_end rotates the BACKING id (the public id is
    // pinned for life). Ignore any intervening turn_end that has NOT rotated (a
    // mid-turn-queued user turn the CLI ran before `/clear` took effect) —
    // reseeding then would land in the old id.
    if (!inst.backingSessionId || inst.backingSessionId === p.oldSid) return;
    // No side-structure migration is needed across the rotation: the
    // idle-wake graph and overage timers are keyed by the stable
    // instanceId, which `/clear` preserves. The Instance itself already followed
    // the backing-id rotation via its system/init handler.
    // The mechanical state block is built HERE — at reseed time, not arm time —
    // since live instances/subscriptions can change in the window between the
    // tool call and the actual clear firing.
    const stateBlock = buildStateBlock(this.manager, id);
    const seed = buildRenewSeed({ ...p.opts, stateBlock });
    // One-shot: settle state — and CLOSE the rotation window — before the reseed
    // turn opens, so the hub stops deferring and the reseed's turn_end is what
    // delivers the wake. comesUpIdle:false: that turn follows by construction.
    this._clear(id, { ok: true });
    // Nothing to carry: session facts are keyed by the public id, and the
    // rotation write kicked in system/init already archived the pre-clear
    // segment and passed persistent to the new one.
    // Wait for the rotation to be DURABLE before the reseed opens a turn against
    // the new backing id. The write was kicked in the system/init handler (the
    // earliest possible moment), so this normally resolves instantly. On failure
    // the rotation is live in memory but absent from disk — recovery would resolve
    // the public id to the pre-clear transcript and orphan everything the renewed
    // session goes on to write — so RETRY it a bounded number of times, then say
    // so loudly if it still failed, and RESEED ANYWAY either way: the clear
    // already happened irreversibly and the summary is the only thing that can
    // save the session. Failure-visible, not abort.
    //
    // The retry is a re-kick, not a re-implementation: `recordRotation` is
    // idempotent, so `retryRotationWrite()` either lands the missing segment or
    // no-ops on one already written. `renew_error` fires ONCE, carrying the LAST
    // error, and only after every attempt failed.
    //
    // WHAT THIS CAN ACTUALLY RECOVER, and it is exactly one thing: a CROSS-PROCESS
    // LOCK-CONTENTION throw. A failed attempt has already spent its whole ~10s
    // `withLock` backoff window (src/storeLock.ts) waiting out the contender, so a
    // fresh attempt is a genuine second chance if that contender released late.
    // Everything else is NOT recoverable here and will exhaust every attempt and
    // reach the terminal `renew_error` below: `retryRotationWrite()` is
    // synchronous and the re-kicked `recordRotation` reaches `loadStrict` on the
    // next microtask, so a deterministic store error (EISDIR, EPERM, ENOSPC,
    // corrupt JSON) re-throws the same error milliseconds later — there is no
    // interval in which it could clear. That is the bound; the no-sleep choice is
    // what sets it, and adding a sleep would be a different design, not a tweak.
    let lineageErr: unknown = null;
    for (let attempt = 0; attempt <= LINEAGE_RETRY_ATTEMPTS; attempt++) {
      if (attempt > 0) inst.retryRotationWrite();
      try {
        await inst.flushLineage();
        lineageErr = null;
        break;
      } catch (err) {
        lineageErr = err;
      }
    }
    if (lineageErr !== null) {
      inst._emitUi({
        kind: 'system', subtype: 'renew_error',
        data: {
          stage: 'lineage',
          message: `session lineage write failed: ${errMsg(lineageErr)} — the rotation is in memory `
            + 'but not on disk, so a restart before the next rotation would resume the pre-clear '
            + 'transcript and orphan this session\'s new turns',
        },
      });
    }
    // Seed the cleared session as its first user turn. internal:true so it does
    // not trip the overage resume-cancel path (the send itself is not throttled).
    // A failure here leaves the context cleared with NO summary delivered — the
    // worst outcome in the whole flow, so it must never be swallowed.
    try {
      // A conductor's followUp makes the seed carry the conductor's next task, so
      // it is authored `conductor` — and its turn is the requesting conductor's
      // (`actor`); a self-renewal's seed has no author and is the system's.
      const followUpBy = p.opts.followUp && p.requestedBy ? p.requestedBy : null;
      // A session stopped on purpose must not start working by itself. With no
      // process at all, prompt() refuses on its own.
      if (inst.proc && inst.proc !== proc) throw new Error('the session was stopped and started again while the handoff waited');
      await inst.prompt(seed, [], {
        internal: true, author: p.opts.followUp ? 'conductor' : undefined,
        ...(followUpBy ? { actor: { type: 'conductor', sessionId: followUpBy } } : {}),
      });
    } catch (err) {
      inst._emitUi({
        kind: 'system', subtype: 'renew_error',
        data: {
          stage: 'reseed',
          message: `renewal reseed failed: ${errMsg(err)} — the context was cleared but the `
            + 'handoff summary was not delivered',
        },
      });
      // `renew_error` is a UI event on the WORKER's stream — it reaches a human
      // watching that session and nothing else. A conductor that owns this worker
      // is still waiting for the reseed turn that endRotation promised, and that
      // turn is never coming, so without this it is told a healthy worker "did NOT
      // finish" every heartbeat, forever. Wake it now, by the
      // same rule every abandonment path already follows: only while the process
      // stays up — and only if no other turn is coming, which a replacement
      // process may already have been given.
      if (staysUp(inst) && !turnComing(inst)) inst.signalRotationTurnLost('renew');
    } finally {
      // Release the wider window LAST — after the reseed has either landed or
      // failed. Skipped when a NEW renewal has been armed since (arm() re-sets the
      // flag), so this cannot clear a successor's window.
      if (!this.pending.has(id)) inst.endRenewal();
    }
  }

  // Settle the pending renewal AND close the rotation window. `ok` distinguishes
  // the success path (called just before the reseed) from every abandonment path —
  // a dead proc at either turn_end, the clearContext throw, the rotate timeout, and
  // purge().
  //
  // `comesUpIdle` follows from that, and this is why every abandonment path has to
  // reach here: on SUCCESS a reseed turn follows by construction, so the wake point
  // is that turn's turn_end (comesUpIdle:false). On ABANDONMENT no turn is coming at
  // all — the renewal simply did not happen — so while the process stays up the
  // completion event is the only wake point there will ever be. Skipping it would
  // leave a waiting conductor deferred and the heartbeat told it the worker "did
  // NOT finish" instead. A process gone or being stopped announces none.
  //
  // Only arm() opens the windows, so a `requested` entry (or none) closes nothing:
  // a window open then is someone else's.
  private _clear(id: string, { ok = false }: { ok?: boolean } = {}): void {
    const p = this.pending.get(id);
    if (p?.timerId) clearTimeout(p.timerId);
    this.pending.delete(id);
    if (!p || p.state === 'requested') return;
    const inst = this.manager.byId.get(id);
    inst?.endRotation({ ok, comesUpIdle: !ok && staysUp(inst) });
    // ABANDONMENT closes the renewal window too: no reseed is coming, so there is
    // nothing left to protect. On the SUCCESS path it deliberately stays open —
    // _onClearingTurnEnd releases it once the reseed has settled.
    if (!ok) inst?.endRenewal();
  }

  // Drop a pending renewal (called on instance removal and on every process exit).
  purge(instanceId: string): void { this._clear(instanceId); }
}
