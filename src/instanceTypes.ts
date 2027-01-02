// Shared structural contract for the Instance / InstanceManager shapes.
//
// Type-only module — zero runtime exports. The collaborators that receive an
// instance/manager as an injected parameter import these types via
// `import type`, which `verbatimModuleSyntax` fully erases, so this file adds
// no runtime import edge and can never create a cycle.
//
// src/instances.ts's classes `implements` these interfaces, so the shapes have
// exactly ONE home: a member added here without a matching implementation, or
// implemented with an incompatible type, is a compile error at the class.

import type { RenewalHold, TransitionQuestions } from './sessionTransition.ts';
import type { UiEvent, PromptAuthor } from '../shared/uiEvent.ts';
import type { WidgetReply } from '../shared/widget.ts';
import type { TaskRecord } from './taskReconstruct.ts';
import type { TranscriptPlacement } from './projects.ts';
import type { WorktreeMeta } from './worktrees.ts';
import type { PlaybookEnforcement } from './playbooks.ts';
import type { SessionRedirect } from './systems/toolRedirect.ts';
import type { TurnMarks } from './sessionStore.ts';
import type { BackgroundJob } from './backgroundJobs.ts';
import type { Response } from 'express';
import type { ContextChipSlot } from './contextChip.ts';
import type { ContextChip } from '../shared/wireRows.ts';
import type { LineageSource } from './lineagePager.ts';
import type { HumanPromptQuote, OutsidePromptFields } from './promptAuthor.ts';
import type { PristineTracker } from './pristine.ts';
import type { Actor, ResumeCause } from './eventLog.ts';
import type { NotifyResult } from './idleSubscriptions.ts';
import type { BackgroundRuns } from './codeMode/backgroundRuns.ts';
import type { RunAgents } from './codeMode/runAgents.ts';
import type { InstanceSummary, InstanceListRow, ModelSwitchState } from '../shared/wireRows.ts';
import type { ResetSnapshotPayload } from '../shared/wsFrames.ts';
import type { Usage } from '../shared/usage.ts';
import type { Submission } from './submittedOutput.ts';
import type { JsonSchema } from './headless/structured.ts';

export type { Actor, ResumeCause };
export type { InstanceSummary, ModelSwitchState };
// Why a launch is announced the way it is: a ResumeCause on a relaunch, `fork`
// on a fork's first launch (src/eventLog.ts → `session` rows).
export type LaunchCause = ResumeCause | 'fork';

// One backing segment's claim on the ring's seq space: ring content with
// `_seq >= startSeq` (and below the next seam's `startSeq`) belongs to backing
// jsonl `segmentId`. See EventLog.seams in src/instances.ts.
export interface RingSeam {
  segmentId: string;
  startSeq: number;
}

// Why a session's CLI exited ON ITS OWN — any exit no kill was commanded for.
// Recorded by Instance._handleExit; `stderrTail` is the end of that launch's
// stderr (bounded — see EXIT_STDERR_TAIL_* in src/instances.ts), null when it
// wrote none.
export interface ExitCause {
  code: number | null;
  signal: string | null;
  stderrTail: string | null;
}

// InstanceManager.create()/_doCreate() input — the REST/MCP spawn surface, and
// the argument list Instance.forkAtUserMessage() hands back for its respawn.
// `tier`/`role` resolve the default effort only (never stored); `backend` is
// the registry id (explicit wins; a resume without one recovers the session store's).
export interface CreateInstanceInput {
  // Optional on the type only so `create(opts = {})` compiles; _doCreate
  // validates it (throws 400 'project required') and every caller passes it.
  project?: string;
  resume?: string;
  mode?: string | null;
  effort?: string | null;
  tier?: string;
  role?: string;
  thinking?: string | null;
  model?: string | null;
  contextWindowTokens?: number | null;
  backend?: string | null;
  worktree?: string | boolean | null;
  // Both apply only to `worktree: true` (creating a fresh worktree) and are
  // refused otherwise — see _doCreate. baseWorktree bases the new worktree on
  // another worktree of the project instead of its root; name is slugified into
  // the new worktree's branch + directory name.
  baseWorktree?: string;
  name?: string;
  persistent?: boolean;
  // Only a fresh `.conduct` normal spawn from New conductor (src/pristine.ts).
  pristine?: boolean;
  conducted?: boolean;
  debug?: boolean;
  autoApprovePlan?: boolean;
  playbookEnforcement?: PlaybookEnforcement;
  callerInstanceId?: string | null;
  // The background program starting this worker with `cc.agent` (Instance.runId).
  runId?: string | null;
  // The session submits its result against this (Instance.submission).
  outputSchema?: JsonSchema;
  prefill?: string;
  // Who asked for this create (the event log's `session` row actor; default
  // system) and why its launch happens, when not a plain spawn or resume.
  actor?: Actor;
  launchCause?: 'restore' | 'fork';
}

