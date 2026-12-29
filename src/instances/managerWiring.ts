// The listeners InstanceManager attaches to each Instance it creates: they
// forward the instance's events onto the manager's stream and drive the idle
// hub, overage routing, auto-resume, retirement and pristine bookkeeping. Runs
// as the manager (`this: InstanceManager`) and stays synchronous: the create
// path relies on nothing between `new Instance(...)` and the resume reclaim
// awaiting.
import type { Instance, InstanceManager } from '../instances.ts';
import type { Actor, ExitCause, InstanceSummary, LaunchCause } from '../instanceTypes.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import type { ContextChip } from '../../shared/wireRows.ts';

export function wireInstance(this: InstanceManager, inst: Instance, id: string): void {
  inst.on('event', (ev: UiEvent, replayed?: boolean, pullOnly?: boolean) =>
    this.emit('event', { id, ev, replayed: replayed === true, pullOnly: pullOnly === true }));
  // Raw CLI stdout for the headless stream (src/headless/stream.ts). Runs for
  // every line; without a manager listener it builds no payload and emits nothing.
  inst.on('stdout_line', (line: string) => {
    if (this.listenerCount('stdout_line') === 0) return;
    this.emit('stdout_line', { instance: inst, line });
  });
  // The Instance signals (rather than self-handles) an overage trip — central
  // routing lives on the manager where the idle-wake graph is reachable.
  inst.on('overage', (info: { resetsAt: number | null }) => this._handleOverageTrip(inst, info));
  // The resume claim is the manager's; the session's transition asks for it.
  inst._resumeClaimed = (sessionId) => this._resumingPublicIds.has(sessionId);
  // Live GLOBAL-overage gate, injected as a small callback (not a manager ref).
  // active ⇒ this session must queue every non-internal send. SAFETY RAIL: only
  // engages when the window is active in stop-resume mode AND there is a valid
  // FUTURE resetsAt with an armed clear timer — a queued send bypasses the
  // manual-resume clear path, so a missing/past/NaN resetsAt must mean
  // active:false (sends flow normally) or every session would lock out forever.
  inst._overageGate = () => {
    const resetsAt = this._overageResetsAt;
    const atMs = Number(resetsAt) * 1000;
    // `_inUsageWindowFlow(inst)` keeps a ROOT-exempt (e.g. ollama-only tree)
    // session out of the gate: its sends flow normally AND its summary reports
    // overageActive:false, so no overage/queued badge shows (summary() derives
    // overageActive/overageResetsAt from this same gate).
    const active = this._overageActive && this._overageResumeMode &&
      Number.isFinite(atMs) && atMs > Date.now() && this._inUsageWindowFlow(inst);
    return { active, resetsAt: active ? resetsAt : null };
  };
  // A queued-only (idle/new) session signals it needs a resume deadline armed
  // immediately — it has no mid-turn→idle transition for the status handler to
  // arm on.
  inst.on('overage_queued', (info: { resetsAt: number | null }) => this._armResumeNow(inst, info?.resetsAt));
  // A turn began on this session — arm the idle wake for each of its owners.
  // Emitted from _setStatus's into-`turn` branch, so it covers prompted and
  // unprompted turns alike. See src/idleSubscriptions.ts.
  //
  // The overage guard runs AFTER onTurnStart, deliberately: onTurnStart owns the
  // survived-a-wake / consumeTurnForceAborted bookkeeping, and severing before it
  // would make `survived` read false and change the abort qualifier's lifetime.
  inst.on('turn_start', ({ actor: turnActor }: { actor: Actor }) => {
    this._idleHub.onTurnStart(inst.id);
    this._guardOverageTurnStart(inst);
    if (inst.sessionId) this.emit('turn_started', { sessionId: inst.sessionId, conducted: inst.conducted, project: inst.project, actor: turnActor });
  });
  inst.on('prompts_unblocked', () => this._idleHub.onPromptsUnblocked(inst.id));
  inst.on('replay_ended', () => this._idleHub.onPromptsUnblocked(inst.id));
  // Read by the restart drain (src/resumeRestart.ts).
  inst.on('transition_settled', () => {
    // A relaunch that ended with no process is the caller's end; its exit was
    // expected at the time. A renewal can end inside one still under way.
    if (!inst.proc && !inst.transition.comingBack) this.backgroundRuns.callerEnded(inst.id);
    this.emit('transition_settled');
  });
  inst.on('turn_ended', ({ stopReason }: { stopReason?: string }) => {
    if (inst.sessionId) {
      this.emit('turn_ended', { sessionId: inst.sessionId, conducted: inst.conducted, project: inst.project, ...(stopReason !== undefined ? { stopReason } : {}) });
    }
  });
  // spawn() is replacing the process, which ends any pause the old one held.
  inst.on('overage_pause_replaced', () => this._cancelAutoResume(inst.id));
  // A user/MCP-driven turn cancels any pending overage auto-resume. If the
  // turn is a manual takeover of an overage-stopped session, it also clears
  // the global overage flag so the stop can trip again. Capture the flag
  // BEFORE cancel (which resets it). Orchestrator-injected prompts
  // (`internal` — e.g. the idle-wake stub) skip this: they must not discard a
  // pending resume armed for an overage-stopped session. The auto-resume's own
  // fire is `internal:true` too and tears its deadline down by calling cancel()
  // directly (src/overageResume.ts → run()).
  inst.on('user_prompt', (meta: { internal: boolean }) => {
    if (meta?.internal) return;
    const wasOverageStopped = inst.autoStoppedForOverage;
    this._cancelAutoResume(inst.id);
    if (wasOverageStopped && this._overageActive) this._clearOverage();
  });
  inst.on('status', (summary: InstanceSummary) => {
    this.emit('status', summary);
    // Overage auto-resume: arm the per-session timer on the idle transition
    // that follows a `stop-resume` soft-interrupt (the session stays alive;
    // we never reach 'exited'). Guarded so it arms exactly once.
    if (inst.autoStoppedForOverage && summary.status === 'idle' && inst.proc &&
        !this._autoResumeTimers.has(inst.id)) {
      this._armAutoResume(inst);
    }
    // Stopped mid-turn and dead before idle: no deadline was ever armed, so nothing else ends this pause.
    if (inst.persistent && !inst.proc && !inst.transition.dropWaits &&
        inst.autoStoppedForOverage && inst.autoResumeAt === null) {
      this._cancelAutoResume(inst.id);
    }
    // A normal session is disposable: its exit archives it (the jsonl is retained
    // and stays resumable), so drop it from byId, or the sidebar piles up dim ghost
    // rows the user would have to delete by hand. `inst.persistent` is read at
    // event time, so a session made persistent via /persist survives this path.
    // A rewind's kill-then-respawn passes through this same transition: without
    // the `dropWaits` guard the instance would vanish from byId before the respawn
    // lands. See SessionTransition's `dropWaits` for how it differs from the
    // `exitIgnored` that gates the archive.
    if (!inst.persistent && !inst.proc && !inst.transition.dropWaits &&
        (summary.status === 'exited' || summary.status === 'crashed') &&
        this.byId.has(id)) {
      this._forget(inst);
      this.emit('list_changed');
    }
  });
  inst.on('exit_archive', (archive: Promise<void>) => {
    this._exitArchives.add(archive);
    void archive.then(() => { this._exitArchives.delete(archive); });
  });
  // Every exit of this instance's process, from Instance._handleExit BEFORE its
  // status transition — and so before the exit drop above, which is the point:
  // the cause has to outlive the instance, and the purge would clear the armed
  // wakes without waking anyone. A null cause (a commanded exit) clears the
  // entry, so an earlier crash's cause can never describe a later death. No
  // wake inside a relaunch, whose own turn or rotation still owes it; a
  // confirmed switch that then ends with no process sends it (`exit_wake`).
  const wakeExited = (cause: ExitCause): void => {
    this._idleHub.onTargetExit(inst.id, { sessionId: inst.sessionId, code: cause.code, signal: cause.signal });
  };
  inst.on('exit_wake', wakeExited);
  inst.on('exit_cause', (cause: ExitCause | null) => {
    if (inst.sessionId) this._noteExitCause(inst.sessionId, cause);
    if (cause && !inst.transition.deathExpected) wakeExited(cause);
    // Commanded or not: a program must not outlive the session it acts for.
    if (!inst.transition.deathExpected) this.backgroundRuns.callerEnded(inst.id);
    // After the EXITED wake: purging first would let the hub consume it as a finished turn.
    this._sessionRenew.purge(inst.id);
  });
  inst.on('snapshot_reset', (snap: { id: string }) => this.emit('snapshot_reset', snap));
  inst.on('turn_marks', () => this.emit('turn_marks', { id }));
  inst.on('chip', (chip: ContextChip | null) => this.emit('chip', { id, chip }));
  // The event log's lifecycle feed (src/mcp/sessionRecorder.ts), relayed with
  // the session's public id and the facts that scope it.
  inst.on('launch', (l: { event: 'start' | 'resume'; cause?: LaunchCause; actor: Actor }) => {
    if (inst.sessionId) {
      this.emit('session_launched', {
        sessionId: inst.sessionId, conducted: inst.conducted, project: inst.project, playbookEnforcement: inst.playbookEnforcement, ...l,
      });
    }
  });
  inst.on('session_exited', (x: { status: 'exited' | 'crashed'; actor: Actor }) => {
    if (inst.sessionId) this.emit('session_exited', { sessionId: inst.sessionId, conducted: inst.conducted, project: inst.project, ...x });
  });
  inst.on('enforcement_changed', (c: { to: string; actor: Actor }) => {
    if (inst.sessionId) this.emit('enforcement_changed', { sessionId: inst.sessionId, project: inst.project, ...c });
  });
  // The first prompt ends the pristine state: forget the tracker entry and relist
  // (a hidden pristine conductor becomes listed).
  inst.on('pristine_ended', () => {
    this.pristine.forget(id);
    this.emit('list_changed');
  });
}