export interface InstanceLike {
  readonly id: string;
  // The PERMANENT public id (what summary() emits and every surface reports).
  readonly sessionId: string | null;
  // The CLI's rotating session_id — names the transcript file, feeds `--resume`.
  // Only transcript/launch consumers may read this; see src/instances.ts.
  readonly backingSessionId: string | null;
  readonly model: string | null;
  readonly backend: string;
  readonly effort: string | null;
  readonly callerInstanceId: string | null;
  // The background program that started this worker with `cc.agent`, else null.
  readonly runId: string | null;
  // The result of a session started with an output schema, else null.
  readonly submission: Submission | null;
  // The public sessionId of the conductor that spawned, adopted or resumed this session.
  readonly parentSessionId: string | null;
  // The public sessionId of the run root this conducted session is attributed to.
  readonly rootSessionId: string | null;
  readonly cwd: string;
  // WHERE THIS SESSION'S TRANSCRIPT LIVES — the cwd plus the machine coordinate
  // that tells two remotes at one absolute path apart. Frozen at create; every
  // transcript read/write for this instance resolves through it rather than
  // re-deriving from `cwd`, which alone cannot name a directory.
  readonly transcriptPlace: TranscriptPlacement;
  readonly _userEchoCount: number;
  readonly proc: unknown;
  // Set while a commanded stop of this process is under way, until the next spawn.
  readonly _killing: boolean;
  // The pid of the CLI process the launcher spawned (sudo's under the FUSE
  // wrap), or null where there is none (an in-process test launcher).
  readonly pid?: number | null;
  // The FUSE-union session of a worker on a non-local project; null otherwise.
  readonly _fuse?: unknown;
  // Overage auto-resume state — mutated by OverageResumeController (and the
  // status handler in instances.ts), so these are deliberately non-readonly.
  autoResumeAt: number | null;
  autoStoppedForOverage: boolean;
  _overageWasStopped: boolean;
  // The overage stop found this session already idle — the third resume-preamble
  // selector (see overageResumeKind).
  _overageWasIdleParked: boolean;
  // Set for the duration of the auto-resume's own send, exempting exactly that turn
  // from the overage turn-start guard.
  _overageResumeFiring: boolean;
  // Two independent facts a stopped conductor's resume prompt carries (see
  // buildConductorResumePreamble): a pending idle callback was severed, and/or a
  // worker of its was stopped un-armed.
  _overageDroppedCallbacks: boolean;
  _overageUnarmedWorkers: boolean;
  // Set on a WORKER the stop left un-armed: it must not queue sends behind a resume
  // it will never get. `overageSendRefused` is the one test of that — prompt()
  // throws on it, the MCP handlers soft-refuse OVERAGE_STOPPED_UNARMED.
  _overageStoppedUnarmed: boolean;
  readonly overageSendRefused: boolean;
  // Whether the overage lockout holds this session now (Instance.overageLocked).
  readonly overageLocked: boolean;
  _overageHandled: boolean;
  _overageResetsAt: number | null;
  _overageQueue: unknown[];
  readonly activeAgentTaskCount: number;
  readonly backgroundJobs: BackgroundJob[];
  readonly taskNotificationPending: boolean;
  // True while a prompt written into a running turn may still be queued in the
  // CLI (not yet folded at a tool round-trip nor started as its own turn).
  readonly queuedPromptPending: boolean;
  readonly promptPreparing: boolean;
  // True when the current idle window contains non-task-lifecycle activity —
  // read by IdleSubscriptionHub to refuse arming an idle task-drain settle.
  readonly idleWindowDirty: boolean;
  readonly project: string;
  readonly status: string;
  readonly mode: string;
  readonly autoApprovePlan: boolean;
  readonly playbookEnforcement: PlaybookEnforcement;
  readonly interrupting: boolean;
  // The CURRENT/just-ended turn was force-aborted. Read by IdleSubscriptionHub on
  // every wake-consuming path so an owner hears "interrupted", not "finished", no
  // matter which path resolves the wake. See src/instances.ts.
  readonly turnForceAborted: boolean;
  // Counts the turns begun, so one turn is told from the next.
  readonly _turnStarts: number;
  // Read-and-clear of the above; the hub calls it at a turn start that no armed
  // wake survived into, i.e. when the qualifier can no longer describe anything.
  consumeTurnForceAborted(): boolean;
  readonly liveThinkingTokens: number | null;
  readonly lastContextUsage: Usage | null;
  readonly ring: { trimmedBefore: number; nextSeq: number; readonly seams: readonly RingSeam[] };
  snapshotTail(): UiEvent[];
  ringSnapshot(): Array<UiEvent & { _seq: number }>;
  reconstructActiveTasks(beforeSeq: number): Promise<TaskRecord[]>;
  consumePrefill(): string | null;
  clearContext(): void;
  // What this session is going through (src/sessionTransition.ts).
  readonly transition: TransitionQuestions;
  // Set when a commanded stop interrupted a busy turn: that turn's turn_end is
  // not a turn finishing.
  readonly _stopInterruptedTurn: boolean;
  // A renewal's hold (src/sessionRenew.ts).
  openRenewal(): RenewalHold;
  // The renewal's `/clear` is done (`ok`) or abandoned: announce it.
  renewalSettled(ok: boolean, comesUpIdle: boolean): void;
  signalRotationTurnLost(reason: 'renew' | 'prune'): void;
  // Await this instance's durable session-lineage writes, rethrowing the first
  // failure since the last flush (see src/instances.ts). SessionRenewController
  // waits on this before reseeding a rotated session.
  flushLineage(): Promise<void>;
  // Re-kick the current rotation's durable lineage write (idempotent). Paired
  // with flushLineage for the bounded retry SessionRenewController runs when the
  // first flush failed.
  retryRotationWrite(): void;
  summary(): InstanceSummary;
  _emitUi(ev: UiEvent): void;
  prompt(text: string, attachments?: unknown[], opts?: { annotateIfMidTurn?: boolean; internal?: boolean; midTurnNote?: string; author?: PromptAuthor; actor?: Actor; widgetReplies?: WidgetReply[] }): Promise<unknown>;
  // False when this session's model cannot take a message injected into a running
  // turn; such a send is routed through queueSteerAfterStop instead (a block-edge
  // stop, then a fresh turn). `steerPending` is true while one is parked — read by
  // IdleSubscriptionHub's defer gate. See src/instances.ts.
  readonly acceptsMidTurnSteering: boolean;
  readonly steerPending: boolean;
  // True while the current launch's history replay runs — read by
  // IdleSubscriptionHub's flush.
  readonly replayPending: boolean;
  readonly needsPostStopSteer: boolean;
  queueSteerAfterStop(text: string, opts?: { attachments?: unknown[]; author?: PromptAuthor; actor?: Actor; widgetReplies?: WidgetReply[] }): Promise<void>;
  readonly stopRequestedThisTurn: boolean;
  promptOrQueueSteer(text: string, attachments?: unknown[], opts?: { author?: PromptAuthor; actor?: Actor; widgetReplies?: WidgetReply[] }): Promise<void>;
  setMode(mode: string): Promise<unknown>;
  restoreMode(mode: string): Promise<void>;
  // The WS "Change model" dispatcher: live for Claude→Claude, a restart onto
  // the target backend for every other pair.
  switchModel(opts: { model: string; backend: string; effort: string | null }): Promise<{ restart: boolean }>;
  // Synchronous on purpose: `/effort` is a CLI-LOCAL slash command written to
  // stdin, so there is no control_response to await. See src/instances.ts.
  setEffort(effort: string): string;
  interrupt(opts?: { force?: boolean; deadlineMs?: number }): Promise<unknown>;
  kill(opts?: { graceMs?: number; actor?: Actor }): Promise<unknown>;
  setAutoApprovePlan(enabled: boolean): void;
  setPlaybookEnforcement(mode: PlaybookEnforcement, opts?: { actor?: Actor }): void;
  // Orchestrator surfaces beyond the core lifecycle: the worktree the session
  // is attached to (MCP handlers, src/mcp/handlers.ts), making a session persistent
  // (REST POST /api/instances/:id/persist, src/routes/instances.ts), and the
  // EventEmitter 'event' channel (UI events) alongside 'status'.
  readonly worktree: WorktreeMeta | null;
  makePersistent(): Promise<InstanceSummary>;
  on(event: 'event', cb: (ev: UiEvent | null, replayed?: boolean, pullOnly?: boolean) => void): void;
  off(event: 'event', cb: (ev: UiEvent | null, replayed?: boolean, pullOnly?: boolean) => void): void;
  // Resume-restart reads/writes (src/resumeRestart.ts). `firstPrompt` is the
  // session's first-prompt line, read + written on the restored instance.
  readonly conducted: boolean;
  readonly persistent: boolean;
  // A New-conductor session with no prompt yet, and the draft it was listed under.
  readonly pristine: boolean;
  readonly draftTitle: string | null;
  firstPrompt: string | null;
  // Accepts null (clears the title) — the routes title endpoint stores
  // `setSessionTitle(...)`'s result, which is null when the title is cleared.
  setTitle(title: string | null): void;
  // Merge stored turn marks (src/sessionViewed.ts after POST .../viewed);
  // emits `turn_marks`, never `status`.
  setTurnMarks(m: TurnMarks): void;
  // MCP handler surface: queues a tool-result nudge for this session's call
  // `toolUseId`, taken by that call's PostToolUse hook (src/toolResultNudges.ts).
  queueToolNudge(toolUseId: string, text: string): void;
  // Route surface: the three destructive session rewrites and debug mutation
  // (src/routes/instances.ts) and the hook-callback envelope
  // (src/routes/instanceHooks.ts).
  readonly debug: boolean;
  readonly debugDir: string | null;
  // `userMessageIndex` is the bubble's live ordinal, `expectedText` its text.
  rewindToUserMessage(userMessageIndex: number, expectedText: string): Promise<{ droppedText: string }>;
  // Fork at the Nth user prompt, leaving THIS session intact. Owns the whole
  // guard→claim→read→release sequence plus the derivation of its respawn
  // argument list; the caller only makes the create() call — see src/instances.ts.
  forkAtUserMessage(userMessageIndex: number, expectedText: string): Promise<{
    newSessionId: string;
    droppedText: string;
    createArgs: CreateInstanceInput;
  }>;
  // Fork the whole transcript (between turns only), leaving THIS session intact.
  forkAtTip(): Promise<{ newSessionId: string; createArgs: CreateInstanceInput }>;
  // `label` is a renewal divider's segmentId (src/renewalBoundary.ts). Undo the
  // latest renewal (idle only), or fork from before any renewal (mid-turn too).
  rewindAcrossRenewal(label: string): Promise<{ droppedText: null }>;
  forkAtRenewal(label: string): Promise<{ newSessionId: string; createArgs: CreateInstanceInput }>;
  pruneSession(input?: { cutTurnIndex?: unknown; keepLatestTurns?: unknown; pruneThinking?: unknown; inputMode?: unknown }): Promise<Record<string, unknown>>;
  enableDebug(): { ok: boolean; alreadyOn?: boolean; debugDir?: string | null; reason?: string };
  handleHookCallback(envelope: unknown, res: Response): void;
  // This session's redirection to a remote system, or null for a project on
  // cc's own machine. Read by the bash-forward route, which is the server side
  // of a redirected Bash.
  _redirect: SessionRedirect | null;
  emit(event: 'status', summary: InstanceSummary): void;
  on(event: 'status', cb: (s: InstanceSummary) => void): void;
  off(event: 'status', cb: (s: InstanceSummary) => void): void;
  // The pending context chip (src/contextChip.ts).
  readonly contextChip: ContextChipSlot;
}

export interface AdoptRefusal {
  ok: false;
  code: 'INVALID_ADOPT_TARGET' | 'SESSION_HAS_CONDUCTOR';
  sessionId: string;
  reason: string;
}
// `adopted` is false for a session that was the caller's own worker already.
export type AdoptResult = { sessionId: string; adopted: boolean } | AdoptRefusal;

// One session spawned (transitively) under a root, as the resume manifest
// carries it — see InstanceManager.conductedSubtreeOf.
export interface SubtreeRow {
  project: string;
  sessionId: string;
  worktreeName: string | null;
  parentSessionId: string | null;
}

// IdleSubscriptionHub.deliver() -> the playbook gate: a wake stub reached `callerSessionId`
// about `targetSessionId`. `heartbeat` is a "did NOT finish" timeout wake; `message`
// is the target's own message, not a report about it.
export interface WakeDelivered {
  callerSessionId: string;
  callerProject: string;
  targetSessionId: string;
  heartbeat: boolean;
  message?: true;
}

// The manager's relays of an Instance's lifecycle, consumed by the event-log
// recorder (src/mcp/sessionRecorder.ts). Each names the session by its public id
// and carries `conducted`/`project`, which decide the recorder's scope.
interface SessionEventBase { sessionId: string; conducted: boolean; project: string }
// Every announced launch: `start` mints the session (or is a fork's first),
// `resume` re-enters it — see Instance.launch().
export interface SessionLaunched extends SessionEventBase {
  event: 'start' | 'resume';
  cause?: LaunchCause;
  actor: Actor;
  // The instance's enforcement level as it launches (a conductor's birth row).
  playbookEnforcement: PlaybookEnforcement;
}
// Once per announced launch, on its alive→dead edge (Instance._setStatus).
export interface SessionExited extends SessionEventBase { status: 'exited' | 'crashed'; actor: Actor }
export interface TurnStarted extends SessionEventBase { actor: Actor }
// An outer turn ending on its own (a turn the process died in has none).
export interface TurnEnded extends SessionEventBase { stopReason?: string }
export interface EnforcementChanged { sessionId: string; project: string; to: string; actor: Actor }

// One raw CLI stdout line, as the manager relays it (`stdout_line`).
export interface StdoutLine { instance: InstanceLike; line: string }

export interface InstanceManagerLike {
  byId: ReadonlyMap<string, InstanceLike>;
  get(id: string): InstanceLike | undefined;
  // The live instance's pager, else a dropped instance's frozen one
  // (src/retiredPagers.ts). Read-only event routes only.
  pagerFor(id: string): LineageSource & { readonly id: string } | undefined;
  // Both session lookups return null (not undefined) on a miss — the impl's
  // `find(...) ?? null` shape, pinned by tests.
  anyForSession(sessionId: string): InstanceLike | null;
  // The caller segment of an `/mcp/<sessionId>` URL: the id when it is the exact
  // public sessionId of a live session, else null.
  liveCallerForPublicId(id: string): string | null;
  emit(event: 'status', summary: InstanceSummary): void;
  // IdleSubscriptionHub notifies watchers of graph changes; the server listens
  // for it to re-render the watcher count. Emitted with no payload shape beyond
  // the target id.
  emit(event: 'subscription_changed', arg: { targetId: string }): void;
  // The playbook gate emits this after a `call` row with `bind`/`move`
  // has folded into its projection, so a refresh it triggers can never read a
  // stale stage. wsHub turns it into the same `instances` hint a status flip
  // does.
  emit(event: 'playbook_changed', arg: { sessionId: string }): void;
  // An instance's turn marks changed (Instance.setTurnMarks); wsHub turns it
  // into the `instances` hint alone.
  emit(event: 'turn_marks', arg: { id: string }): void;
  // An instance's context chip changed (Instance.contextChip); wsHub sends it as a `chip` frame.
  emit(event: 'chip', arg: { id: string; chip: ContextChip | null }): void;
  // Emitted by IdleSubscriptionHub.deliver(); consumed by the playbook gate.
  emit(event: 'wake_delivered', arg: WakeDelivered): void;
  // The manager's lifecycle relays — see SessionLaunched and its siblings.
  emit(event: 'session_launched', arg: SessionLaunched): void;
  emit(event: 'session_exited', arg: SessionExited): void;
  emit(event: 'turn_started', arg: TurnStarted): void;
  emit(event: 'turn_ended', arg: TurnEnded): void;
  emit(event: 'enforcement_changed', arg: EnforcementChanged): void;
  // Every CLI stdout line as {instance, line}; emitted only while the manager has a listener (the headless stream).
  emit(event: 'stdout_line', arg: StdoutLine): void;
  _overageResumeMode: boolean;
  _overageResetsAt: number | null;
  _maybeReleaseOverageLock(): void;
  // The background run_code programs of every session here.
  backgroundRuns: BackgroundRuns;
  // The workers those programs start with `cc.agent`.
  runAgents: RunAgents;
  liveOwnedBy(conductorId: string): Array<{
    sessionId: string | null;
    project: string;
    worktree: string | null;
    status: string;
  }>;
  ownedWakeTargetsOf(instanceId: string): string[];
  // A conductor-requested renewal expired unconsumed — the worker declined.
  // Recorded for the REQUESTING conductor's wake stub (`requestedBy` is its
  // sessionId), and called synchronously from SessionRenewController's turn_end
  // handling (src/idleSubscriptions.ts documents why synchronously).
  noteRenewalDeclined(targetInstanceId: string, requestedBy: string | null): void;
  // The user's and plugins' prompts the caller's next wakes about the target will
  // report (its held deferred wakes, then the target's pending list), quoted — the
  // conductor sends' `humanPrompts` / `pluginPrompts` result fields.
  pendingOutsidePrompts(instanceId: string, callerInstanceId?: string | null, quote?: HumanPromptQuote | null): OutsidePromptFields;
  // `replayed`: jsonl history (kept out of the wake hubs); `pullOnly`: kept off
  // every socket (wsHub) — see Instance._emitUi.
  on(event: 'event', cb: (arg: { id: string; ev: UiEvent; replayed?: boolean; pullOnly?: boolean }) => void): void;
  on(event: 'status', cb: (summary: InstanceSummary) => void): void;
  on(event: 'list_changed' | 'subscription_changed' | 'playbook_changed' | 'turn_marks' | 'transition_settled', cb: () => void): void;
  on(event: 'snapshot_reset', cb: (snap: ResetSnapshotPayload) => void): void;
  on(event: 'chip', cb: (arg: { id: string; chip: ContextChip | null }) => void): void;
  on(event: 'wake_delivered', cb: (arg: WakeDelivered) => void): void;
  on(event: 'session_launched', cb: (arg: SessionLaunched) => void): void;
  on(event: 'session_exited', cb: (arg: SessionExited) => void): void;
  on(event: 'turn_started', cb: (arg: TurnStarted) => void): void;
  on(event: 'turn_ended', cb: (arg: TurnEnded) => void): void;
  on(event: 'enforcement_changed', cb: (arg: EnforcementChanged) => void): void;
  on(event: 'stdout_line', cb: (arg: StdoutLine) => void): void;
  off(event: 'status', cb: (summary: InstanceSummary) => void): void;
  off(event: 'list_changed' | 'subscription_changed' | 'transition_settled', cb: () => void): void;
  off(event: 'turn_started', cb: (arg: TurnStarted) => void): void;
  off(event: 'stdout_line', cb: (arg: StdoutLine) => void): void;
  // Resume-restart surface (src/resumeRestart.ts).
  conductedSubtreeOf(rootId: string): SubtreeRow[];
  isIdleCaller(instanceId: string): boolean;
  // The headless completion predicate (src/headless/runner.ts).
  isTreeQuiescent(rootId: string): boolean;
  // Is `inst` in the root's run tree (the tree isTreeQuiescent judges)? The headless stream's membership test.
  inRunTree(rootId: string, inst: InstanceLike): boolean;
  suspendWakes(): void;
  resumeWakes(): void;
  shutdownForResumeSync(opts?: { stopSurvivors?: boolean }): void;
  refuseCreates(refusal: { code: string; message: string }): void;
  create(input: CreateInstanceInput): Promise<InstanceLike>;
  _inUsageWindowFlow(inst: InstanceLike): boolean;
  _armRestoredAutoResume(inst: InstanceLike, fireAtMs: number): void;
  // MCP handler surface (src/mcp/handlers.ts).
  sessionIdsForProject(project: string): string[];
  liveCountForProject(project: string): number;
  // MCP transport surface (src/mcp/server.ts): the sessionId-prefix resolvers.
  // The `resume` one adds the lineage store to the candidate set and answers TWO
  // ids — see InstanceManager.resolveResumeRef for why one is not enough.
  resolveSessionRef(input: string): { sessionId: string } | { ambiguous: string[]; tooShort: boolean } | null;
  resolveResumeRef(input: string): Promise<{ handle: string; resume: string } | { ambiguous: string[]; tooShort: boolean } | null>;
  list(): Array<InstanceListRow>;
  // list() minus the hidden pristine conductors: what a list payload serves.
  listVisible(): Array<InstanceListRow>;
  // Presence frames (src/wsHub.ts) and the pristine lookup (src/routes/instances.ts).
  pristine: PristineTracker;
  pristineFor(sessionId: string): InstanceLike | null;
  liveForSession(sessionId: string): InstanceLike | null;
  // See InstanceManager.adoptSession.
  adoptSession(inst: InstanceLike, caller: InstanceLike): Promise<AdoptResult>;
  // See InstanceManager.adoptOwnedResume.
  adoptOwnedResume(resume: string, callerInstanceId: string): InstanceLike | null;
  // The last spontaneous exit of a session by its exact PUBLIC id, or null. In
  // memory only; cleared by a commanded exit and by a successful resume.
  exitCauseFor(sessionId: string): ExitCause | null;
  // THE liveness authority for a public sessionId — see src/instances.ts. Every
  // consumer of worker liveness (playbook policy, MCP read surfaces) reads this,
  // never an event-log-side mirror.
  isSessionLive(sessionId: string): boolean;
  remove(id: string, opts?: { actor?: Actor }): Promise<unknown>;
  respawn(id: string, opts?: { actor?: Actor }): Promise<InstanceLike>;
  // Is `sessionId` below `ownerId` in the spawn tree? See InstanceManager.isBelow.
  isBelow(sessionId: string, ownerId: string): boolean;
  // Both answer whether the caller owns the target (src/idleSubscriptions.ts).
  noteDispatch(callerSessionId: string, targetSessionId: string, timeoutMs?: number): boolean;
  setIdleTimeout(callerSessionId: string, targetSessionId: string, timeoutMs: number): { armed: boolean; owned: boolean };
  notifyOwners(senderSessionId: string, message: string): Promise<NotifyResult>;
  disarmIdleSilently(callerSessionId: string, targetInstanceId: string): void;
  armSessionRenew(instanceId: string, opts: { summary: string; followUp?: string | null }): void;
  requestSessionRenew(instanceId: string, opts: { followUp?: string | null; requestedBy?: string | null }): { requested: boolean; rerequested: boolean };
  dropSessionRenewRequest(instanceId: string): void;
  idsForWorktree(project: string, worktreeName: string): string[];
  // Route surface: normalSessionIdsForPlace (src/routes/projects.ts,
  // src/routes/projectSessions.ts); liveBackingIdsForPlace is read by the MCP side
  // (src/mcp/handlers.ts) only.
  normalSessionIdsForPlace(place: TranscriptPlacement): Set<string>;
  liveBackingIdsForPlace(place: TranscriptPlacement): Set<string>;
  // idsForSession: src/routes/projectSessions.ts and src/routes/sessions.ts (the
  // title and viewed routes); sessionIdsForWorktree: src/routes/projectSessions.ts;
  // removeAllForProject: src/routes/projects.ts.
  idsForSession(sessionId: string): string[];
  sessionIdsForWorktree(project: string, worktreeName: string): string[];
  removeAllForProject(projectName: string, opts?: { actor?: Actor }): Promise<number>;
  reevaluateOverageResumes(): void;
  syncOveragePolicy(): void;
  syncIdleRenewNudge(): void;
  forceUsageTick(): Promise<unknown>;
}
