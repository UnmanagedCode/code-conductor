// MCP tool handlers. Thin shells over the orchestrator's existing modules
// (InstanceManager, projects.ts, worktrees.ts) — never duplicate business
// logic, never self-HTTP. Each handler receives (args, { instances }).

import path from 'node:path';
import { getShellEnvBundlePath, bundleShellKind } from '../claudeShellEnv.ts';
import {
  listProjects as fsListProjects,
  listSessionsForCwdWithCounts,
  sessionRowForCwd,
  summarizeSessions,
  createProject as fsCreateProject,
  adoptProject as fsAdoptProject,
  setProjectRemote as fsSetProjectRemote,
  getProject,
  findSessionLocation,
  findOrphanedTranscript,
  resolveToBackingId,
  summarizeWorkspaces,
  addWorkspace as fsAddWorkspace,
  removeWorkspace as fsRemoveWorkspace,
  renameWorkspace as fsRenameWorkspace,
  setProjectWorkspace as fsSetProjectWorkspace,
  tryResolveProject,
  placeOf,
  projectRootPlace,
  orchStoreRoot,
  type TranscriptPlacement,
} from '../projects.ts';
import { CONDUCT_PROJECT_NAME } from '../conduct.ts';
import { capabilityRefusal, capabilitySoftRefusal, remotePlacementRefused } from '../capabilities.ts';
import { hostPlatform, type PlatformCapabilities } from '../platform/index.ts';
import {
  isGitRepo, isGitOwnershipRefusal, hasUnbornHead, listWorktrees as fsListWorktrees, getWorktreeMergeStatus,
  createWorktree as fsCreateWorktree, removeWorktree, getWorktree, requireWorktree, unknownWorktreeMessage,
  syncWorktree as fsSyncWorktree, mergeWorktreeIntoParent,
  worktreeDirtyLines, runGit,
  listDependentWorktrees, dependentsRefusal, worktreeLockedRefusal, resolveProjectCwd, worktreeWorkLanded,
  type WorktreeMeta,
} from '../worktrees.ts';
import { assertValidBaseRef, parseNumstat, parseNameStatus } from '../gitDiff.ts';
import { LOCAL_SYSTEM_ID, isSystemRefusal, resolveSystem, systemById } from '../systems/registry.ts';
import { enumerateAllRemotes, enumerateSystemRemotes } from '../systems/remoteEnumeration.ts';
import { withinPosix } from '../systems/mirror.ts';
import { transferFile } from '../systems/transfer.ts';
import type { ExecResult, ExecSpec, System } from '../systems/system.ts';
import { buildApprovePrompt, buildRejectPrompt } from '../../shared/planApproval.ts';
// DOM-free formatter shared with the UI question card
// (web/src/conversation/cards.tsx) so an answer_question MCP answer is byte-identical to a UI
// submit — one canonical function, no fork. See shared/userQuestionAnswers.ts.
import { formatUserQuestionAnswers, type Question, type UserQuestionAnswer } from '../../shared/userQuestionAnswers.ts';
import { getCatalog as getProjectConventionsCatalog, composeProjectScaffold } from '../projectConventions.ts';
import { composeProjectConventionsDocWithMeta, creationSelection, placementDisclosure, slugsOf, type ProjectConventionSelection } from '../projectClaudeMd.ts';
import { getCatalog as getConductorConventionsCatalog, getSelection as getConductorSelection } from '../conductorConventions.ts';
import { isKnownFamily, isKnownTier, defaultVersion, familyOf, CLAUDE_BACKEND_ID } from '../modelVersions.ts';
import { getTierBackend, resolveRoleBackend, isResolvableRole, backendsForModel, defaultSpawnBinding, getDefaultSpawnTier, getLandingRenewNudge } from '../appSettings.ts';
import {
  textPayload, textResult, dualResult, type DualResult, payloadChars, utf8Prefix,
} from './content.ts';
import { TEXT_LIMITS, type FormatLimits, type McpFormat } from './limits.ts';
import {
  renderProjects, renderWorktrees, renderSessions, renderSession, renderProjectStatus,
  renderPlaybook, renderRemoteEnumeration,
} from './readRenderers.ts';
import { pageInstanceEvents, pagePersistedEvents } from '../eventArchive.ts';
import { indexDiffLines, paginateDiff, capPathList } from './diffPaging.ts';
import {
  capText, MSG_TEXT_CAP, TOOL_ARG_VALUE_CAP, reconstructMessages, mergeRecentWithDisk, capBlockInput,
  hasPlanOrQuestions, ringTurnIndex, bondTrailingTurn, loadDiskSelection,
  type ReconMessage,
} from './messageReconstruction.ts';
import { loadPlaybooks, playbookSummary, playbookDetail, legalMovesFrom, decide, missingPlaybookCause, type Playbook } from '../playbooks.ts';
import { runMembers, playbookBinding, type Projection } from '../playbookState.ts';
import { conductProjectPath, isConductorInstance } from '../conduct.ts';
import { isDeadStatus } from '../instanceStatus.ts';
// The handle check describe_session enforces. Static import is safe here:
// sessionLineage.ts imports orchStoreRoot from projects.ts, and nothing imports
// this module.
import { publicIdFor } from '../sessionLineage.ts';
import { applySessionTitle, TITLE_SCHEMA } from '../sessionTitles.ts';
import { getTitle } from '../sessionStore.ts';
import { validateArgs } from './argValidation.ts';
import { buildRenewRequest, renewalDeferredBy } from '../sessionRenew.ts';
import { buildForwardFrame } from '../../shared/forwardFrame.ts';
import { contextReading } from '../sessionPrune.ts';
import type { PlaybookGate } from './playbookGate.ts';
import type { ExitCause, InstanceLike, InstanceManagerLike, InstanceSummary } from '../instanceTypes.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import { httpError } from '../httpError.ts';
import { errCode, errMsg, shQuote } from '../../shared/basics.ts';

// ---------- helpers ----------

// The per-handler call context injected by the MCP server (src/mcp/server.ts).
// `playbookGate` is the same gate the enforcement checkpoint uses, so the read
// tools below see the one projection that actually governs — not a second fold.
// Optional to match the style of its siblings; the transport always supplies it.
// `limits` are the request format's caps (src/mcp/limits.ts); a handler called
// without them (a direct caller, a test) gets the text caps. `format` is read
// only where the two views are built differently (get_recent_messages).
interface McpCtx {
  instances?: InstanceManagerLike | null;
  callerId?: string | null;
  // The CLI's id for this call; a tool-result nudge is queued under it.
  toolUseId?: string | null;
  playbookGate?: PlaybookGate;
  capabilities?: PlatformCapabilities;
  limits?: FormatLimits;
  format?: McpFormat;
}

// Loose type for handlers that don't destructure their args (schema-validated
// by the tool registry; see mcp/tools.ts).
type McpArgs = Record<string, unknown>;

// A soft-refusal the handler hands back as a normal (non-error) result.
// `sessionId` and `forwardSessionId` are both optional (not both present on
// any one refusal) so a send_prompt({forward}) refusal can name whichever
// side — target or forward source — actually failed, per decision 9: a bare
// SESSION_NOT_LIVE/SESSION_UNKNOWN on a two-session call would leave the
// conductor unable to tell which id to fix.
interface SoftRefusal {
  ok: false;
  code: string;
  sessionId?: string | null;
  forwardSessionId?: string;
  reason: string;
  // SESSION_NOT_LIVE only: the session's CLI exited on its own — see notLiveRefusal.
  exit?: { code: number | null; signal: string | null; stderrTail: string | null };
}

// A per-file diff row (project_diff summary mode), optionally carrying the
// pre-rename path for a rename entry.
interface DiffFileRow {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  oldPath?: string;
}

// The conductor-facing projection of an instance summary.
//
// An EXPLICIT ALLOWLIST, not a spread with keys deleted. The previous
// `({id, callerInstanceId, ...rest}) => rest` form silently published every
// field ever added to summary() — that is how `sonnetWindow` reached every
// conductor-facing return (the toConductorView call sites below) without
// ever being documented. Adding a key here is now a deliberate act, and
// CONDUCTOR_VIEW_KEYS is asserted against the `list_sessions` outputSchema
// (src/mcp/outputSchemas.ts) by tests/mcp-conductor-view.test.mjs, so the two
// cannot drift.
//
// Excluded on purpose — the complement of this list over summary(), pinned as a
// set by tests/mcp-conductor-view.test.mjs (WITHHELD_KEYS) and described in
// docs/protocol/mcp.md → Emitted handles; update all three together:
// `id` + `callerInstanceId` (per-process instanceIds that die on restart —
// `sessionId` is the only worker handle this surface speaks), `debugDir` (the
// `debug` boolean is the signal), `autoApprovePlan` (UI-only),
// `playbookEnforcement` (the gate reads the CALLING conductor's level, never its
// target's — a worker's copy is the inert default), `interrupting` (transient; a
// conductor that called interrupt_turn knows), `overageStoppedUnarmed` (the
// OVERAGE_STOPPED_UNARMED refusal delivers it where a conductor would act on it),
// `turnEndSeq` + `viewedSeq` (the human's unread state — UI-only, like the route
// that writes it), `liveTurnEnds` + `lastTurnError` + `liveAsks` (the browser's
// notification counters — UI-only), `modelSwitch` + `modelSwitchFailure` (a
// restart switch is UI-started; send_prompt names one in flight as
// SESSION_SWITCHING_MODEL), `pristine` (the browser's presence state for New
// conductor — UI-only; no MCP payload carries a hidden one), `displayLabel` (the
// sidebar's label, for plugins; list_sessions / describe_session render their
// own from `title` and `firstPrompt`), `rewriteBlocksPrompts` (UI-only, like
// `modelSwitch`: a conductor's send_prompt gets the code-less 409 from
// Instance.prompt() (rendered CONFLICT by codeForStatus) and its wakes are held).
export const CONDUCTOR_VIEW_KEYS: (keyof InstanceSummary)[] = [
  'project',
  // Load-bearing for the conductor's self-identification check: it confirms its
  // own cwd ends in `.conduct` and stops if it doesn't (i.e. it is running
  // inside a worker).
  'cwd',
  'sessionId',
  'status',
  // idle-and-done vs idle-with-a-subagent-still-running — the wake semantics.
  'displayStatus',
  'activeAgentTasks',
  // Background Bash jobs still running — each one's exit re-invokes the worker.
  // The wake stub is a snapshot; this is how an owner re-checks before acting.
  'backgroundJobs',
  'mode',
  'effort',
  'thinking',
  'backend',
  'model',
  'contextTokens',
  'contextWindowTokens',
  'pid',
  'worktree',
  'persistent',
  'conducted',
  'debug',
  // Together with `title`, how a conductor tells its own worker from another
  // conductor's worker on the same task — the input to the "only drive workers
  // you spawned" convention, which the server does not enforce.
  'firstPrompt',
  'title',
  'createdAt',
  // On a heartbeat wake: "silent for 30 minutes" vs "producing until a
  // moment ago".
  'lastResponseAt',
  // The rotation tell (see Instance.summary). Deliberately rotation-generic
  // rather than `lastRenewedAt`: prune rotates too, and pinning the public id
  // removed the only signal a conductor had that either had happened.
  'lastRotatedAt',
  'rotationReason',
  'segmentCount',
  // Explains an unexpected wake.
  'queuedCount',
  // Explain a stalled worker and when it comes back.
  'autoResumeAt',
  'overageActive',
  'overageResetsAt',
  // Spawn-tree links (root conductor and immediate spawner of a live worker) and
  // the sticky ask — what a conductor-first view groups and sorts by.
  'rootSessionId',
  'parentSessionId',
  'awaitingUser',
  'awaitingUserSource',
];

// The three fields listSessions attaches on top of the shared projection, in its
// own `view()` closure: `awaitingWake` from InstanceManager.list(),
// `playbook`/`stage` from the playbook projection it reads once per call.
// Exported so the two tests that bind against the
// full list_sessions key set — the doc-drift gate in
// tests/mcp-conductor-view.test.mjs and the rendering gate in
// tests/mcp-text-render.test.mjs — read one definition instead of two copies.
export const LIST_ONLY_KEYS = ['awaitingWake', 'playbook', 'stage'];

function toConductorView(summary: InstanceSummary): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of CONDUCTOR_VIEW_KEYS) out[k] = summary[k];
  // Mid restart switch summary().model and .backend may already name the
  // unconfirmed target; `modelSwitch` is withheld here, so report the pair the
  // session is still on.
  if (summary.modelSwitch) {
    out.model = summary.modelSwitch.from;
    out.backend = summary.modelSwitch.fromBackend;
  }
  return out;
}

// ONE list-row projection, two surfaces: `list_sessions`' rows and
// `describe_session`'s live branch. It is the shared conductor view plus the
// three LIST_ONLY_KEYS, so the two tools cannot drift on what a live worker's
// row contains. Never hand-roll a second one — a projection that emitted
// exactly CONDUCTOR_VIEW_KEYS would pass every key-set check and still be the
// way a field escapes the documented list (tests/mcp-conductor-view.test.mjs
// pins both this and toConductorView to a single definition each).
function conductorRowView(
  row: InstanceSummary & { awaitingWake: boolean },
  proj: Projection | null,
): Record<string, unknown> {
  return {
    ...toConductorView(row),
    awaitingWake: row.awaitingWake,
    ...playbookBinding(proj, row.sessionId),
  };
}

// The only public worker lookup that ADDRESSES a worker — every tool that
// needs a running subprocess resolves through here. Reads go through the
// read-only sibling getInstOrDisk (below) instead. LIVE-only + soft-erroring:
// resolves a stable sessionId to its single running (proc-attached) instance,
// or returns a soft-refusal object the handler hands straight back (isError
// stays false, matching the deleteWorktree/mergeWorktree soft-refusal
// convention). NEVER auto-respawns — a dead session is a refusal, not a
// resurrection.
//   - SESSION_NOT_LIVE: the session is known (in byId, on disk, or by a
//     recorded exit cause) but has no running process → tell the conductor to
//     spawn_instance({resume}), or — when its CLI died on its own before writing
//     a transcript, or its worktree was deleted (a resume needs it) — that it
//     cannot be resumed and to spawn a fresh worker.
//   - SESSION_UNKNOWN: no such session anywhere.
// The disk probe (findSessionLocation) runs ONLY on the not-live path, so the
// hot path stays a pure in-memory lookup.
async function getInst(instances: InstanceManagerLike | null | undefined, sessionId: string): Promise<{ inst: InstanceLike } | { soft: SoftRefusal }> {
  if (!instances) {
    throw httpError(500, 'orchestrator was started without an InstanceManager');
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId: sessionId ?? null,
      reason: `no session ${sessionId} is known to the orchestrator.` } };
  }
  const live = instances.liveForSession(sessionId);
  if (live) return { inst: live };
  // Not live — pay for the disk probe only here so the hot path is in-memory.
  // A session whose worktree was deleted is still located (through its recorded
  // place) and so is SESSION_NOT_LIVE, but it cannot be resumed: say so.
  // A recorded exit cause makes the session known on its own (a normal worker that
  // died at startup is in neither byId nor on disk), and makes the transcript
  // probe worth paying for even when byId holds it: the advice depends on it.
  const exit = instances.exitCauseFor(sessionId);
  const heldInst = instances.anyForSession(sessionId);
  const held = !!heldInst;
  const hit = (!held || exit) ? await findSessionLocation(sessionId).catch(() => null) : null;
  const located = !!hit;
  if (held || located) {
    const project = heldInst?.project ?? hit?.project;
    const worktree = heldInst ? heldInst.worktree?.worktreeName : hit?.worktreeName;
    // The listing the resume's requireWorktree reads, so the advice matches what
    // a resume would do. A listing that fails says nothing either way.
    const listed = project && worktree
      ? await fsListWorktrees(project).then(ws => ws.some(w => w.worktreeName === worktree), () => true)
      : true;
    if (!listed) return { soft: worktreeGoneRefusal(sessionId, project as string, worktree as string, exit) };
  }
  if (held || exit || located) return { soft: notLiveRefusal(sessionId, { exit, hasTranscript: located }) };
  return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` } };
}

// Where a retired session's transcript lives — enough for
// loadPersistedTranscript / pagePersistedEvents to read it, and nothing more.
interface DiskRef { sessionId: string; backingSessionId: string; cwd: string; place: TranscriptPlacement }

// The READ-ONLY sibling of getInst, for the call sites that need a session's
// BYTES rather than a subprocess: get_transcript, get_recent_messages, and
// send_prompt's `forward` source (which performs the same read).
// Resolves live-instance → disk-location → soft refusal:
//   1-3. identical to getInst, including the pure-in-memory hot path — no disk
//        work happens above the liveForSession hit.
//   4.   a dead-but-retained instance still in byId: its own cwd +
//        backingSessionId are in memory, so no probe is needed.
//   5.   findSessionLocation: a session with no instance at all (a killed normal
//        worker, dropped from byId, whose jsonl _archiveSession retained) —
//        a deleted worktree's session included, through its recorded place.
//   6.   findOrphanedTranscript: the transcript exists but neither a registered
//        project or worktree nor the session's record places it.
//   7.   nothing anywhere → SESSION_UNKNOWN.
//
// NOTE — step 6 catches a session findSessionLocation cannot place: a read
// refuses SESSION_NOT_LIVE naming that cause. `encodeCwd` is one-way, so the
// found path cannot be reversed into a cwd and the content genuinely cannot be
// served — re-registering the worktree is the fix.
//
// This resolver never READS the file. A transcript that vanishes between probe
// and read degrades through each call site's existing empty-result path.
async function getInstOrDisk(instances: InstanceManagerLike | null | undefined, sessionId: string): Promise<{ inst: InstanceLike } | { disk: DiskRef } | { soft: SoftRefusal }> {
  if (!instances) {
    throw Object.assign(new Error('orchestrator was started without an InstanceManager'), { statusCode: 500 });
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId: sessionId ?? null,
      reason: `no session ${sessionId} is known to the orchestrator.` } };
  }
  const live = instances.liveForSession(sessionId);
  if (live) return { inst: live };

  // PERFORMANCE, not correctness: step 5 below agrees with this branch on the
  // cwd/backingSessionId pair for any session both can resolve, so moving this
  // after it would change only the cost — an in-memory hit instead of a
  // readdir+stat sweep. Reorder freely if a reason appears; nothing depends on
  // the order.
  const known = instances.anyForSession(sessionId);
  if (known) {
    return known.backingSessionId
      ? { disk: { sessionId: known.sessionId ?? sessionId, backingSessionId: known.backingSessionId, cwd: known.cwd, place: known.transcriptPlace } }
      : { soft: notLiveRefusal(sessionId) };
  }

  const hit = await findSessionLocation(sessionId).catch(() => null);
  if (hit) {
    const backingSessionId = await resolveToBackingId(sessionId);
    if (backingSessionId) {
      // The probe's OWN cwd, not a re-resolve of the project: for a project on
      // a system, resolveProjectCwd answers with the tree path on that machine
      // — a directory the CLI never had as a cwd, where this read would serve a
      // successfully EMPTY page. It also cannot REFUSE for an unreachable
      // system, which is right: the bytes this read wants are on cc's own disk
      // under claudeProjectsRoot(), so a box that is down does not stop the
      // READ. What the LOOKUP that produced `hit` needs from the box is a
      // separate contract and is NOT "nothing" — findSessionLocation in
      // ../projects.ts is its one home; do not paraphrase it here
      // (card 2026-0292).
      return { disk: { sessionId, backingSessionId, cwd: hit.cwd, place: hit.place } };
    }
  }

  const orphan = await findOrphanedTranscript(sessionId).catch(() => null);
  if (orphan) {
    return { soft: { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has a transcript on disk (${orphan}) but no registered project or worktree owns its directory, so its content cannot be read. Re-register that worktree and retry — reads and forwards work off the transcript, so nothing has to be resurrected.` } };
  }
  // Nothing to read, but the session's CLI died on its own: say so rather than
  // deny a session the conductor was just handed.
  const exit = instances.exitCauseFor(sessionId);
  if (exit) return { soft: notLiveRefusal(sessionId, { exit, hasTranscript: false }) };
  return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` } };
}

// getInst's SESSION_NOT_LIVE refusal, shared with getInstOrDisk's
// no-backing-id branch so the two resolvers can't drift on the wording a
// conductor is told to act on.
//
// With an `exit` (the session's CLI exited on its own — see
// InstanceManager.exitCauseFor) the refusal carries the cause and the reason
// leads with it. The advice then turns on `hasTranscript`: with none, a resume
// would be refused SESSION_UNKNOWN, so the conductor is told to re-spawn.
function notLiveRefusal(sessionId: string, { exit = null, hasTranscript = true }: { exit?: ExitCause | null; hasTranscript?: boolean } = {}): SoftRefusal {
  const resume = `call spawn_instance({resume:"${sessionId}"}) to bring it back.`;
  if (!exit) {
    return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has no running process — ${resume}` };
  }
  return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
    exit: { code: exit.code, signal: exit.signal, stderrTail: exit.stderrTail },
    reason: `session ${sessionId}'s process exited on its own (${describeExit(exit)}) — `
      + (hasTranscript ? resume : 'it wrote no transcript, so there is nothing to resume — spawn a fresh worker.') };
}

// A session whose worktree was deleted: not live and not resumable (a resume
// needs its worktree), but its transcript is still readable. A recorded exit
// cause rides along and leads the reason, as in notLiveRefusal.
function worktreeGoneRefusal(sessionId: string, project: string, worktree: string, exit: ExitCause | null): SoftRefusal {
  const why = `its worktree '${worktree}' of project '${project}' was deleted. `
    + `Its output is still readable — get_recent_messages / get_transcript({sessionId:"${sessionId}"}), or send_prompt({forward}) — so spawn a fresh worker to continue its work.`;
  if (!exit) {
    return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has no running process and cannot be resumed: ${why}` };
  }
  return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
    exit: { code: exit.code, signal: exit.signal, stderrTail: exit.stderrTail },
    reason: `session ${sessionId}'s process exited on its own (${describeExit(exit)}) and cannot be resumed: ${why}` };
}

// "exit code 1 — <last stderr line>", for a reason or a rendered row.
function describeExit(exit: { code: number | null; signal: string | null; stderrTail: string | null }): string {
  const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
  const last = exit.stderrTail?.split('\n').at(-1);
  return last ? `${how} — ${last}` : `${how}, no stderr`;
}

// ---------- read-only ----------

export async function listProjects(_args: McpArgs, { instances }: McpCtx) {
  const projects = await fsListProjects();
  const enriched = await Promise.all(projects.map(async (p) => {
    // tryResolveProject, not resolveProjectDir: one project cc cannot resolve
    // must degrade to its own row, not reject this Promise.all and take the
    // whole listing down with it. The whole project, not just its system — a
    // record naming a reachable system but carrying no path has no tree to
    // measure, and measuring it against an empty path would be wrong rather
    // than absent.
    const { system, unreachable } = await tryResolveProject(p.name);
    // Worktree registrations are store-derived and need no System, so they still
    // list; only their git-measured divergence goes unknown.
    const worktrees = await fsListWorktrees(p.name).catch(() => []);
    const worktreesWithSessions = await Promise.all(worktrees.map(async (w) => ({
      ...w,
      sessions: await summarizeSessions(placeOf(p, w.worktreePath)).catch(() => ({ count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 })),
      mergeStatus: system
        ? await getWorktreeMergeStatus(system, w).catch(() => ({ ahead: null, behind: null }))
        : { ahead: null, behind: null },
    })));
    // undefined, not false — "could not look" must not print as the claim
    // `! not a git repo`. deviations() skips an absent field, and the
    // `! system unreachable` line beside it says why it is absent.
    // The try covers a system that dies DURING the listing rather than at
    // resolution: one project's mid-listing death degrades its own row instead
    // of rejecting the Promise.all and failing the tool for every project.
    // Git's ownership refusal prints as `! git refused` instead: the system
    // answered, so it is not `! system unreachable` either.
    let projIsGitRepo: boolean | undefined;
    let unborn = false;
    let deadMidListing: string | null = null;
    let gitRefusal: string | null = null;
    if (system) {
      // BOTH probes inside one try. A death in the window between them used to
      // invent `unbornHead: false` — a measured-looking fact — on a row that
      // then carried no reason for its other facts being absent.
      try {
        projIsGitRepo = await isGitRepo(system, p.path);
        if (projIsGitRepo) unborn = await hasUnbornHead(system, p.path);
      } catch (e) {
        if (!isSystemRefusal(e)) throw e;
        if (isGitOwnershipRefusal(e)) gitRefusal = e.message;
        else deadMidListing = e.message;
        projIsGitRepo = undefined;
      }
    }
    return {
      ...p,
      liveCount: instances ? instances.liveCountForProject(p.name) : 0,
      systemUnreachable: unreachable ?? deadMidListing,
      gitRefusal,
      isGitRepo: projIsGitRepo,
      unbornHead: unborn,
      worktrees: worktreesWithSessions,
      sessions: await summarizeSessions(placeOf(p, p.path)).catch(() => ({ count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 })),
    };
  }));
  return dualResult({ projects: enriched }, () => textResult(renderProjects(enriched)));
}

// Live-row order within a list_sessions group. Map insertion order (what list() hands back) is
// creation order of the in-process Instance objects — deterministic between two
// calls, but incidental: it interleaves projects, and boot-restore reshuffles it.
// This groups a project's workers together, and within a project puts a
// worktree's workers together in spawn order — so an implementer and the
// reviewer spawned after it on the same branch read as adjacent rows. createdAt
// never mutates, so `[n]` numbering is stable across calls unless the fleet
// actually changed; sessionId is the final tiebreak that makes the order total.
// Workers with no worktree sort ahead of a project's worktree workers ('' < any
// name), which also lands the conductor's own `.conduct` row at [1].
export function compareInstanceRows(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const wt = (v: unknown) => (v && typeof v === 'object' ? s((v as Record<string, unknown>).worktreeName) : '');
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return s(a.project).localeCompare(s(b.project))
    || wt(a.worktree).localeCompare(wt(b.worktree))
    || n(a.createdAt) - n(b.createdAt)
    || s(a.sessionId).localeCompare(s(b.sessionId));
}

// Every cwd whose sessions belong to `project` — the project root plus each of
// its worktrees. One scan target per entry.
// The WorktreeMeta rides along: it already carries the branch, and enumerating
// worktrees costs a `git worktree list` per project — doing it a second time to
// look the metadata back up was the single most expensive thing in an
// unfiltered scan.
async function sessionCwdsFor(p: { name: string; path: string; degraded?: string }) {
  // A DEGRADED ROW CONTRIBUTES NO TARGET. Its record could not be parsed, so it
  // carries an empty path and there is nothing to scan — and the placement read
  // below is exactly the read that threw. The unfiltered scope deliberately
  // includes these rows (the listing contract keeps them visible so they stay
  // deletable), and this scan is fanned out through one Promise.all, so a throw
  // here rejects the whole batch and one unparseable file takes down the fleet
  // view for every other project.
  if (p.degraded) return [];
  const wts = await fsListWorktrees(p.name).catch(() => []);
  // ONE placement read per project, reused for its worktrees: they are all on
  // the same machine by construction, and the coordinate is what tells this
  // project's transcript directory from another remote's at the same path.
  const root = await projectRootPlace(p.name, p.path);
  return [
    { project: p.name, worktree: null as string | null, cwd: root.cwd, place: root, meta: null as WorktreeMeta | null },
    ...wts.map(w => ({
      project: p.name, worktree: w.worktreeName, cwd: w.worktreePath,
      place: placeOf(root, w.worktreePath), meta: w,
    })),
  ];
}

// Branch + divergence for a group header, so a reader can judge whether
// resuming a session lands somewhere useful without a second list_worktrees
// call. Best-effort: a non-repo or a detached HEAD renders as — rather than
// failing the listing.
//
// ahead/behind is a WORKTREE fact here — commits vs the base branch it will
// merge back into, which is what decides whether resuming into it is useful. A
// main checkout gets its branch only: its equivalent number would be vs the
// remote upstream, a different question that renders `? ?` on every project
// without one, and it cost three git subprocesses per project to say nothing.
// `list_projects` still reports it for projects that do have an upstream.
async function groupGit(system: System, dir: string, meta: WorktreeMeta | null) {
  // A worktree's branch is already recorded in its metadata — only a main
  // checkout has to ask git, and only it can be on a branch we don't know.
  if (meta) return { branch: meta.branch ?? null, mergeStatus: await getWorktreeMergeStatus(system, meta).catch(() => null) };
  const headRef = await runGit(system, dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
  return { branch: headRef?.code === 0 ? headRef.stdout.trim() || null : null, mergeStatus: null };
}

export async function listSessions(args: McpArgs, { instances, playbookGate }: McpCtx) {
  // The filter is validated, not free-form: a typo'd name would otherwise render
  // as an empty fleet, which reads as "everything finished". getProject is the
  // check because it is the same one every project-addressing tool uses, and ''
  // fails on its name regex rather than filtering to nothing.
  //
  // `.conduct` is the exception, and it is handled by NAME rather than by a
  // directory probe: the dir is created lazily at first conductor spawn, and a
  // conductor must be able to reach its own sessions either way. An absent dir
  // just scans to nothing (the scan returns [] on ENOENT).
  const project = args?.project === undefined ? null : String(args.project ?? '');
  const worktreeArg = args?.worktree === undefined ? null : String(args.worktree ?? '');
  const includeArchived = args?.includeArchived === true;
  const conductTarget = { name: CONDUCT_PROJECT_NAME, path: conductProjectPath() };
  let target: { name: string; path: string } | null = null;
  if (project === CONDUCT_PROJECT_NAME) {
    target = conductTarget;
  } else if (project !== null) {
    try {
      target = await getProject(project);
    } catch {
      return { ok: false, code: 'PROJECT_UNKNOWN', project,
        reason: `no project '${project}' — call list_projects for the names (its own project is '${CONDUCT_PROJECT_NAME}')` };
    }
  }
  if (worktreeArg !== null && !target) {
    return { ok: false, code: 'PROJECT_REQUIRED', worktree: worktreeArg,
      reason: 'worktree narrows a project — pass `project` alongside it' };
  }
  // Read-only, and folds nothing into being: absent event log ⇒ empty projection.
  const proj = playbookGate ? await playbookGate.readProjection() : null;
  // A dead instance retained in byId (persistent exits are never dropped) is not a
  // live worker: it fails isDeadStatus, so it is excluded here AND left out of
  // the exclusion set below, which is what lets it reappear as an inactive row
  // off its own transcript. Live and inactive are disjoint by construction.
  const live = (instances ? instances.listVisible() : []).filter(r => !isDeadStatus(r.status))
    .filter(r => project === null || r.project === project)
    .map(r => conductorRowView(r, proj))
    .sort(compareInstanceRows);
  // NOT built from `live` above: those rows carry PUBLIC ids, and the exclusion
  // set below is matched against transcript filenames (backing ids). Resolved
  // per-target-PLACE inside the group loop via instances.liveBackingIdsForPlace.

  // Inactive rows come off disk, from the one function that already owns "which
  // sessions exist for a cwd, and which of them are archived"
  // (listSessionsForCwdWithCounts, whose row half is also behind
  // GET /projects/:name/sessions).
  // The unfiltered scope opts `.conduct` back in. Without it a conductor looking
  // for its own prior session to resume — after a restart, a /clear, or a crash
  // — gets every other project's stopped sessions and none of its own.
  const scope = target ? [target] : await fsListProjects({ includeConduct: true });
  let targets = (await Promise.all(scope.map(sessionCwdsFor))).flat();
  if (worktreeArg !== null) {
    // EXACT match on the registered key — there is one spelling per worktree.
    // The project-root target carries `worktree: null`, so an unmatched name
    // must filter to nothing rather than fall through to the root and report
    // the project's own sessions as the worktree's.
    const all = targets;
    targets = targets.filter(t => t.worktree === worktreeArg);
    if (!targets.length) {
      const names = all.flatMap(t => (t.worktree === null ? [] : [t.worktree]));
      throw new Error(unknownWorktreeMessage(project as string, worktreeArg, names));
    }
  }

  const groups = await Promise.all(targets.map(async t => {
    // One walk yields both the rows and the archived count. On a busy project
    // archived outnumbers active ~25:1 and the per-transcript cost is the
    // first-prompt read, which the walk skips for archived rows it is not
    // listing — so the count for a `+N archived` line is effectively free.
    const attached = instances ? instances.liveBackingIdsForPlace(t.place) : null;
    const { rows, archivedCount } = await listSessionsForCwdWithCounts(t.place, attached, { includeArchived })
      .catch(() => ({ rows: [], archivedCount: 0 }));
    const liveHere = live.filter(r => r.project === t.project
      && (r.worktree && typeof r.worktree === 'object'
        ? (r.worktree as Record<string, unknown>).worktreeName : null) === t.worktree);
    // A group with nothing in it is dropped from an unfiltered listing, and its
    // branch/divergence is never computed — that header exists to help judge a
    // resume, and there is nothing here to resume. An explicitly named project
    // always renders, so `project foo` with an empty fleet reads as empty rather
    // than as a missing project.
    const empty = !liveHere.length && !rows.length && !archivedCount;
    if (empty && project === null) return null;
    // Same rule as the project listing, and it matters more here: the UNFILTERED
    // scope spans every project, so one unreachable record would have broken the
    // tool a conductor uses to find its own sessions. groupGit's own vocabulary
    // for "not measured" is `{branch: null, mergeStatus: null}`, which renders as
    // `br —` with no divergence — so the group still lists its sessions.
    const { system: groupSystem } = await tryResolveProject(t.project);
    const { branch, mergeStatus } = groupSystem
      ? await groupGit(groupSystem, t.cwd, t.meta)
      : { branch: null, mergeStatus: null };
    return {
      project: t.project,
      worktree: t.worktree,
      path: t.cwd,
      branch,
      mergeStatus,
      live: liveHere,
      // Newest first: on a list of sessions nobody is working on, "which did I
      // touch last" is the question. A stopped session has no createdAt on this
      // surface, so the answer comes off its transcript — from the last
      // timestamped record INSIDE it, not the file's mtime, which a mass
      // subprocess exit rewrites for every session at once (see
      // sessionActivity.ts).
      inactive: [...rows]
        .sort((a, b) => b.lastActivity - a.lastActivity)
        .map(s => ({ ...s, ...playbookBinding(proj, s.sessionId) })),
      archivedCount,
    };
  }));

  // Main checkout first within each project — it is the one group that always
  // exists, so the top of the output stays put as worktrees come and go.
  const kept = groups.filter((g): g is NonNullable<typeof g> => g !== null);
  kept.sort((a, b) => a.project.localeCompare(b.project)
    || (a.worktree === null ? -1 : b.worktree === null ? 1 : a.worktree.localeCompare(b.worktree)));

  return dualResult({ groups: kept }, () => textResult(renderSessions(kept, { project, expanded: includeArchived })));
}

// ---------- playbooks: the read / introspection surface ----------
//
// Playbook definitions are the authority on what the graph IS; the event log's
// projection is the authority on where workers ARE. These three tools expose
// both without ever restating the graph in prose somewhere else.
//
// Every one of them is read-only in the strong sense: a fresh install with no
// event log answers with empty state and creates no file (see
// PlaybookGate.readProjection).

export async function listPlaybooks() {
  const { playbooks, errors } = await loadPlaybooks();
  return {
    playbooks: [...playbooks.values()].map(pb => ({
      ...playbookSummary(pb),
      ...(pb.plugin !== undefined && { plugin: pb.plugin }),
    })),
    // Load-time rejections. Without this a hand-authored definition that fails
    // validation is simply absent, with no way to find out why.
    errors,
  };
}

export async function describePlaybook({ id }: { id: string }) {
  const { playbooks } = await loadPlaybooks();
  const pb = playbooks.get(id);
  if (!pb) {
    return {
      ok: false as const,
      code: 'PLAYBOOK_UNKNOWN',
      reason: `no playbook '${id}'.`,
      known: [...playbooks.keys()].sort(),
    };
  }
  const detail = playbookDetail(pb);
  return dualResult(detail, () => textResult(renderPlaybook(detail)));
}

export async function playbookState({ sessionId }: { sessionId?: string }, ctx: McpCtx) {
  const { historyCap } = ctx.limits ?? TEXT_LIMITS;
  const gate = ctx.playbookGate;
  if (!gate) throw new Error('orchestrator has no playbook gate');
  const proj = await gate.readProjection();
  // The CALLING conductor's live mode, read off the instance rather than the
  // event log: the instance is the runtime authority and the log is the audit
  // trail. Deliberately not the projection's enforcement map — publishing that
  // could name an instance which is not a conductor and therefore not governed.
  const caller = ctx.callerId && ctx.instances ? ctx.instances.liveForSession(ctx.callerId) : null;
  const enforcement = caller && isConductorInstance(caller)
    ? { conductorSessionId: caller.sessionId, mode: caller.playbookEnforcement }
    : null;

  // UNTARGETED form: every run at once. Also the form that can never be denied —
  // it names no worker, so policy has no subject to read a stage from. That makes
  // it the escape hatch when a stage's `tools` map denies the targeted form.
  if (typeof sessionId !== 'string' || !sessionId) {
    const roots = new Set<string>();
    for (const sid of proj.bySession.keys()) roots.add(runRootFor(proj, sid));
    return {
      tracked: false,
      runs: [...roots].sort().map(root => ({ root, members: membersOf(proj, root, gate.isLive) })),
      enforcement,
    };
  }

  const worker = proj.bySession.get(sessionId);
  if (!worker) {
    // A normal, empty answer — NOT a refusal. "This worker is not in a playbook"
    // is a fact about the worker, not a problem with the call.
    return {
      tracked: false, worker: null, run: null, nextMoves: [], history: [],
      historyTruncated: false, enforcement,
      reason: `worker ${sessionId.slice(0, 8)} is not playbook-tracked (not conducted, or spawned without a playbook while enforcement was 'warn').`,
    };
  }

  const { playbooks } = await loadPlaybooks();
  const pb = playbooks.get(worker.playbook);
  const members = membersOf(proj, worker.runRoot, gate.isLive);
  const memberIds = new Set(members.map(m => m.sessionId));

  const all = await gate.readHistory();
  // The run's `call` and `session` rows, in line order. `turn` and `wake` rows
  // are excluded so they cannot evict that history under the history cap.
  const relevant = all.filter(row =>
    ((row.kind === 'call' || row.kind === 'session') && typeof row.subject === 'string' && memberIds.has(row.subject))
    // The caller's own enforcement changes: what made an illegal-looking move
    // legal at a given point. Scoped to the caller, so no other session's
    // setting is ever published here.
    || (row.kind === 'config' && !!enforcement && row.subject === enforcement.conductorSessionId));
  const history = historyCap === null ? relevant : relevant.slice(-historyCap);

  return {
    tracked: true,
    worker: {
      sessionId: worker.sessionId,
      playbook: worker.playbook,
      stage: worker.stage,
      stageHistory: worker.stageHistory,
      provenance: worker.provenance,
      live: gate.isLive(worker.sessionId),
      runRoot: worker.runRoot,
      ...(worker.project !== undefined ? { project: worker.project } : {}),
      ...(worker.worktree !== undefined ? { worktree: worker.worktree } : {}),
    },
    run: { root: worker.runRoot, members },
    nextMoves: pb ? nextMovesFor({ pb, worker: worker.sessionId, stage: worker.stage, proj, isLive: gate.isLive }) : [],
    // Definitions are not pinned to a live run (settled), so a worker can outlive
    // its playbook. Say so rather than returning a bare empty graph.
    ...(pb ? {} : {
      playbookMissing: worker.playbook,
      reason: `playbook '${worker.playbook}' is no longer loaded — ${missingPlaybookCause(worker.playbook)}.`,
    }),
    history,
    historyTruncated: relevant.length > history.length,
    enforcement,
  };
}

// Every outgoing edge, each answered by DRY-RUNNING the same decide() the
// enforcement checkpoint runs — never a second reading of the rules. An edge that
// would be refused comes back with the gate's own code and reason, which is
// exactly what the caller needs in order to satisfy it.
function nextMovesFor(
  { pb, worker, stage, proj, isLive }:
  { pb: Playbook; worker: string; stage: string; proj: Projection; isLive: (sessionId: string) => boolean },
): Array<{ to: string; via: string; ok: boolean; code?: string; reason?: string }> {
  const playbooks = new Map([[pb.id, pb]]);
  return legalMovesFrom(pb, stage).transitions.map(({ to, via }) => {
    // send_prompt carries the destination in `stage`; an `on` tool fires its edge
    // implicitly, so it must NOT also be handed one.
    const args: Record<string, unknown> = via === 'send_prompt'
      ? { sessionId: worker, text: '', stage: to }
      : { sessionId: worker };
    const d = decide({ toolName: via, args, projection: proj, playbooks, isLive });
    return d.ok
      ? { to, via, ok: true }
      : { to, via, ok: false, code: d.code, reason: d.reason };
  });
}

function runRootFor(proj: Projection, sessionId: string): string {
  return proj.bySession.get(sessionId)?.runRoot ?? sessionId;
}

function membersOf(proj: Projection, anchor: string, isLive: (sessionId: string) => boolean) {
  return runMembers(proj, anchor)
    .map(sid => proj.bySession.get(sid))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map(s => ({ sessionId: s.sessionId, playbook: s.playbook, stage: s.stage, live: isLive(s.sessionId) }));
}

// Map the shared worktree-metadata shape (whose property is `worktreeName`)
// to the MCP contract's `worktree` key. The internal/REST field stays
// `worktreeName`; this is a boundary mapping, not an alias.
function toMcpWorktree({ worktreeName, ...rest }: WorktreeMeta) {
  return { worktree: worktreeName, ...rest };
}

export async function listWorktrees({ project }: { project: string }) {
  const wts = (await fsListWorktrees(project)).map(toMcpWorktree);
  return dualResult({ worktrees: wts }, () => textResult(renderWorktrees(wts)));
}

// One session's row, keyed on the orchestrator handle, with the owning project
// + worktree folded into it. Composes four existing functions rather than
// adding a resolver — deliberately NOT getInstOrDisk,
// which is tuned for a session's bytes and answers with a backing id this
// surface must not emit.
//
// HANDLE-ONLY, AND ENFORCED. The conductor must never see or use a ~/.claude
// session UUID, so a backing/segment id is refused rather than resolved. The
// test is `publicIdFor(input) !== input` and is NEVER a length or shape test: a
// session with no lineage row has public id == backing id (docs/protocol/mcp.md →
// Public vs backing id, the store's base case), so a full 36-char UUID may be
// the only handle that session has. publicIdFor is exact for all three cases —
// a known segment maps to its owner (refuse), a known public id maps to itself
// (accept), an unknown id comes back unchanged (accept, the row-less base case).
//
// The refusal CANNOT fire for a session still in `byId`: the dispatch
// chokepoint (src/mcp/server.ts) treats an exact match on any backing segment
// of an in-memory instance as a hit and rewrites it to that session's public id
// before this handler runs. That is expected — do not try to defeat the
// chokepoint. It fires for a segment id whose session is not in memory, i.e.
// the archived/retired rows that still surface raw backing ids (card 2026-0352).
export async function describeSession({ sessionId }: { sessionId?: string }, { instances, playbookGate }: McpCtx) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('sessionId required');
  }
  // Step 1 runs FIRST: the point is to refuse the identifier, not to answer with it.
  const owner = await publicIdFor(sessionId);
  if (owner !== sessionId) {
    // Echoes the OWNING HANDLE, never the id passed in — this surface emits no
    // backing id, which is the whole reason the check exists.
    return { ok: false, code: 'SESSION_NOT_A_HANDLE', handle: owner,
      reason: `that id is a backing/segment id, not a session handle — call describe_session({sessionId:"${owner}"}), the handle that owns it.` };
  }
  // Read-only, and folds nothing into being: absent event log ⇒ empty projection.
  const proj = playbookGate ? await playbookGate.readProjection() : null;

  // Step 2 — LIVE. Same isDeadStatus split list_sessions uses, so a dead
  // instance retained in byId falls through to its own on-disk row below
  // instead of rendering as a live worker.
  const live = (instances ? instances.listVisible() : [])
    .find(r => r.sessionId === sessionId && !isDeadStatus(r.status));
  if (live) {
    const view = { sessionId, live: conductorRowView(live, proj) };
    return dualResult(view, () => textResult(renderSession(view)));
  }

  // Step 3 — RETIRED. The row is built from that session's own transcript(s)
  // (an archived session is still describable), never from a directory walk.
  const hit = await findSessionLocation(sessionId).catch(() => null);
  if (hit) {
    const row = await sessionRowForCwd(hit.place, sessionId);
    if (row) {
      const view = {
        sessionId,
        project: hit.project,
        worktree: hit.worktreeName ?? null,
        path: hit.cwd,
        retired: { ...row, ...playbookBinding(proj, sessionId) },
        exit: instances?.exitCauseFor(sessionId) ?? null,
      };
      return dualResult(view, () => textResult(renderSession(view)));
    }
    // Located but not listed (the transcript went away under us) — fall through
    // to the orphan probe, which answers with the degraded outcome or with
    // SESSION_UNKNOWN if the file really is gone.
  }

  // Step 4 — the unregistered-place hole, given a defined outcome instead of a
  // bare SESSION_UNKNOWN. Names the DIRECTORY only: the `<backingId>.jsonl`
  // filename would leak a backing id onto this surface.
  const orphan = await findOrphanedTranscript(sessionId).catch(() => null);
  if (orphan) {
    return { ok: false, code: 'SESSION_UNLOCATABLE', sessionId,
      reason: `session ${sessionId} has a transcript under ${path.dirname(orphan)} but no registered project or worktree owns that directory, so there is no location to report — re-register that worktree and retry.` };
  }
  // Step 5 — nothing on disk, but the orchestrator may still be HOLDING this
  // session: a persistent worker is retained in byId after it exits, and if its
  // transcript never landed (or has since gone) steps 3 and 4 both come up
  // empty. Answering SESSION_UNKNOWN there would deny a session the
  // orchestrator is looking at. SESSION_NOT_LIVE is the existing code for
  // "known, nothing running", shared with getInst/getInstOrDisk through
  // notLiveRefusal so the wording a conductor acts on cannot drift.
  // A recorded exit cause is the same "known" — a worker whose CLI died before
  // writing a transcript, dropped from byId because it was normal.
  const exit = instances?.exitCauseFor(sessionId) ?? null;
  if (instances?.anyForSession(sessionId) || exit) return notLiveRefusal(sessionId, { exit, hasTranscript: false });
  return { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` };
}

// get_transcript's stand-in for an event too large for any page: an MCP output
// shape, not a UI event.
type OmittedEvent = { _seq?: number; kind: UiEvent['kind']; omitted: true; chars: number };

// Disk-backed event paging. RING-FIRST: pageInstanceEvents serves from the
// in-memory ring and only reads the on-disk session transcript when the
// requested window crosses trimmedBefore (i.e. asks for evicted history) —
// reconciling disk + ring by _seq with no gap/dup at the seam. So ring
// eviction is invisible to the caller: a fromSeq below trimmedBefore now
// returns the dropped range from disk instead of a silent gap.
//   - fromSeq omitted → newest page (last `limit` events).
//   - fromSeq: n → forward page, INCLUSIVE (events with _seq >= n,
//     oldest-first) — fromSeq: 0 reaches the very first event. Incremental
//     polling: pass nextFrom back as the next fromSeq.
// NOTE: a single turn larger than the ring cap can leave a mid-turn gap (the
// archive's dense _seq space can't overlap the live ring); get_transcript
// covers dropped PRIOR turns — for prose mid-giant-turn use get_recent_messages.
export async function getTranscript({ sessionId, fromSeq, limit = 200 }: { sessionId: string; fromSeq?: number; limit?: number }, { instances, limits = TEXT_LIMITS }: McpCtx) {
  const r = await getInstOrDisk(instances, sessionId);
  if ('soft' in r) return r.soft;
  // fromSeq is this tool's own INCLUSIVE convention; the pager's `after`
  // option is EXCLUSIVE (matches the REST `after=` cursor) — the two surfaces
  // deliberately differ by name, so translate at this boundary rather than
  // "unifying" them.
  const after = fromSeq == null ? undefined : { after: fromSeq - 1 };
  // A retired session has no process and no ring: `status` is 'exited' (the
  // accurate member of isDeadStatus' pair, not an invented one) and `source`
  // tells the conductor it is reading history rather than a live stream.
  const { status, resolvedSessionId, source, page } = 'disk' in r
    ? {
      status: 'exited', resolvedSessionId: r.disk.sessionId, source: 'disk',
      page: await pagePersistedEvents({ place: r.disk.place, sessionId: r.disk.backingSessionId, limit, ...after }),
    }
    : {
      status: r.inst.status, resolvedSessionId: r.inst.sessionId, source: 'ring',
      page: await pageInstanceEvents(r.inst, { limit, ...after }),
    };
  // Fit the page to one MCP result (text format only — JSON pages by `limit`
  // alone, with no stubs): keep the longest prefix of events whose
  // compact-JSON result stays within MCP_RESULT_CHAR_BUDGET, measured against
  // the result's widest possible frame — each placeholder at its longest
  // spelling: hasMore `false` (one char longer than `true`), nextFrom one past
  // the largest seq. An event too large for ANY page becomes a stub that still
  // carries its `_seq`, so the cursor advances past it.
  const budget = limits.resultBudget;
  const frame = budget === null ? 0 : JSON.stringify({
    status, sessionId: resolvedSessionId, source, events: [],
    lastSeq: page.lastSeq, trimmedBefore: page.trimmedBefore, hasMore: false,
    nextFrom: Math.max(page.lastSeq, ...page.events.map(e => (typeof e._seq === 'number' ? e._seq : 0))) + 1,
  }).length;
  const room = budget === null ? Infinity : budget - frame;
  const events: Array<UiEvent | OmittedEvent> = budget === null ? [...page.events] : [];
  let used = 0;
  for (const ev of budget === null ? [] : page.events) {
    let fitted: UiEvent | OmittedEvent = ev;
    let chars = JSON.stringify(ev).length;
    if (chars > room) {
      fitted = { _seq: ev._seq, kind: ev.kind, omitted: true, chars };
      chars = JSON.stringify(fitted).length;
    }
    const add = chars + (events.length > 0 ? 1 : 0);
    if (used + add > room) break;
    events.push(fitted);
    used += add;
  }
  const cut = events.length < page.events.length;
  // The cursor comes from the last event that HAS a `_seq`, not from the last
  // event: a page can END on a SYNTHETIC one — `task_completion` is spliced in
  // after the TaskUpdate that completed a batch, `history_gap` at the archive
  // seam — and both carry no `_seq` by design (see eventArchive.ts SeqEvent).
  // Reading the array's tail blindly yields `undefined + 1` → NaN, which
  // serializes as null and strands the poller with no way to continue. On a
  // budget cut it is the last KEPT one, so the next poll resumes exactly at the
  // first event this page dropped.
  let nextFrom = page.lastSeq + 1;
  let found = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const seq = events[i]._seq;
    if (typeof seq === 'number') { nextFrom = seq + 1; found = true; break; }
  }
  if (cut && !found) {
    const firstDropped = page.events.slice(events.length).find(e => typeof e._seq === 'number');
    if (firstDropped) nextFrom = firstDropped._seq as number;
  }
  return {
    status,
    sessionId: resolvedSessionId,
    source,
    events,
    lastSeq: page.lastSeq,
    trimmedBefore: page.trimmedBefore,
    hasMore: page.hasMore || cut,
    // Forward cursor for the next incremental poll: poll again with
    // fromSeq = nextFrom to get only events since this batch.
    nextFrom,
  };
}

// ---------- mutating: instance ----------

interface SpawnArgs {
  project: string;
  mode?: string;
  effort?: string;
  thinking?: string;
  model?: string;
  backend?: string;
  resume?: string;
  worktree?: string | boolean;
  createWorktree?: boolean;
  baseWorktree?: string;
  name?: string;
  title?: string;
  debug?: boolean;
  // Playbook-policy inputs. Declared so the router's unknown-argument rejection
  // admits them; consumed entirely by src/mcp/playbookGate.ts before this
  // handler runs, so nothing here reads them.
  playbook?: string;
  stage?: string;
  provenance?: Record<string, string>;
}

// Resolve a spawn's `model` name to the concrete {model, backend} pair plus the
// tier/role it resolved THROUGH. Exported because it is the authority on which
// model names are spawnable at all: tests/playbook-schema.test.mjs runs every
// built-in playbook's `pin: {model}` through it, so a definition can never
// ship pinning a model the product cannot resolve.
export function resolveSpawnModel(
  input: string | null | undefined,
  { resume, backend: pick }: { resume?: string | null; backend?: string | null } = {},
): {
  model: string | null | undefined; backend: string | undefined; tier?: string; role?: string;
} {
  // Resolve `input` to a concrete {model, backend} pair:
  //   - a capability tier (fast/balanced/powerful/frontier) → its bound
  //     {backend, model} (a Claude version id, or another backend's model id);
  //   - a role → its resolved {backend, model} (built-in, user-custom, or a
  //     plugin-owned role; a role binds to a tier or a concrete backend; disjoint
  //     name-space from tiers — custom names can't be tier/family aliases, plugin
  //     names are '/'-namespaced — so order is safe);
  //   - a legacy family alias (opus/sonnet/haiku/fable) → that family's default
  //     Claude version, independent of any tier binding;
  //   - a model id served by exactly one configured backend, passed directly →
  //     that backend; served by several → MODEL_AMBIGUOUS unless `backend`
  //     (`pick`) names one of them;
  //   - a Claude model id (claude-…, incl. future ones) → pass-through claude;
  //   - omitted on a FRESH spawn → the Settings default tier's binding;
  //   - omitted on a RESUME → nothing at all: both stay undefined, deferring to
  //     _doCreate's session-store recovery — an asserted 'claude' here would make
  //     explicitBackend truthy and suppress it;
  //   - anything else → reject, rather than silently spawn a broken claude.
  let model: string | null | undefined = input;
  // A backend is asserted only when the caller NAMED something that resolves to
  // one, mirroring `model`. Initialising to 'claude' unconditionally made every
  // bare MCP resume forward backend:'claude' as if the caller had named it.
  let backend: string | undefined = input ? CLAUDE_BACKEND_ID : undefined;
  // Which tier/role the model was resolved THROUGH, forwarded to create() so its
  // stored default effort applies when the caller passed no `effort`. Exactly one
  // of the two is ever set (a name is a tier or a role, never both); a family
  // alias / raw model id leaves both unset → the global default.
  //
  // No window/capacity is threaded from here: a binding is {backend, model},
  // and create() resolves the one capacity that pair implies.
  let tier: string | undefined;
  let role: string | undefined;
  // `backend` only picks among the backends serving a specific model id: a tier
  // or role names its own, and a bare backend with no model is REST's matrix.
  if (pick && (!model || isKnownTier(model) || isResolvableRole(model) || isKnownFamily(model))) {
    throw Object.assign(
      new Error(`backend '${pick}' can only accompany a specific model id — a tier, role or family alias names its own backend`),
      { statusCode: 400, code: 'BAD_MODEL' },
    );
  }
  if (model && isKnownTier(model)) {
    const binding = getTierBackend(model); // {backend, model} — isKnownTier narrows
    tier = model;
    backend = binding.backend;
    model = binding.model;
  } else if (model && isResolvableRole(model)) {
    const binding = resolveRoleBackend(model); // {backend, model}
    role = model;
    backend = binding.backend;
    model = binding.model;
  } else if (model && isKnownFamily(model)) {
    model = defaultVersion(model);
  } else if (model) {
    // A configured backend's model id, passed directly → the one backend serving
    // it, or the caller's pick among several.
    const cands = backendsForModel(model);
    if (pick) {
      if (cands.includes(pick) || (pick === CLAUDE_BACKEND_ID && familyOf(model))) backend = pick;
      else {
        throw Object.assign(
          new Error(`model '${model}' is not configured on backend '${pick}'`
            + (cands.length ? ` — it is on: ${cands.join(', ')}` : '')),
          { statusCode: 400, code: 'BAD_MODEL' },
        );
      }
    } else if (cands.length > 1) {
      throw Object.assign(new Error(`model '${model}' is configured on several backends`),
        { statusCode: 400, code: 'MODEL_AMBIGUOUS', model, backends: cands });
    } else if (cands.length === 1) backend = cands[0];
    else if (!familyOf(model)) {
      // A non-empty model that is not a tier, family alias, a configured backend's
      // model, or a Claude id — refuse instead of resolving to a broken bare-claude
      // spawn.
      throw Object.assign(
        new Error(`unknown model '${model}' — pass a capability tier (fast/balanced/powerful/frontier) or a specific model id`),
        { statusCode: 400, code: 'BAD_MODEL' },
      );
    }
  } else if (!resume) {
    // No model named on a FRESH spawn → the tier selected as default in
    // Settings → Models, resolved through its binding. Never fall through to a
    // null model: `claude` with no --model picks the ACCOUNT default, which is
    // not ours to choose. A resume is excluded — it recovers the model it last
    // ran (see _doCreate's readLastSessionModel).
    const binding = defaultSpawnBinding();
    tier = getDefaultSpawnTier();
    backend = binding.backend;
    model = binding.model;
  }
  return { model, backend, ...(tier ? { tier } : {}), ...(role ? { role } : {}) };
}

// Queued for the PostToolUse hook of a spawn_instance call whose caller is
// untitled and not in plan mode (src/toolResultNudges.ts). The fact plus the
// tool, nothing more, with the CALLER as the explicit subject — it arrives
// right after the worker's view: this nudge is what prompts the naming, and
// set_session_title's own description carries how to choose a title and when
// to set it again.
export const SELF_TITLE_NUDGE =
  'Your own session — the one that just called spawn_instance, not the worker it started — has no title yet. '
  + 'Name it with `set_session_title`, which always titles the calling session.';

// Queues `text` on the calling session for this call's PostToolUse hook. A
// no-op without text, a live caller or the call's toolUseId. Never throws: a
// nudge must not be able to change the call's outcome.
function queueCallerNudge({ instances, callerId, toolUseId }: McpCtx, text: string | null): void {
  if (!text || !toolUseId || !instances || !callerId) return;
  try {
    instances.liveForSession(callerId)?.queueToolNudge(toolUseId, text);
  } catch (err) {
    console.warn(`[mcp] could not queue a tool-result nudge for caller '${callerId}':`, err);
  }
}

// The nudge text for a spawn's caller, or null. Never throws: the check must
// not be able to change the spawn's outcome.
async function selfTitleNudge({ instances, callerId }: McpCtx): Promise<string | null> {
  try {
    if (!instances || !callerId) return null;
    const caller = instances.liveForSession(callerId);
    if (!caller || caller.mode === 'plan') return null;
    return (await getTitle(callerId)) === null ? SELF_TITLE_NUDGE : null;
  } catch (err) {
    console.warn(`[mcp] self-title nudge check failed for caller '${callerId}':`, err);
    return null;
  }
}

export async function spawnInstance(args: SpawnArgs, ctx: McpCtx) {
  const { instances, callerId } = ctx;
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  // callerId is the conductor's public sessionId (the /mcp/<sessionId> path). Resolve it to the
  // conductor's live instanceId so callerInstanceId stays an instanceId.
  const callerInst = callerId ? instances.liveForSession(callerId) : null;
  // A caller's title was schema-checked before the gate; a playbook-PINNED one
  // is merged in after that check, so it is re-checked here, before any side
  // effect, against the same schema.
  if (args.title !== undefined) {
    const msg = validateArgs({ type: 'object', properties: { title: TITLE_SCHEMA } }, { title: args.title }, 'spawn_instance');
    if (msg) throw Object.assign(new Error(msg), { statusCode: 400, code: 'ARGS_INVALID' });
  }
  let inst;
  // A conductor resuming its own worker that is already running unowned
  // (the user resumed it first) adopts it rather than being refused.
  const adopted = args.resume && callerInst ? instances.adoptOwnedResume(args.resume, callerInst.id) : null;
  if (adopted) inst = adopted;
  else try {
    const { model, backend, tier, role } = resolveSpawnModel(args.model, { resume: args.resume, backend: args.backend });
    // createWorktree:true → create a fresh worktree (passed to create() as the
    // boolean `true`); worktree:"<name>" → attach to an existing one.
    // createWorktree wins if both are given. create() still accepts the
    // boolean|string internal contract unchanged.
    const worktree = args.createWorktree === true ? true : args.worktree;
    const createArgs = {
      project: args.project,
      mode: args.mode,
      effort: args.effort,
      tier,
      role,
      thinking: args.thinking,
      model,
      backend,
      resume: args.resume,
      worktree,
      // Only meaningful alongside createWorktree:true; create() refuses them
      // otherwise rather than ignoring them.
      baseWorktree: args.baseWorktree,
      name: args.name,
      // No `persistent`: a fresh conductor worker is a normal session,
      // archived on subprocess exit — the transcript is retained and stays
      // resumable, it just leaves the default session list (only the sub-agent
      // dir is dropped) — and its mode still defaults to plan, so workers plan
      // before acting. On resume, create()'s store recovery
      // (isPersistent(resume)) decides the session's kind, so a session the
      // human made persistent stays persistent.
      debug: args.debug,
      // Sessions spawned through the MCP tool are "conducted" sessions
      // (the worker agents an orchestrator conducts). This is the ONLY
      // place the marker is set — the browser UI / HTTP spawn path leaves
      // it false.
      conducted: true,
      // Record which conductor spawned this worker so the frontend can
      // show a live sub-agent panel scoped to that conductor's view.
      // `callerId` is the conductor's public sessionId (from the /mcp/<sessionId> path) —
      // resolve it back to the conductor's live instanceId so the internal
      // Instance.callerInstanceId field stays an instanceId (consumers:
      // SubagentPanel in web/src/features/session/SessionPanels.tsx,
      // conductedSubtreeOf — both match on instanceId).
      callerInstanceId: callerInst?.id ?? null,
      actor: callerId ? { type: 'conductor' as const, sessionId: callerId } : { type: 'system' as const },
    };
    inst = await instances.create(createArgs);
  } catch (e) {
    // A bare model id configured on several backends: refused before anything
    // spawns, candidates both structured and in the prose (as SESSION_AMBIGUOUS).
    if (errCode(e) === 'MODEL_AMBIGUOUS') {
      const { model, backends } = e as { model: string; backends: string[] };
      return {
        ok: false, code: 'MODEL_AMBIGUOUS', model, backends,
        reason: `model '${model}' is configured on ${backends.length} backends (${backends.join(', ')}) — `
          + `pass backend:"<id>" naming one of them. No worker was spawned.`,
      };
    }
    // A resume id with no resumable conversation on disk (mistyped/bogus, or a
    // marker-only crash stub) is soft-refused in this surface's `{ok:false, code}`
    // shape rather than surfaced as a raw spawn error, so the conductor gets an
    // actionable hint instead of a crashed worker.
    if (errCode(e) === 'SESSION_UNKNOWN') {
      // `args.resume` — the caller's own SPELLING, echoed back untouched: a
      // prefix the transport already resolved to the handle, or an exact id
      // verbatim, which for a named segment is deliberately NOT the handle
      // (src/mcp/server.ts leaves it so create() opens the transcript the caller
      // named). Do not "correct" this to the rebound id: by here create() has
      // rebound `resume` to the BACKING id, and surfacing that would hand a
      // conductor a ~/.claude UUID it never held. The cwd rides as a property for
      // exactly that reason (see the throw in src/instances.ts), and it is the
      // half that distinguishes "wrong place" from "wrong id".
      const { cwd } = e as { cwd?: unknown };
      return {
        ok: false,
        code: 'SESSION_UNKNOWN',
        sessionId: args.resume ?? null,
        reason: `no resumable conversation for session ${args.resume}`
          + (typeof cwd === 'string' ? ` in ${cwd}` : '')
          + ' — verify the id via list_sessions',
      };
    }
    throw e;
  }
  // The record exists once create() resolves (minted before the process spawns),
  // so the title is durable before the conductor sees the result. A failed write
  // must not orphan a live worker whose sessionId the conductor never got.
  if (args.title !== undefined && inst.sessionId) {
    try {
      await applySessionTitle(instances, inst.sessionId, args.title);
    } catch (e) {
      console.error(`spawn_instance: could not title session ${inst.sessionId}:`, e);
    }
  }
  queueCallerNudge(ctx, await selfTitleNudge(ctx));
  return toConductorView(inst.summary());
}

// Record the caller's OWNERSHIP of the target before every turn-starting call,
// so the wake the turn arms belongs to the conductor that drove it. Called
// BEFORE the send at every site, without exception: the arm happens
// synchronously inside prompt() → _setStatus('turn'), so an ownership record
// made afterwards is already too late for the turn it was made for.
//
// Silent and result-free by design. There is nothing for a conductor to act on —
// it cannot opt out, and it is woken either way once the edge exists — and a
// failure to record (e.g. the caller died in between) must never turn a
// successful prompt-send into an error.
// The seconds→ms boundary conversion for all four turn-starting tools: the MCP
// param is whole seconds, everything below this line is ms.
function noteOwnership({ instances, callerId }: McpCtx, sessionId: string, idleTimeoutSeconds?: number): void {
  if (!callerId) return;                  // anonymous /mcp — a UI/REST-shaped call
  if (callerId === sessionId) return;     // a session cannot wait on its own turn
  if (!instances) return;                 // unreachable (getInst threw)
  try {
    instances.noteDispatch(callerId, sessionId, idleTimeoutSeconds == null ? undefined : idleTimeoutSeconds * 1000);
  } catch { /* soft: a lost wake must not fail the send */ }
}

// The conductor sends' `humanPrompts` result field: the human's prompts into the
// target that the caller's next wake about it will report — the send joined or
// follows a turn the human started. Read just before the send, and omitted when
// there are none.
function humanPromptsField(
  { instances, callerId, limits = TEXT_LIMITS }: McpCtx, inst: InstanceLike,
): { humanPrompts?: string[] } {
  const callerInstanceId = callerId ? instances?.liveForSession(callerId)?.id ?? null : null;
  const humanPrompts = instances?.pendingHumanPrompts(inst.id, callerInstanceId, limits.humanPromptQuote) ?? [];
  return humanPrompts.length ? { humanPrompts } : {};
}

// Remap a getInst-style soft refusal about the FORWARD SOURCE session into its
// FORWARD_-prefixed sibling, carrying `forwardSessionId` and deliberately no
// `sessionId` — decision 9: distinct codes + a distinct field make a
// two-session send_prompt refusal self-documenting about which side to fix,
// which reusing SESSION_NOT_LIVE/SESSION_UNKNOWN with an extra field could not
// do if the target and source ids happen to share a prefix.
//
// FORWARD_SESSION_NOT_LIVE narrowed when forward gained its disk path: a
// non-live source is now ordinarily forwarded from its transcript, so this
// fires only when that transcript cannot be reached — an orphaned transcript
// whose owning worktree is no longer registered (getInstOrDisk step 6).
function forwardSourceRefusal(soft: SoftRefusal, forwardSessionId: string): SoftRefusal {
  if (soft.code === 'SESSION_NOT_LIVE') {
    return {
      ok: false, code: 'FORWARD_SESSION_NOT_LIVE', forwardSessionId,
      reason: `forward source session ${forwardSessionId} has no running process and its transcript could not be read: ${soft.reason} No prompt was sent.`,
    };
  }
  return {
    ok: false, code: 'FORWARD_SESSION_UNKNOWN', forwardSessionId,
    reason: `no forward source session ${forwardSessionId} is known to the orchestrator. No prompt was sent.`,
  };
}

// The event-log actor of a conductor's send: the MCP caller that sent it, so a
// non-root conductor (a section lead) is attributed to itself. Empty with no
// caller, which leaves Instance.prompt's root fallback.
function senderActor(callerId: string | null | undefined): { actor?: { type: 'conductor'; sessionId: string } } {
  return callerId ? { actor: { type: 'conductor', sessionId: callerId } } : {};
}

export async function sendPrompt(
  { sessionId, text, idleTimeoutSeconds, forward }: {
    sessionId: string; text: string; idleTimeoutSeconds?: number;
    // Unlike `stage`/`provenance` below, this handler consumes `forward`
    // itself, so it IS destructured. `sessionId` is `unknown` here because the
    // schema declares `forward` as a bare object — validateArgs does no
    // nested-object validation (src/mcp/server.ts), so a malformed
    // `forward:{}` or `forward:{sessionId:123}` reaches the handler as-is and
    // must be checked below.
    forward?: { sessionId?: unknown };
    // `stage`/`provenance` are playbook-policy inputs, consumed by
    // src/mcp/playbookGate.ts before this handler runs. Declared (and
    // deliberately not destructured) so the type matches the schema the router
    // validates against.
    stage?: string;
    provenance?: Record<string, string>;
  },
  ctx: McpCtx,
) {
  const { instances, callerId } = ctx;
  // Ahead of getInst: across a restart model switch the session is process-less
  // for a moment (getInst would answer SESSION_NOT_LIVE with resume advice that
  // does not apply) and then idle on a model not yet confirmed (the prompt would
  // be delivered). One refusal covers the whole run.
  const switching = typeof sessionId === 'string' && sessionId ? instances?.anyForSession(sessionId)?.modelSwitch : null;
  if (switching) {
    const crossed = switching.fromBackend !== switching.toBackend;
    const what = crossed
      ? `${switching.from} on ${switching.fromBackend} → ${switching.to} on ${switching.toBackend}`
      : `${switching.from} → ${switching.to}`;
    return { ok: false, code: 'SESSION_SWITCHING_MODEL', sessionId, from: switching.from, to: switching.to,
      fromBackend: switching.fromBackend, toBackend: switching.toBackend,
      reason: `session is restarting to switch model ${what}; no prompt was sent — retry once it is idle.` };
  }
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  const refusedUnarmed = overageUnarmedRefusal(inst);
  if (refusedUnarmed) return refusedUnarmed;
  // getInst is LIVE-only, so inst.proc is guaranteed here.

  // Every `forward` refusal fires here — before inst.prompt, before
  // noteOwnership, and before the event log (dispatch's gate.commit records an
  // ok===false result as a failed call, with no move) — so a refused forward
  // starts no turn, arms no wake, and records no transition.
  let composedText = text;
  let forwarded: number | undefined;
  if (forward) {
    const forwardSessionId = forward.sessionId;
    if (typeof forwardSessionId !== 'string' || !forwardSessionId) {
      return {
        ok: false, code: 'FORWARD_SESSION_UNKNOWN',
        reason: 'forward requires {sessionId:"<worker sessionId>"} — no usable sessionId was given. No prompt was sent.',
      };
    }
    // The default `get_recent_messages` selection, no `count` — decision 2:
    // `forward` has no size/range selector, it hands over the whole default
    // selection or nothing.
    const sel = await selectRecentMessages({ sessionId: forwardSessionId }, ctx);
    if ('soft' in sel) return forwardSourceRefusal(sel.soft, forwardSessionId);
    if (sel.messages.length === 0) {
      // A RETIRED source will never produce another turn_end, so it never gets
      // the "wait for it" advice — that would stall the conductor forever.
      const reason = !sel.live
        ? `session ${forwardSessionId} has no forwardable output — it is retired (no running process) and its transcript holds no assistant text, plan or questions to forward. Waiting will not change that; resume it with spawn_instance({resume:"${forwardSessionId}"}) if it still has work to do. No prompt was sent.`
        : sel.omittedToolOnly > 0
          ? `session ${forwardSessionId} has no forwardable output — its ${sel.omittedToolOnly} most recent assistant message(s) carry only tool calls, so it is still working. Wait for its next turn_end and forward then. No prompt was sent.`
          : `session ${forwardSessionId} has no forwardable output — no assistant text, plan or questions have arrived yet. No prompt was sent.`;
      return { ok: false, code: 'NOTHING_TO_FORWARD', forwardSessionId, reason };
    }
    composedText = renderForwardFrame(sel.messages, text);
    forwarded = sel.messages.length;
  }
  const forwardedField = forwarded !== undefined ? { forwarded } : {};

  noteOwnership({ instances, callerId }, inst.sessionId as string, idleTimeoutSeconds);
  const humanPrompts = humanPromptsField(ctx, inst);
  await inst.promptOrQueueSteer(composedText, [], { author: 'conductor', ...senderActor(ctx.callerId) });
  return { sessionId: inst.sessionId, status: inst.status, ...forwardedField, ...humanPrompts };
}

export async function setMode({ sessionId, mode }: { sessionId: string; mode: string }, { instances }: McpCtx) {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  await inst.setMode(mode);
  return { sessionId: inst.sessionId, mode: inst.mode };
}

// Shorten the heartbeat window on one of the caller's sessions. There is nothing
// to register — the wake is armed by the target entering a turn (see
// src/idleSubscriptions.ts) — so this only adjusts how often a still-running
// turn reports in, and re-arms a heartbeat that is already running. Caller
// identity comes from the MCP URL's /mcp/<sessionId> path (baked in at spawn
// time by Instance.spawn). `armed` says whether a live heartbeat
// was re-armed, i.e. whether the target is mid-turn right now.
export async function setIdleTimeout({ sessionId, timeoutSeconds }: { sessionId: string; timeoutSeconds: number }, { instances, callerId }: McpCtx) {
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'Spawn this instance through the orchestrator so its MCP config carries the caller sessionId.',
    );
  }
  // Existence check first, so a not-live target surfaces here (soft) rather than
  // as a raw throw out of the hub's boundary translation.
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const res = instances.setIdleTimeout(callerId, sessionId, timeoutSeconds * 1000);
  return { sessionId, armed: res.armed };
}

// Title the CALLING session. There is no target argument: callerId is the
// public sessionId from the MCP URL's /mcp/<sessionId> path, and the schema's
// unknown-property refusal rejects any sessionId a caller tries to pass.
export async function setSessionTitle({ title }: { title: string }, { instances, callerId }: McpCtx) {
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'set_session_title titles the calling session, so it only works for a code-conductor-managed instance.',
    );
  }
  const stored = await applySessionTitle(instances, callerId, title);
  return { sessionId: callerId, title: stored };
}

// TWO FORMS, one tool.
//
// Bare (`{summary}`) — renew the CALLING session: capture a self-authored handoff
// summary, then (at this turn's end) code-conductor drives a server-side `/clear`
// on the caller — rotating its context in place (SAME process and SAME public
// sessionId; only the CLI's internal backing id moves) — and seeds the cleared
// session with the summary (plus a server-generated mechanical state block, built
// at reseed time) as its first user turn. Caller identity comes from the MCP URL's
// /mcp/<sessionId> path, so this only works for a code-conductor-managed session.
// The `/clear` is deferred to turn_end (not fired now) so this tool call's turn
// completes normally first — see src/sessionRenew.ts.
//
// Targeted (`{sessionId, directive?, followUp?}`) — REQUEST that worker renew
// itself: register a one-turn request, prompt the worker with buildRenewRequest,
// return immediately (the request's turn wakes the caller like any other). The worker's own self-call (the
// bare form above) is the ONLY channel a summary is ever authored on, and a worker
// that ends its turn without calling it has declined — reported on the conductor's
// wake, see SessionRenewController._expireRequest.
export async function renewSession(
  { sessionId, summary, directive, followUp }:
  { sessionId?: string; summary?: string; directive?: string; followUp?: string },
  { instances, callerId }: McpCtx,
) {
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'renew_session acts on the calling session, so it only works for a ' +
      'code-conductor-managed instance whose MCP config carries the caller sessionId.',
    );
  }
  // FORM GUARDS. One code for every combination mistake: all are caller-argument
  // errors with the same remedy (re-call with fixed args), and `reason` names the
  // specific violation. Cheapest first, before any I/O.
  const invalidForm = (reason: string) =>
    ({ ok: false, code: 'INVALID_RENEW_FORM', sessionId: callerId, reason });
  const targeted = typeof sessionId === 'string' && sessionId !== '';
  if (targeted && summary !== undefined) {
    return invalidForm('a targeted renew_session asks that worker to renew itself, and only it can '
      + 'write its own working memory — drop `summary` (use `directive` to shape what it captures), '
      + 'or drop `sessionId` to renew your own session with a summary you wrote.');
  }
  if (!targeted && (directive !== undefined || followUp !== undefined)) {
    return invalidForm('`directive` and `followUp` are instructions for ANOTHER worker\'s renewal — '
      + 'they need a `sessionId`. To renew your own session, call renew_session({summary}) alone.');
  }
  if (!targeted) {
    if (typeof summary !== 'string' || !summary.trim()) {
      return { ok: false, code: 'INVALID_SUMMARY', sessionId: callerId,
        reason: 'summary must be a non-empty string — write the handoff context to seed the cleared session with.' };
    }
    const r = await getInst(instances, callerId);
    if ('soft' in r) return r.soft;
    // THE interlock (decision D6), MCP side. A prune (or rewind) makes prompt()
    // 409 — and this renewal's reseed IS a prompt(), so arming now would clear the
    // context and then lose the summary. A fork does not block prompts
    // (`rewriteBlocksPrompts`), so it does not refuse a renewal either. MCP
    // surfaces soft-refuse rather than throw. Re-arming a RENEWAL is deliberately
    // still allowed: same instance, same mechanism, so arm() is idempotent and it
    // is not an interleaving.
    if (r.inst.rotationInFlight === 'prune' || r.inst.rewriteBlocksPrompts) {
      return { ok: false, code: 'SESSION_ROTATING', sessionId: callerId,
        reason: 'a context prune is in progress on this session — retry once it completes, '
          + 'then call renew_session again.' };
    }
    instances.armSessionRenew(r.inst.id, { summary });
    return {
      ok: true,
      sessionId: callerId,
      willClearAtTurnEnd: true,
      message:
        'Checkpoint captured. Your context will be cleared when this turn ends, then ' +
        'reseeded with your summary as the first turn of the fresh session. End your ' +
        'turn now without starting new work.',
    };
  }
  const r = await getInst(instances, sessionId as string);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  if (inst.sessionId === callerId) {
    // Both ids are already resolved public ids, so this is exact and needs no
    // store read. Refused rather than folded into the bare form: the two forms
    // mean genuinely different things, and prompting yourself mid-turn is never
    // what was meant.
    return invalidForm('that sessionId is your own — renew_session({summary}) is the form that renews '
      + 'you, and it takes the summary you wrote. Pass another worker\'s sessionId to ask IT to renew.');
  }
  // The same interlock, widened to the TARGET. `renewalPending` is what makes "the
  // worker already has a renewal armed" refuse rather than clobber it.
  if (inst.rotationInFlight === 'prune' || inst.renewalPending || inst.rewriteBlocksPrompts) {
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: 'a context rotation is already in progress on that worker — retry once it completes.' };
  }
  // A request needs a turn OF ITS OWN. Mid-turn, the prompt lands in a turn the
  // worker did not open for it, and that turn's end would (a) expire the request as
  // a DECLINE the worker never saw, (b) drop the followUp, and (c) spend the
  // conductor's armed wake on unrelated work. `status` alone does not answer the
  // question: an IDLE worker can still owe a re-invocation turn, or have its sends
  // parked in the overage queue (where `prompt()` queues and opens no turn at all,
  // so the conductor would be told a healthy worker "did NOT finish" on every
  // heartbeat instead). Same predicate the controller defers the `/clear` on —
  // shared, never copied.
  const busy = inst.status !== 'idle' ? inst.status : renewalDeferredBy(inst);
  if (busy) {
    // The remedy must not say "wait for idle": every `renewalDeferredBy` state
    // reports status:'idle' already, so a conductor gating on status alone would
    // be satisfied instantly and retry into the same refusal. Name what actually
    // frees it, per state.
    const remedy = busy === 'overage-queue'
      ? 'it frees up when its rate-limit window resets'
      : 'the idle wake is gated on the same work';
    return { ok: false, code: 'SESSION_BUSY', sessionId: inst.sessionId, status: inst.status, busy,
      reason: `that worker is not free (${busy}), and a renewal request needs a turn of its own — `
        + `wait until it is free (${remedy}), then ask again.` };
  }
  // Register BEFORE prompting: a turn that completed before registration would
  // leave the entry alive for an extra turn. Ownership is recorded on the same
  // rule and for the same reason — the request's own turn is what wakes the
  // conductor with the accept-or-decline, and it arms as prompt() runs.
  noteOwnership({ instances, callerId }, inst.sessionId as string);
  const reg = instances.requestSessionRenew(inst.id, { followUp: followUp ?? null, requestedBy: callerId });
  if (!reg.requested) {
    // Unreachable through the interlock above, which refuses every live renewal —
    // but a silent no-op here would prompt a worker whose renewal is already in
    // flight, so it fails loudly instead of guessing.
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: 'a renewal is already pending on that worker — retry once it completes.' };
  }
  try {
    // A normal (non-internal) prompt, like sendPrompt — but the guard above means
    // it can be neither a mid-turn delivery nor an overage-queued one, so this
    // always opens a turn of its own.
    await inst.prompt(buildRenewRequest({ directive }), [], { author: 'conductor', ...senderActor(callerId) });
  } catch (e) {
    instances.dropSessionRenewRequest(inst.id);
    throw e;
  }
  return {
    requested: true,
    sessionId: inst.sessionId,
    note: 'the worker writes its own summary and may decline; you are woken either way.',
  };
}

// Prune a worker's context (the MCP face of Instance.pruneSession). The defaults
// live HERE, not on the schema — schema `default` is documentation only (see
// src/mcp/argValidation.ts), the same split as get_transcript's `limit = 200`.
export async function pruneSession(
  { sessionId, keepLatestTurns = 1, pruneThinking = true, inputMode = 'truncate' }:
  { sessionId: string; keepLatestTurns?: number; pruneThinking?: boolean; inputMode?: 'truncate' | 'minimal' },
  { instances, callerId }: McpCtx,
) {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  if (inst.sessionId === callerId) {
    // Pruning yourself kills your own subprocess mid-call, so this can never be
    // what was meant. Refused with the routing rather than left to the bare
    // mid-turn guard below, which would report only "busy".
    return { ok: false, code: 'INVALID_PRUNE_TARGET', sessionId: inst.sessionId,
      reason: 'that sessionId is your own, and a prune respawns the worker it targets — it would kill '
        + 'this process mid-call. To shed your OWN context, call renew_session({summary}).' };
  }
  // Pre-check the two states Instance.pruneSession throws on, so the conductor
  // gets a soft refusal with a code instead of an isError — matching the
  // renew_session guards above.
  if (inst.rotationInFlight || inst._mutating) {
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: 'a context rotation is already in progress on that worker — retry once it completes.' };
  }
  if (inst.status === 'turn') {
    return { ok: false, code: 'SESSION_BUSY', sessionId: inst.sessionId, status: inst.status,
      reason: 'a prune kills and respawns the worker, which would destroy a running turn — '
        + 'interrupt_turn first, then prune once it is idle.' };
  }
  // Read before the prune: it respawns the worker, which drops the reading.
  const contextTokensBefore = contextReading(inst.lastContextUsage);
  const res = await inst.pruneSession({ keepLatestTurns, pruneThinking, inputMode });
  const turnCount = res.turnCount as number;
  const cut = res.cutTurnIndex as number;
  // `oldSessionId`/`newSessionId` are deliberately dropped: they are BACKING ids,
  // and no conductor-facing payload emits an internal id. keptTurns/prunedTurns
  // are the "what did it actually do" signal, and the only legible report of a
  // clamped keepLatestTurns.
  return {
    ok: true,
    sessionId: inst.sessionId,
    keptTurns: turnCount - cut,
    prunedTurns: cut,
    saved: res.saved,
    contextTokensBefore,
  };
}

export async function interruptTurn({ sessionId, force }: { sessionId: string; force?: boolean }, { instances, callerId }: McpCtx) {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  if (force && callerId) {
    // A forced abort produces a turn_end like any other, which would otherwise
    // deliver a "finished its turn" wake about a turn THIS caller just killed.
    // Disarm its own entry BEFORE the abort, so that turn_end finds nothing armed
    // for it; nothing re-arms until the target's next turn STARTS. Scoped to the
    // caller: every OTHER owner is still woken, and told the turn was interrupted
    // (Instance.turnForceAborted) — silencing them would strand a wait they never
    // asked to end. A soft interrupt disarms nobody: its boundary wait is
    // unbounded, so the continuing heartbeat is the escalation signal.
    instances!.disarmIdleSilently(callerId, inst.id);
  }
  await inst.interrupt({ force: !!force });
  return { sessionId: inst.sessionId, status: inst.status, interrupting: !!inst.interrupting };
}

export async function killInstance({ sessionId }: { sessionId: string }, { instances, callerId }: McpCtx) {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  // LIVE-only: getInst resolves only running instances, so kill_instance can no
  // longer reap an already-exited persistent instance by sessionId (it is already
  // gone from the process table; resume it first if you need to act on it).
  // Accepted under the strict-live contract.
  await instances!.remove(inst.id, { actor: callerId ? { type: 'conductor', sessionId: callerId } : { type: 'system' } });
  return { sessionId };
}

// ---------- mutating: plan approval ----------

// Soft refusal for a worker the overage stop left UN-ARMED. A send to it can be
// neither delivered (the account is still throttled) nor queued (the queue flushes
// only on a resume deadline this session deliberately does not have — its conductor
// is the sole driver). A normal result carrying a `code`, not a throw: that is this
// surface's convention, and a conductor that was just told to re-drive these workers
// hitting one before the window resets is a correctable mistake, not a bug. The WS
// path keeps the throw — `ack ok:false` plus a failed send is the right shape for a
// human at a composer.
function overageUnarmedRefusal(inst: { overageSendRefused: boolean; sessionId: unknown }) {
  if (!inst.overageSendRefused) return null;
  return {
    ok: false as const, code: 'OVERAGE_STOPPED_UNARMED', sessionId: inst.sessionId,
    reason: 'this worker was stopped for account overage and left un-armed — its resume is ' +
      'the conductor\'s to drive, not the rate-limit window\'s, so a send to it can be neither ' +
      'delivered nor queued. You will be prompted when the window resets — re-drive it then.',
  };
}

export async function approvePlan(
  { sessionId, feedback, idleTimeoutSeconds }: {
    sessionId: string; feedback?: string; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  const { instances, callerId } = ctx;
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  if (inst.mode === 'plan') {
    try { await inst.setMode('bypassPermissions'); }
    catch (e) {
      throw new Error(`failed to switch session ${sessionId} to bypassPermissions: ${errMsg(e)}`);
    }
  }
  const refused = overageUnarmedRefusal(inst);
  if (refused) return refused;
  const text = buildApprovePrompt(feedback);
  noteOwnership({ instances, callerId }, inst.sessionId as string, idleTimeoutSeconds);
  const humanPrompts = humanPromptsField(ctx, inst);
  await inst.promptOrQueueSteer(text, [], { author: 'conductor', ...senderActor(callerId) });
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...humanPrompts };
}

// Reject a worker's plan: stay in plan mode, send the refinement prompt.
// The worker will produce a revised plan; the conductor loops back to
// reviewing get_recent_messages and either approves or rejects again.
export async function rejectPlan(
  { sessionId, feedback, idleTimeoutSeconds }: {
    sessionId: string; feedback?: string; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  const { instances, callerId } = ctx;
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  const refused = overageUnarmedRefusal(inst);
  if (refused) return refused;
  const text = buildRejectPrompt(feedback);
  noteOwnership({ instances, callerId }, inst.sessionId as string, idleTimeoutSeconds);
  const humanPrompts = humanPromptsField(ctx, inst);
  await inst.promptOrQueueSteer(text, [], { author: 'conductor', ...senderActor(callerId) });
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...humanPrompts };
}

interface AnswerEntry {
  option?: string;
  options?: string[];
  text?: string;
  note?: string;
}

// Answer a worker's AskUserQuestion with a STRUCTURED answer. Mirrors the UI
// question card's submit (web/src/conversation/cards.tsx → formatUserQuestionAnswers):
// the consolidated answer goes out as a normal user turn, byte-identical to a UI
// answer because both call the same shared/userQuestionAnswers.ts formatter —
// except, on a conducted worker, for the trailing author marker block
// (src/promptAuthor.ts), which records which of the two sent it.
// The worker is NOT necessarily idle here — the can_use_tool deny only ends the
// turn if the CLI has nothing queued behind it (see Instance._handleStdoutLine),
// so the send is unconditional and picks up MID_TURN_NOTE when it lands mid-turn,
// or is routed behind a block-edge stop on a model that cannot take one
// (promptOrQueueSteer). Which route ran is deliberately not reported.
//
// `answers` is aligned BY INDEX (0-based) to the pending questions — the same
// questions get_recent_messages renders 1-based in its "--- questions ---"
// body section. Each entry is one of:
//   { option: <label> [, note] }   — single choice
//   { options: [<label>,…] [, note] } — multi-select (requires question.multiSelect)
//   { text: <string> }             — custom typed answer
//   {}                             — no answer for that question (so is { options: [] })
// A `note` beside `text` or beside no pick is refused (NOTE_WITHOUT_OPTION).
// The pending questions are re-derived from the ring via reconstructMessages —
// the SAME source get_recent_messages uses — so we format against exactly what
// the conductor saw. Soft-refuses (never throws) on mismatch.
export async function answerQuestion(
  { sessionId, answers, idleTimeoutSeconds }: {
    sessionId: string; answers: AnswerEntry[]; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  const { instances, callerId } = ctx;
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;

  const refused = overageUnarmedRefusal(inst);
  if (refused) return refused;

  const msgs = reconstructMessages(inst.ringSnapshot(), false);
  let questions: Question[] | null = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const qs = msgs[i].questions;
    if (Array.isArray(qs) && qs.length > 0) {
      questions = qs;
      break;
    }
  }
  if (!questions) {
    return { ok: false, code: 'NO_PENDING_QUESTION', sessionId: inst.sessionId,
      reason: 'No pending AskUserQuestion found for this worker. Check get_recent_messages for a `questionCount` field / a "--- questions ---" body section first.' };
  }
  if (!Array.isArray(answers) || answers.length !== questions.length) {
    return { ok: false, code: 'ANSWER_COUNT_MISMATCH', sessionId: inst.sessionId,
      expected: questions.length, got: Array.isArray(answers) ? answers.length : 0,
      reason: `Provide exactly one answer per question, in order (${questions.length} expected).` };
  }

  const states: UserQuestionAnswer[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const a = answers[i] ?? {};
    const offered = (q?.options ?? []).map(o => o.label);
    const validLabels = new Set(offered);
    const offeredList = offered.map(l => JSON.stringify(l)).join(', ');
    const note = typeof a.note === 'string' && a.note.trim() ? a.note : undefined;
    const typed = typeof a.text === 'string' && a.text.trim() ? a.text : undefined;
    // An empty `options` is no pick, the same as `{}`.
    const picks = Array.isArray(a.options) && a.options.length > 0 ? a.options : undefined;
    // A note rides only on a pick; `text` wins over a pick, so a note beside it
    // (or beside no pick at all) would be dropped without a word.
    if (note && (typed || !(picks || typeof a.option === 'string'))) {
      return { ok: false, code: 'NOTE_WITHOUT_OPTION', sessionId: inst.sessionId, questionIndex: i,
        reason: `Question ${i}: \`note\` applies only to { option } / { options }; fold it into \`text\`.` };
    }
    if (typed) {
      states.push({ kind: 'custom', text: typed });
    } else if (picks) {
      if (!q?.multiSelect) {
        return { ok: false, code: 'NOT_MULTISELECT', sessionId: inst.sessionId, questionIndex: i,
          reason: `Question ${i} is single-choice; use { option } not { options }.` };
      }
      const invalid = picks.filter(l => !validLabels.has(l));
      if (invalid.length) {
        return { ok: false, code: 'INVALID_OPTION', sessionId: inst.sessionId, questionIndex: i, invalid, offered,
          reason: `Labels not offered for question ${i}: ${invalid.map(l => JSON.stringify(l)).join(', ')}. Offered labels (matched byte-exact): ${offeredList}.` };
      }
      states.push(note ? { kind: 'multi', labels: picks, note } : { kind: 'multi', labels: picks });
    } else if (typeof a.option === 'string') {
      if (!validLabels.has(a.option)) {
        return { ok: false, code: 'INVALID_OPTION', sessionId: inst.sessionId, questionIndex: i, invalid: [a.option], offered,
          reason: `"${a.option}" is not an offered option for question ${i}. Offered labels (matched byte-exact): ${offeredList}.` };
      }
      states.push(note ? { kind: 'option', label: a.option, note } : { kind: 'option', label: a.option });
    } else {
      states.push({ kind: 'none' });
    }
  }
  if (states.every(s => s.kind === 'none')) {
    return { ok: false, code: 'EMPTY_ANSWER', sessionId: inst.sessionId,
      reason: 'No answers provided — every entry was empty.' };
  }

  const text = formatUserQuestionAnswers(questions, states);
  noteOwnership({ instances, callerId }, inst.sessionId as string, idleTimeoutSeconds);
  const humanPrompts = humanPromptsField(ctx, inst);
  await inst.promptOrQueueSteer(text, [], { author: 'conductor', ...senderActor(callerId) });
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...humanPrompts };
}

// ---------- read-only: worktree diff ----------

// Tiered drill-down diff for a worktree relative to <baseRef>...HEAD.
// baseRef defaults to the worktree's recorded baseBranch (the branch it
// was created from). Several modes keep the tool usable at any size (see the branches below):
//   - summary:true  -> a structured per-file stat; totals cover the whole
//                       change set, `files` pages by index (offset)
//   - paths:[...]    -> scope the diff (or summary) to specific files
//   - offset:<line>  -> line-based pagination; each page is as many whole
//                       lines as fit one MCP result (MCP_RESULT_CHAR_BUDGET
//                       less the metadata at its widest), mid-file pages
//                       re-emit file/hunk headers so each page parses
//                       standalone.
// The budget is the per-page ceiling, never a silent terminal cut: every cut
// is flagged (truncated/nextOffset, lineTruncated, <list>Truncated).
// parseNumstat / parseNameStatus are imported from ../gitDiff.ts (shared with
// the REST diff surface, which pages by its own cap). The line-index,
// pager and side-list capper live in ./diffPaging.ts, imported above.

export async function projectDiff({ project, worktree, baseRef, contextLines = 3, summary = false, paths, offset = 0 }: {
  project: string; worktree: string; baseRef?: string; contextLines?: number; summary?: boolean; paths?: string[]; offset?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (!project || !worktree) {
    throw new Error('project_diff requires {project, worktree}');
  }
  const wt = await requireWorktree(project, worktree);
  const system = await resolveSystem(project);
  // Resolve the worktree's current HEAD sha (the right edge of the diff).
  const headR = await runGit(system, wt.worktreePath, ['rev-parse', 'HEAD']);
  const head = headR.code === 0 ? headR.stdout.trim() : null;
  const ref = (typeof baseRef === 'string' && baseRef.trim()) ? baseRef.trim() : wt.baseBranch;
  if (typeof baseRef === 'string' && baseRef.trim()) assertValidBaseRef(ref);
  // Commit count ref..HEAD — computed directly against `ref` (not via
  // getWorktreeMergeStatus, which is pinned to the worktree's recorded
  // baseBranch and ignores a caller-supplied baseRef override).
  const aheadR = await runGit(system, wt.worktreePath, ['rev-list', '--count', `${ref}..HEAD`]);
  const ahead = aheadR.code === 0 ? Number.parseInt(aheadR.stdout.trim(), 10) : null;
  const ctx = Number.isInteger(contextLines) && contextLines >= 0 && contextLines <= 50 ? contextLines : 3;
  const pathArgs = Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && p.trim()) : [];
  const pathspec = pathArgs.length ? ['--', ...pathArgs] : [];
  const lsPathspec = pathArgs.length ? ['--', ...pathArgs] : [];

  // Every side list is capped to this many chars of JSON, so the metadata that
  // rides beside a page can never crowd it out of one MCP result. JSON lists
  // them whole: the git output fence (GIT_OUTPUT_LIMIT_BYTES) bounds them.
  const sideListChars = limits.diffSideListChars ?? Infinity;
  // The page budget: one MCP result in text, the JSON page ceiling otherwise.
  const pageBudget = limits.resultBudget ?? limits.diffPageBytes ?? Infinity;
  const startAt = Number.isInteger(offset) && offset > 0 ? offset : 0;

  // ---- summary mode: structured per-file stat, `files` paged by index ----
  if (summary === true) {
    // Identical flags (incl. -M) so --numstat and --name-status list files
    // in the same order and zip cleanly by index.
    const numArgs = ['diff', '--numstat', '-M', `${ref}...HEAD`, ...pathspec];
    const nsArgs = ['diff', '--name-status', '-M', `${ref}...HEAD`, ...pathspec];
    const [rn, rns] = await Promise.all([
      runGit(system, wt.worktreePath, numArgs),
      runGit(system, wt.worktreePath, nsArgs),
    ]);
    if (rn.code !== 0) throw new Error(`git diff --numstat failed in ${wt.worktreePath}: ${rn.stderr.trim() || rn.stdout.trim()}`);
    if (rns.code !== 0) throw new Error(`git diff --name-status failed in ${wt.worktreePath}: ${rns.stderr.trim() || rns.stdout.trim()}`);
    const nums = parseNumstat(rn.stdout);
    const stats = parseNameStatus(rns.stdout);
    const files = stats.map((s, i): DiffFileRow => {
      const n = nums[i] ?? { additions: 0, deletions: 0, binary: false };
      const entry: DiffFileRow = { path: s.path, status: s.status, additions: n.additions, deletions: n.deletions, binary: n.binary };
      if (s.oldPath) entry.oldPath = s.oldPath;
      return entry;
    });
    // Totals always cover the WHOLE change set, whichever page this is.
    const totals = {
      files: files.length,
      additions: files.reduce((acc, f) => acc + f.additions, 0),
      deletions: files.reduce((acc, f) => acc + f.deletions, 0),
    };

    // Staged + unstaged changes vs HEAD (does not include untracked files)
    const [rnu, rnsu] = await Promise.all([
      runGit(system, wt.worktreePath, ['diff', '--numstat', 'HEAD', ...pathspec]),
      runGit(system, wt.worktreePath, ['diff', '--name-status', 'HEAD', ...pathspec]),
    ]);
    let uncommitted: Record<string, unknown>;
    // A diff that did NOT answer is reported as unknown, never as zero files.
    // The committed half above THROWS on the same failure, so rendering this
    // half as "no uncommitted changes" made one function give two different
    // meanings to one unanswered git call — and the tool's own description
    // names `hasUncommittedChanges` as the signal that nothing will land on a
    // merge, which is exactly the decision a false zero corrupts.
    if (rnu.code !== 0 || rnsu.code !== 0) {
      uncommitted = { unknown: true, reason: (rnu.stderr || rnsu.stderr).trim() || 'git diff did not answer' };
    } else {
      const uNums = parseNumstat(rnu.stdout);
      const uStats = parseNameStatus(rnsu.stdout);
      const uFiles = uStats.map((s, i): DiffFileRow => {
        const n = uNums[i] ?? { additions: 0, deletions: 0, binary: false };
        const entry: DiffFileRow = { path: s.path, status: s.status, additions: n.additions, deletions: n.deletions, binary: n.binary };
        if (s.oldPath) entry.oldPath = s.oldPath;
        return entry;
      });
      const uTotals = {
        files: uFiles.length,
        additions: uFiles.reduce((acc, f) => acc + f.additions, 0),
        deletions: uFiles.reduce((acc, f) => acc + f.deletions, 0),
      };
      const utR = await runGit(system, wt.worktreePath, ['ls-files', '--others', '--exclude-standard', ...lsPathspec]);
      const untracked = utR.code === 0
        ? utR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
        : [];
      const cf = capPathList(uFiles, sideListChars);
      const cu = capPathList(untracked, sideListChars);
      uncommitted = { totals: uTotals, files: cf.kept, untracked: cu.kept };
      if (cf.truncated) Object.assign(uncommitted, { filesTruncated: true, filesTotal: cf.total });
      if (cu.truncated) Object.assign(uncommitted, { untrackedTruncated: true, untrackedTotal: cu.total });
    }

    // Page `files` by index: fill rows until the next would push the result
    // past the budget, measured against the widest frame with the capped
    // `uncommitted` section included. A page is either {truncated:true,
    // nextOffset:<n>} or {truncated:false, nextOffset:null}, and which is longer
    // depends on the digits of n — so the frame is the longer of the two.
    const head0 = { project, worktree: wt.worktreeName, baseRef: ref, head, summary: true, ahead, totals };
    const frameOf = (truncated: boolean, nextOffset: number | null) =>
      JSON.stringify({ ...head0, offset: startAt, truncated, nextOffset, files: [], uncommitted }).length;
    let used = Math.max(frameOf(true, files.length), frameOf(false, null));
    const page: DiffFileRow[] = [];
    for (let i = startAt; i < files.length; i++) {
      const add = JSON.stringify(files[i]).length + (page.length > 0 ? 1 : 0);
      if (used + add > pageBudget && page.length > 0) break;
      page.push(files[i]);
      used += add;
    }
    const end = startAt + page.length;
    const truncated = end < files.length;
    return { ...head0, offset: startAt, truncated, nextOffset: truncated ? end : null, files: page, uncommitted };
  }

  // ---- diff mode: full diff with line-based pagination ----
  const r = await runGit(system, wt.worktreePath, ['diff', `--unified=${ctx}`, `${ref}...HEAD`, ...pathspec]);
  if (r.code !== 0) {
    throw new Error(`git diff failed in ${wt.worktreePath}: ${r.stderr.trim() || r.stdout.trim()}`);
  }

  let full = r.stdout ?? '';
  let uncommittedDiff = '';
  let untracked: string[] = [];

  // Staged + unstaged vs HEAD. git diff HEAD does NOT include untracked files,
  // so list those separately via ls-files --others.
  const wu = await runGit(system, wt.worktreePath, ['diff', `--unified=${ctx}`, 'HEAD', ...pathspec]);
  uncommittedDiff = wu.code === 0 ? (wu.stdout ?? '') : '';
  const utR = await runGit(system, wt.worktreePath, ['ls-files', '--others', '--exclude-standard', ...lsPathspec]);
  untracked = utR.code === 0
    ? utR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
    : [];
  if (uncommittedDiff.trim()) {
    // Append uncommitted section; separator is visually distinct from any diff
    // marker (starts with @@@ not @@ ) so indexDiffLines treats it as body text.
    full = full + '@@@ uncommitted working tree changes (git diff HEAD) @@@\n' + uncommittedDiff;
  }

  const totalBytes = Buffer.byteLength(full, 'utf8');
  // Split into real diff lines, dropping the single trailing newline's empty tail.
  const lines = full.length ? full.split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const totalLines = lines.length;
  const startLine = startAt;

  const idx = indexDiffLines(lines);
  const allPaths = idx.files.map(f => f.path).filter((p): p is string => !!p);
  const cu = capPathList(untracked, sideListChars);

  const meta: {
    project: string; worktree: string; baseRef: string; head: string | null;
    contextLines: number; offset: number; truncated: boolean; nextOffset: number | null;
    totalLines: number; totalBytes: number; hasUncommittedChanges: boolean; untracked: string[];
    untrackedTruncated?: boolean; untrackedTotal?: number; ahead: number | null; lineTruncated?: boolean;
    includedFiles?: string[]; includedFilesTruncated?: boolean; includedFilesTotal?: number;
    omittedFiles?: string[]; omittedFilesTruncated?: boolean; omittedFilesTotal?: number;
  } = {
    project, worktree: wt.worktreeName, baseRef: ref, head,
    contextLines: ctx,
    offset: startLine,
    truncated: false,
    nextOffset: null,
    totalLines,
    totalBytes,
    hasUncommittedChanges: uncommittedDiff.trim().length > 0,
    untracked: cu.kept,
    ...(cu.truncated ? { untrackedTruncated: true, untrackedTotal: cu.total } : {}),
    ahead,
  };
  // The page gets whatever one result has left once the metadata is at its
  // WIDEST: a cut line, both file lists at their cap (a placeholder string whose
  // JSON is exactly that long), and the longer of the two truncated/nextOffset
  // spellings — {true, <largest n>} or {false, null}, which one depends on the
  // digits of n.
  // JSON has no result budget to share: the page ceiling is the cap.
  let pageCap: number;
  if (limits.resultBudget === null) {
    pageCap = pageBudget;
  } else {
    const capPlaceholder = 'x'.repeat(sideListChars - 2);
    const widestOf = (truncated: boolean, nextOffset: number | null) => JSON.stringify({
      ...meta, truncated, nextOffset, lineTruncated: true,
      includedFiles: capPlaceholder, includedFilesTruncated: true, includedFilesTotal: allPaths.length,
      omittedFiles: capPlaceholder, omittedFilesTruncated: true, omittedFilesTotal: allPaths.length,
    }).length;
    const widest = Math.max(widestOf(true, totalLines), widestOf(false, null));
    pageCap = limits.resultBudget - widest - 64;
  }
  const { diff, cutoff, lineTruncated } = paginateDiff(lines, startLine, pageCap, idx);
  // `truncated` means more pages remain after this one; drain by re-calling
  // with offset:nextOffset until truncated:false.
  const truncated = cutoff < totalLines;
  meta.truncated = truncated;
  meta.nextOffset = truncated ? cutoff : null;
  if (lineTruncated) meta.lineTruncated = true;
  // Explicit truncation metadata: which files this page covers vs omits.
  if (truncated) {
    const included = new Set<string>();
    for (let i = startLine; i < cutoff; i++) {
      const fi = idx.fileOf[i];
      if (fi >= 0 && idx.files[fi].path) included.add(idx.files[fi].path);
    }
    const inc = capPathList(allPaths.filter(p => included.has(p)), sideListChars);
    const om = capPathList(allPaths.filter(p => !included.has(p)), sideListChars);
    meta.includedFiles = inc.kept;
    if (inc.truncated) { meta.includedFilesTruncated = true; meta.includedFilesTotal = inc.total; }
    meta.omittedFiles = om.kept;
    if (om.truncated) { meta.omittedFilesTruncated = true; meta.omittedFilesTotal = om.total; }
  }
  // Metadata block + a separate raw, un-escaped diff text block.
  return dualResult({ ...meta, body: diff }, () => textPayload(meta, diff));
}

// ---------- mutating: worktrees ----------

export async function createWorktree(
  { project, baseWorktree, name, lock }: { project: string; baseWorktree?: string; name?: string; lock?: boolean },
) {
  return toMcpWorktree(await fsCreateWorktree(project, { baseWorktree, name, lock }));
}

// Queued for the PostToolUse hook of a successful delete_worktree call (setting
// on by default; src/toolResultNudges.ts). The conductor's
// landing renewal trigger, stated in full because renew_session's schema may
// not be loaded when this arrives; the context-renewal convention carries none.
export const LANDING_RENEW_NUDGE =
  "This worktree's work has landed. If more work follows in this session — workers still in flight, queued cards, further steps of your plan — send your landing report, then call `renew_session` as this turn's last call. Don't renew if this landing ends the work or little of your history concerns now-landed work.";

// The nudge text for a delete, or null. Never throws: the check must not be
// able to change the delete's outcome, and an unreadable check is no nudge.
async function landingRenewNudge(
  project: string, wt: WorktreeMeta | null, { instances, callerId }: McpCtx,
): Promise<string | null> {
  try {
    if (!getLandingRenewNudge() || !wt || !instances || !callerId) return null;
    if (!isConductorInstance(instances.liveForSession(callerId))) return null;
    return (await worktreeWorkLanded(project, wt)) ? LANDING_RENEW_NUDGE : null;
  } catch (err) {
    console.warn(`[mcp] landing renewal nudge check failed for '${project}':`, err);
    return null;
  }
}

export async function deleteWorktree({ project, worktree, force = false }: { project: string; worktree: string; force?: boolean }, ctx: McpCtx) {
  const { instances } = ctx;
  // Resolve ONCE, up front, and thread the canonical name through every
  // consumer below: idsForWorktree and listDependentWorktrees are exact
  // in-memory compares, so a bare slug would silently see no attached
  // instances and no dependents — skipping both guards, and under force
  // yanking the directory out from under live workers. Reused for the dirty
  // check further down, so this is one resolution, not two.
  const wt = await getWorktree(project, worktree);
  // The user's lock refuses an agent's delete, and it is the ONE refusal here
  // that force does not override: it precedes the attached-instance check and
  // the whole `!force` block, so force reaches neither the kill nor
  // removeWorktree. removeWorktree itself stays lock-agnostic — it is also the
  // human's REST delete, which the lock deliberately leaves alone. An unknown
  // name falls through to removeWorktree's 404.
  if (wt?.locked === true) return worktreeLockedRefusal(wt, 'deleting');
  const wtName = wt?.worktreeName ?? worktree;
  let running: InstanceLike[] = [];
  if (instances) {
    running = instances.idsForWorktree(project, wtName)
      .map(id => instances.get(id))
      .filter((i): i is InstanceLike => !!i && !!i.proc);
    // Expected business refusal (not a fault): attached live instance.
    if (running.length > 0 && !force) {
      return {
        ok: false,
        code: 'WORKTREE_ATTACHED',
        reason: `worktree '${worktree}' has ${running.length} running instance(s) — kill them first or pass force=true`,
      };
    }
  }
  // Expected business refusals: another worktree is based on this one, or
  // uncommitted changes. Pre-checked here so they return soft rather than
  // throwing out of removeWorktree (which stays as a true-fault backstop,
  // called with force below, and is also what covers the REST delete path).
  if (!force) {
    // Dependents first: a clean tree does not unblock this one.
    const dependents = await listDependentWorktrees(project, wtName);
    if (dependents.length > 0) return dependentsRefusal(worktree, dependents, 'deleting');
    if (wt) {
      const sys = await resolveSystem(project);
      const dirty = await worktreeDirtyLines(sys, wt.worktreePath);
      // A check that FAILED is not a check that passed — see removeWorktree's
      // twin guard. Unknown refuses; force is still the deliberate override.
      if (!dirty.ok) {
        return {
          ok: false,
          code: 'WORKTREE_DIRTY_UNKNOWN',
          reason: `could not check whether worktree '${worktree}' has uncommitted changes on system `
            + `'${sys.id}' — refusing rather than deleting a worktree cc has not measured; `
            + `pass force=true to delete it anyway`,
        };
      }
      if (dirty.lines.length > 0) {
        return {
          ok: false,
          code: 'WORKTREE_DIRTY',
          reason: `worktree '${worktree}' has uncommitted changes — commit / discard them, or pass force=true`,
        };
      }
    }
  }
  if (force && running.length > 0) {
    await Promise.all(running.map(i => i.kill({ graceMs: 300 }).catch(() => {})));
  }
  // Checked BEFORE the removal (it reads the branch), queued only once the
  // removal succeeded.
  const landingNudge = await landingRenewNudge(project, wt, ctx);
  let removed: Awaited<ReturnType<typeof removeWorktree>>;
  try {
    removed = await removeWorktree(project, wtName, { force });
  } catch (e) {
    // The project's delete hook failed (carrying its report), or something other
    // than a checkout sits at its path: expected refusals force cannot clear.
    const err = e as Error & { code?: string; preWorktreeDelete?: unknown };
    if (err.code === 'PRE_DELETE_HOOK_FAILED') {
      return { ok: false, code: err.code, reason: err.message, preWorktreeDelete: err.preWorktreeDelete };
    }
    if (err.code === 'CHECKOUT_NOT_A_DIRECTORY') return { ok: false, code: err.code, reason: err.message };
    throw e;
  }
  queueCallerNudge(ctx, landingNudge);
  return { project, worktree: wtName, preWorktreeDelete: removed.preWorktreeDelete };
}

export async function syncWorktree({ project, worktree }: { project: string; worktree: string }) {
  const wt = await requireWorktree(project, worktree);
  // Resolve once and pass the canonical name down (same reason as deleteWorktree).
  return fsSyncWorktree(project, wt.worktreeName);
}

export async function mergeWorktree({ project, worktree, allowDirty }: { project: string; worktree: string; allowDirty?: boolean }) {
  // The canonical-name lookup is store-derived — listWorktrees degrades an
  // unreachable system to an unfiltered listing — so it never raises a system
  // refusal: an unregistered name 404s listing the real worktrees whatever the
  // system's state, and an unreachable system on a registered one is converted
  // to SYSTEM_UNREACHABLE by mergeWorktreeIntoParent below.
  const wt = await requireWorktree(project, worktree);
  // The behind-guard now lives inside mergeWorktreeIntoParent (shared with the
  // REST route); map its typed refusal to this surface's exact wording.
  const result = await mergeWorktreeIntoParent(project, wt.worktreeName, { allowDirty: allowDirty === true });
  if (!result.ok && result.code === 'WORKTREE_BEHIND') {
    return {
      ok: false,
      code: 'WORKTREE_BEHIND',
      reason: `worktree is behind '${result.baseBranch}' by ${result.behind} commit(s) — call sync_worktree first to fast-forward / rebase`,
    };
  }
  return result;
}

// ---------- workspaces ----------
// Workspaces are sidebar-organisation primitives — registered names plus
// a `workspace` field per project. The registry persists independently
// of membership so an empty workspace still shows up. These tools mirror
// the REST endpoints in src/routes/projects.ts and src/routes/workspaces.ts (PUT /projects/:name/workspace,
// POST/PUT/DELETE /workspaces, GET /workspaces) so a conductor can set
// up its own organisation alongside the human.

export async function listWorkspaces() {
  const rows = await summarizeWorkspaces();
  // The text view stays the bare array it always was; JSON results are objects.
  return dualResult({ workspaces: rows }, () => rows);
}

export async function createWorkspace({ name }: { name: string }) {
  return fsAddWorkspace(name);
}

export async function deleteWorkspace({ name }: { name: string }) {
  return fsRemoveWorkspace(name);
}

export async function renameWorkspace({ oldName, newName }: { oldName: string; newName: string }) {
  return fsRenameWorkspace(oldName, newName);
}

// Assign or clear a project's workspace: the twin of the REST PUT, both on
// setProjectWorkspace (projectRegistry.ts). `workspace: null` or "" clears it, a new
// name is auto-registered, and `.conduct` is refused.
export async function setProjectWorkspace({ project, workspace }: { project: string; workspace?: string | null }) {
  if (typeof project !== 'string' || !project) throw new Error('project required');
  const result = await fsSetProjectWorkspace(project, workspace);
  return { project, workspace: result.workspace };
}

// Change which TARGET of its system a project is on, or clear it back to the
// provider's own default with remoteId:null (or "").
//
// The twin of the REST PUT, calling the same setProjectRemote — which is where
// the guard lives, so neither surface can be built without it. `instances` is
// the manager this module already holds for kill_instance/spawn_instance, and
// supplying it is this caller's half of that guard's contract.
export async function setProjectRemote(
  { project, remoteId }: { project: string; remoteId?: string | null },
  { instances }: McpCtx,
) {
  if (typeof project !== 'string' || !project) throw new Error('project required');
  return fsSetProjectRemote(
    project,
    remoteId === '' || remoteId === undefined ? null : remoteId,
    { liveInstanceIds: () => (instances ? instances.sessionIdsForProject(project) : []) },
  );
}

// ---------- create / introspect ----------

// ONE line per create or adopt, outside every loop, on the single flag — a
// per-entry line would be N lines per event, which is the class card 2026-0281
// landed.
// Emitted AFTER the operation succeeds, because the marker clause names an
// artifact only a success produces: a refused create or adopt (a duplicate
// name, an unreachable placement) writes no marker, so a line naming "its
// CONVENTIONS.md marker" would send an operator looking for a file that was
// never written.
// It names the PROJECT because that is the only identifier available: the
// flag carries no cause, and the lost plugin slug is unreachable from here
// (the catalog's extraProvider is opaque and never reports what failed).
// A `may`, because the flag fans out to every convention scope and so fires
// even when the project scope lost nothing (card 2026-0282 §2, the no-loss
// arm). No remedy, because the two degrade sources clear differently — a
// compose-sourced one by itself, a scan-sourced one only via Rescan or
// disabling the plugin — and the flag cannot tell them apart.
// Create and adopt only, on purpose: `ensureProjectConventionsMd`'s regeneration
// sweep reaches the same composition once per project and would emit a line for
// every project a degrade cannot possibly have touched.
// Adopt calls it only when the selection names slugs: an omitted or `none`
// selection composes no project convention, so neither clause can apply.
function warnDegradedComposition(op: 'createProject' | 'adoptProject', name: string): void {
  console.warn(`${op}: project '${name}' composed over a DEGRADED convention catalog — a plugin's project conventions may be missing from its CONVENTIONS.md marker, and no later regeneration adds them back; a one-time scaffold directive may not have been emitted at all, and nothing reissues one`);
}

// The placement triple and the two convention fields are typed `unknown`,
// matching `fsCreateProject` and `placementDisclosure`: both surfaces take
// these straight off a request body (`POST /api/projects` delegates here), and
// `validatePlacementInput` and `creationSelection` are what narrow them — a
// `string | undefined` here would be a claim neither caller can make.
export async function createProject({ name, conventions, noProjectConventions, system, remoteId, systemPath }: {
  name: string; conventions?: unknown; noProjectConventions?: unknown; system?: unknown; remoteId?: unknown; systemPath?: unknown;
}, { capabilities = hostPlatform.capabilities }: { capabilities?: PlatformCapabilities } = {}) {
  const selection = creationSelection({ conventions, noProjectConventions });
  if (remotePlacementRefused(capabilities, system)) throw capabilityRefusal('remoteSystems');
  const { text: conventionsDoc, degraded } = await composeProjectConventionsDocWithMeta(selection, {
    system: placementDisclosure(system, systemPath),
  });
  const scaffold = await composeProjectScaffold(name, slugsOf(selection));
  const created = await fsCreateProject(name, { conventionsDoc, system, remoteId, systemPath });
  if (degraded) warnDegradedComposition('createProject', name);
  // The scaffold directive is RETURNED, not persisted — fold it into your FIRST
  // send_prompt to the project's first worker (see create_project's description).
  return { ...created, ...(scaffold ? { scaffold } : {}) };
}

// Same shape as createProject: the selection and the scaffold are checked and
// composed here, before anything is registered, so both surfaces (the MCP tool
// and POST /api/projects/external) share one implementation. A bad selection is
// a SOFT refusal, like every other adopt refusal; the scaffold rides on `ok:true`
// only and is never persisted.
export async function adoptProject({ name, path: targetPath, system, remoteId, onStaleRecord, conventions, noProjectConventions }: {
  name: unknown; path: unknown; system?: unknown; remoteId?: unknown; onStaleRecord?: unknown; conventions?: unknown; noProjectConventions?: unknown;
}, { capabilities = hostPlatform.capabilities }: { capabilities?: PlatformCapabilities } = {}) {
  let selection: ProjectConventionSelection;
  let scaffold: string;
  try {
    selection = creationSelection({ conventions, noProjectConventions });
    scaffold = await composeProjectScaffold(name as string, slugsOf(selection), { adopted: true });
  } catch (e) {
    if ((e as { statusCode?: unknown })?.statusCode !== 400) throw e;
    return { ok: false as const, code: errCode(e) ?? 'INVALID_CONVENTIONS', reason: errMsg(e) };
  }
  if (remotePlacementRefused(capabilities, system)) return capabilitySoftRefusal('remoteSystems');
  const degraded = slugsOf(selection).length > 0 && (await getProjectConventionsCatalog()).degraded === true;
  const result = await fsAdoptProject(name, targetPath, { system, remoteId, onStaleRecord, selection });
  if (!result.ok) return result;
  if (degraded) warnDegradedComposition('adoptProject', name as string);
  return { ...result, ...(scaffold ? { scaffold } : {}) };
}

// Both listings return an OBJECT, not the bare array, so the catalog's
// `degraded` flag can ride along: `Array.prototype.map` does not carry an
// array's own property, and neither does `JSON.stringify` — which is exactly
// what the tools/call dispatcher applies to a non-text result
// (src/mcp/server.ts). So the flag was dropped twice over, and a conductor read
// a short list during an outage as the complete one (card 2026-0282).
//
// `incomplete` is PRESENT ONLY WHEN DEGRADED — its presence is the signal, so a
// healthy result is the array it always was under one new key and the tool
// descriptions (system-prompt text, paid every session) stay unchanged. The
// `{conventions, …}` shape follows `list_playbooks`' `{playbooks, errors}`.
//
// ONE SENTENCE PER SURFACE, deliberately not a shared constant: the two are
// independent messages, each read alone, and only one of them is about
// something committed. `degraded === true` rather than a truthiness test
// because getCatalog() always sets the property (src/fragmentCatalog.ts).
//
// Neither sentence may assert that anything IS missing: the flag fans out to
// every convention scope and carries no cause, so it fires on this surface for
// an outage that cost this surface nothing. A leading "may" is not enough — it
// governs only the clause it opens — so the consequence clause is phrased
// CONDITIONALLY on the loss ("whatever is missing here…"), which is vacuous in
// the no-loss arm instead of false in it.
export async function listProjectConventions() {
  const catalog = await getProjectConventionsCatalog();
  const conventions = catalog.map(({ slug, name, description, builtin, scaffold }) => ({ slug, name, description, builtin, hasScaffold: !!scaffold }));
  return catalog.degraded === true
    ? {
      conventions,
      incomplete: "May be incomplete — cc could not read a plugin's conventions and cannot tell those apart from conventions that are absent; whatever is missing here cannot appear in the line-1 CONVENTIONS.md marker of a project created from this list either, and no later regeneration adds it back.",
    }
    : { conventions };
}

export async function listConductorConventions() {
  const [catalog, enabled] = await Promise.all([getConductorConventionsCatalog(), getConductorSelection()]);
  const on = new Set(enabled);
  const conventions = catalog.map(({ slug, name, description, builtin }) => ({
    slug, name, description, builtin, enabled: on.has(slug),
  }));
  return catalog.degraded === true
    ? {
      conventions,
      incomplete: "May be incomplete — cc could not read a plugin's conventions and cannot tell those apart from conventions that are absent; nothing here is committed, because the conductor role document is recomposed from this catalog on every spawn.",
    }
    : { conventions };
}

// reconstructMessages / buildMessageFromRing / mergeRecentWithDisk /
// capBlockInput / hasPlanOrQuestions / ringTurnIndex / bondTrailingTurn
// (+ capText / MSG_TEXT_CAP) live in ./messageReconstruction.ts, imported above.
// isTextBearing stays here — it's a handler-side filter, not part of the
// reconstruction engine.
function isTextBearing(m: ReconMessage): boolean {
  return m.text.length > 0 || !!m.narration || hasPlanOrQuestions(m);
}

// Boundary line prefixed into each get_recent_messages body when more than one
// message is returned, so consecutive raw text blocks (content[k+1]) never
// visually run together. Presentation-only — meta's textChars/index already
// describe the raw prose.
function messageBoundaryHeader(index: number, total: number, msgId: string, textChars: number): string {
  return `--- message ${index + 1}/${total} · ${msgId} · ${textChars} chars ---`;
}

// Render an AskUserQuestion payload into the get_recent_messages body, index-
// numbered so a reader can answer_question by index against the SAME array
// (answer_question re-derives it independently from the ring — see its
// handler — this is just a readable rendering of that same shape).
function renderQuestions(questions: Question[]): string {
  const lines = ['--- questions ---'];
  questions.forEach((q, i) => {
    const headerSuffix = q.header ? ` · header: ${q.header}` : '';
    lines.push(`${i + 1}. ${q.question ?? ''} (multiSelect: ${!!q.multiSelect})${headerSuffix}`);
    for (const opt of q.options ?? []) {
      lines.push(`   - ${opt.label ?? ''}${opt.description ? `: ${opt.description}` : ''}`);
    }
  });
  return lines.join('\n');
}

// Assemble a message's body from its prose/narration/plan/questions segments,
// ordered by the arrival-order seq messageReconstruction.ts records (textSeq/
// narrationSeq/planSeq/questionsSeq) — NOT hardcoded prose-then-plan — so the
// body reflects the order those blocks actually occurred in the turn. A segment
// missing its seq (shouldn't happen) sorts last rather than throwing. Narration
// rides under its own `--- narration ---` header so a reader never takes the
// worker's progress note for its answer.
//
// `questionsText` / `narrationText`, when given, replace the rendered questions
// segment / the narration — the result-budget fit and the forward pass capped
// renderings (renderRecentMessages, renderForwardFrame).
function renderMessageBody(m: ReconMessage, cappedText: string, questionsText?: string, narrationText?: string): string {
  const segments: Array<{ pos: number; text: string }> = [];
  if (cappedText) segments.push({ pos: m.textSeq ?? Infinity, text: cappedText });
  if (m.narration) segments.push({ pos: m.narrationSeq ?? Infinity, text: `--- narration ---\n${narrationText ?? m.narration}` });
  if (m.plan || m.planPath) {
    // The header names the plan file when one backs this plan, so a fresh
    // worker can be handed the document itself rather than a paraphrase.
    const header = m.planPath ? `--- plan · saved to ${m.planPath} ---` : '--- plan ---';
    segments.push({ pos: m.planSeq ?? Infinity, text: m.plan ? `${header}\n${m.plan}` : header });
  }
  if (m.questions) segments.push({ pos: m.questionsSeq ?? Infinity, text: questionsText ?? renderQuestions(m.questions) });
  segments.sort((a, b) => a.pos - b.pos);
  return segments.map(s => s.text).join('\n');
}

// The forward size cap (MSG_TEXT_CAP, same as get_recent_messages) still
// applies to each message's prose. Where it bites, splice an honest marker
// into that message's prose before rendering: the receiving worker — not the
// conductor, which has no lever to raise the cap or re-forward differently —
// is the party who needs to know, and the marker must say whether a recovery
// route exists (the plan file, when one backs the plan) without implying the
// path recovers the cut prose itself.
function forwardTruncationMarker(planPath: string | undefined): string {
  return planPath
    ? '--- [truncated: this message\'s prose exceeded the forward size cap and was cut here. The plan ' +
      `document at ${planPath} is complete — read it. The cut prose itself is not recoverable from your ` +
      'side; ask the orchestrator rather than inferring it.] ---'
    : '--- [truncated: this message\'s prose exceeded the forward size cap and was cut here. The ' +
      'remainder is not recoverable from your side — ask the orchestrator rather than inferring it.] ---';
}

// Compose a send_prompt({forward}) prompt. The frame layout (header, footer,
// boundary lines, blank-line joins) is owned by shared/forwardFrame.ts, which
// the conversation view parses back to render the forward bubble; this
// function only renders the per-message bodies. They reuse renderMessageBody
// — the SAME renderer get_recent_messages uses — so a forwarded plan/questions
// body is never forked or re-derived. Per-message prose is capped
// and truncation-marked BEFORE rendering, so the marker rides inside the body
// like any other segment.
function renderForwardFrame(messages: ReconMessage[], guidingText: string): string {
  const bodies = messages.map(m => {
    const capped = capText(m.text ?? '', MSG_TEXT_CAP);
    const prose = capped.truncated
      ? (capped.text ? `${capped.text}\n${forwardTruncationMarker(m.planPath)}` : forwardTruncationMarker(m.planPath))
      : capped.text;
    return renderMessageBody(m, prose, undefined, m.narration ? capText(m.narration, MSG_TEXT_CAP).text : undefined);
  });
  return buildForwardFrame({ messages: bodies, instruction: guidingText });
}

// Return the most recent N assistant messages as joined text + structured
// blocks, so a coordinating agent can read what a worker said without parsing
// the raw event stream. `count` defaults to 1, clamped to [1, 50].
//
// RING-FIRST, DISK-FALLBACK-ON-DEMAND: served from the in-memory ring on the
// hot path; only when the ring's retained tail can't satisfy the requested
// recent TEXT messages (tool-event volume evicted them) AND the ring has been
// trimmed do we read back into the on-disk transcript — so ring eviction never
// produces a false-empty result. Output is the multi-block payload: a metadata
// block + one raw text body per message (block k+1 ↔ messages[k]).
//
// NARRATION (src/narration.ts) is in every body by default as a
// `--- narration ---` segment, counted by meta's narrationChars: never a
// blocks[] entry, never gated by includeThinking, and enough on its own to make
// a message text-bearing.
//
// DEFAULT-CALL BONDING: when `count` was omitted (not merely passed as 1), a
// turn can split its prose and its ExitPlanMode/AskUserQuestion tool call
// across separate assistant messages (the CLI starts a fresh message after the
// tool_result denial), and the trailing prose can itself span 2+ messages. If
// the last message is pure prose, the selection is bonded back to the nearest
// preceding plan/question message and spans from it through the end of that
// turn (see bondTrailingTurn). The walk-back is scoped to the current turn via
// the ring's turn_end seqs, so a plan from a previous turn is never pulled in.
// A message that already carries its own plan/questions is returned alone.
// Explicit `count` (including `count:1`) is always literal.
//
// RESULT BUDGET (this MCP path only — send_prompt's forward and the idle-wake
// fold are not MCP results and keep the plain selection + caps): a rendering
// over MCP_RESULT_CHAR_BUDGET is fitted in stages, stopping at the first that
// fits — (1) as built; (2) re-rendered with every string (prose, narration, plan,
// questions, block inputs, thinking) capped shorter, halving down to TOOL_ARG_VALUE_CAP, each
// cut flagged by its existing field or planTruncated/questionsTruncated; (3) the oldest messages
// dropped, a plan/questions message last, reported as omittedForBudget + hint;
// and if the one message left still overflows, its trailing blocks dropped
// (blocksOmitted on that entry).
export async function getRecentMessages(args: McpArgs, ctx: McpCtx) {
  const a = args as { sessionId: string; count?: number; includeToolCalls?: boolean; includeThinking?: boolean };
  const sel = await selectRecentMessages(a, ctx);
  if ('soft' in sel) return sel.soft;
  const verbatim = a.includeToolCalls === true;
  const limits = ctx.limits ?? TEXT_LIMITS;
  // JSON: built once, unfitted — each message's body rides on its own entry as
  // `text`, with no text-block boundary line (the entry already carries index,
  // msgId and textChars).
  if (ctx.format === 'json') {
    const r = renderRecentMessages(sel, verbatim, undefined, limits, { boundaryHeaders: false });
    const metaMessages = r.meta.messages as Array<Record<string, unknown>>;
    return { ...r.meta, messages: metaMessages.map((m, i) => ({ ...m, text: r.bodies[i] })) };
  }
  const budget = limits.resultBudget ?? Infinity;
  const fits = (r: { meta: Record<string, unknown>; bodies: string[] }) =>
    payloadChars(r.meta, r.bodies) <= budget;

  let r = renderRecentMessages(sel, verbatim);
  if (fits(r)) return textPayload(r.meta, r.bodies);
  for (let cap = MSG_TEXT_CAP / 2; cap >= TOOL_ARG_VALUE_CAP; cap /= 2) {
    r = renderRecentMessages(sel, verbatim, cap);
    if (fits(r)) return textPayload(r.meta, r.bodies);
  }

  const messages = sel.messages.slice();
  let omitted = 0;
  while (messages.length > 1 && !fits(r)) {
    const i = messages.findIndex(m => !hasPlanOrQuestions(m));
    messages.splice(i < 0 ? 0 : i, 1);
    omitted++;
    r = renderRecentMessages({ ...sel, messages }, verbatim, TOOL_ARG_VALUE_CAP);
  }
  if (omitted > 0) {
    const prior = typeof r.meta.hint === 'string' ? ` ${r.meta.hint}` : '';
    r.meta.omittedForBudget = omitted;
    r.meta.hint = `${omitted} older message(s) omitted to fit one MCP result — pass a smaller count, or read them via get_transcript.${prior}`;
  }
  const last = (r.meta.messages as Array<Record<string, unknown>>)[0];
  const blocks = Array.isArray(last?.blocks) ? last.blocks : [];
  for (let k = blocks.length - 1; k >= 0 && !fits(r); k--) {
    last.blocks = blocks.slice(0, k);
    last.blocksOmitted = blocks.length - k;
  }
  return textPayload(r.meta, r.bodies);
}

// Resolve + reconstruct + bond the recent assistant messages for a session,
// WITHOUT rendering them — the selection half of get_recent_messages, split out
// so send_prompt's `forward` can reuse the exact same selection (decision 2:
// no separate count/range selector — forward always gets this default
// selection) without re-deriving it. Module-private: both callers live in this
// file. `ring` rides along so a caller can compute meta.retained.lastSeq the
// same way buildRecentMessages does; `requested` is the clamped `n` a caller
// needs for the `messages.length < n` short-result test.
//
// Both callers resolve through getInstOrDisk, so a retired session is served
// from its transcript on the read AND on the forward. What keeps a forward
// source governed is not liveness but the playbook gate, which checks it
// against its own stage from the playbook projection (checkForwardSource,
// ../playbooks.ts) — a projection that never asked whether a process is
// running.
async function selectRecentMessages(
  { sessionId, count, includeToolCalls = false, includeThinking = false }: {
    sessionId: string; count?: number; includeToolCalls?: boolean; includeThinking?: boolean;
  },
  { instances }: McpCtx,
): Promise<{
  sessionId: string;
  trimmedBefore: number;
  ring: UiEvent[];
  messages: ReconMessage[];
  source: string;
  omittedToolOnly: number;
  requested: number;
  // Is there a PROCESS behind this selection? Not the same question as
  // `source`, which says where the bytes came from — a live worker whose ring
  // evicted the range also reports source:'disk'. Callers that phrase a result
  // in terms of what the worker will do next ("still working", "wait for its
  // next turn_end", "the agent is active") must branch on THIS: a retired
  // session will never act again, and telling a conductor to wait on one
  // stalls it forever.
  live: boolean;
} | { soft: SoftRefusal }> {
  const r = await getInstOrDisk(instances, sessionId);
  if ('soft' in r) return r;
  const isDefaultCount = count === undefined;
  const n = Math.max(1, Math.min(typeof count === 'number' && Number.isInteger(count) ? count : 1, 50));
  // A defaulted call may bond in one preceding plan/question message, so the
  // ring must satisfy n+1 text messages before we trust it over disk.
  const bondNeed = isDefaultCount ? n + 1 : n;

  if ('disk' in r) {
    const sel = await loadDiskSelection({ place: r.disk.place, backingSessionId: r.disk.backingSessionId, includeThinking });
    const all = sel ? sel.messages : [];
    const filtered = includeToolCalls ? all : all.filter(isTextBearing);
    let messages = filtered.slice(-n);
    // Same bond as the ring path, over disk-side turn boundaries (the CLI
    // never persists turn_end — see diskTurnIndex).
    if (isDefaultCount && messages.length === 1 && sel) {
      messages = bondTrailingTurn(filtered, sel.turnIndex);
    }
    return {
      sessionId: r.disk.sessionId, trimmedBefore: 0, ring: [], messages, source: 'disk',
      omittedToolOnly: includeToolCalls ? 0 : (all.length - filtered.length), requested: n,
      live: false,
    };
  }

  const inst = r.inst;
  const ring = inst.ringSnapshot();
  let all = reconstructMessages(ring, includeThinking);
  let source = 'ring';

  // Disk-fallback only when the ring genuinely can't satisfy the request.
  const ringSatisfies = (includeToolCalls ? all : all.filter(isTextBearing)).length >= bondNeed;
  if (!ringSatisfies && inst.sessionId && inst.ring.trimmedBefore > 0) {
    const merged = await mergeRecentWithDisk(inst, all, includeThinking);
    if (merged) { all = merged; source = 'disk'; }
  }

  const filtered = includeToolCalls ? all : all.filter(isTextBearing);
  let messages = filtered.slice(-n);
  // A defaulted single-message slice bonds back to the turn's plan/question
  // message and spans through the end of the turn (turn-scoped via the ring's
  // turn_end seqs). See bondTrailingTurn.
  if (isDefaultCount && messages.length === 1) {
    messages = bondTrailingTurn(filtered, ringTurnIndex(ring));
  }
  const omittedToolOnly = includeToolCalls ? 0 : (all.length - filtered.length);

  return {
    sessionId: inst.sessionId as string, trimmedBefore: inst.ring.trimmedBefore,
    ring, messages, source, omittedToolOnly, requested: n, live: true,
  };
}

// Core of get_recent_messages: resolve the session, reconstruct + bond + cap the
// recent assistant messages, and return `{ meta, bodies }` (or `{ soft }` for a
// soft-refusal). Split out so the idle-wake-callback can fold the
// SAME content a default get_recent_messages call returns into its stub without
// re-deriving the selection/bonding logic. `getRecentMessages` wraps this in a
// textPayload; the wake path flattens it (see src/mcp/content.ts flattenPayload).
export async function buildRecentMessages({ sessionId, count, includeToolCalls = false, includeThinking = false }: {
  sessionId: string; count?: number; includeToolCalls?: boolean; includeThinking?: boolean;
}, ctx: McpCtx): Promise<{ meta: Record<string, unknown>; bodies: string[] } | { soft: SoftRefusal }> {
  const sel = await selectRecentMessages({ sessionId, count, includeToolCalls, includeThinking }, ctx);
  if ('soft' in sel) return sel;
  return renderRecentMessages(sel, includeToolCalls);
}

// The rendering half of buildRecentMessages. `stringCap`, when set, caps every
// string the result carries — prose, narration (narrationTruncated), the plan
// text (planTruncated), the rendered questions (questionsTruncated), tool inputs
// and thinking — below their usual
// MSG_TEXT_CAP; unset, the rendering is
// exactly the uncapped-by-budget one. Only getRecentMessages' budget fit sets it.
function renderRecentMessages(
  sel: Exclude<Awaited<ReturnType<typeof selectRecentMessages>>, { soft: SoftRefusal }>,
  includeToolCalls: boolean,
  stringCap?: number,
  limits: FormatLimits = TEXT_LIMITS,
  { boundaryHeaders = true }: { boundaryHeaders?: boolean } = {},
): { meta: Record<string, unknown>; bodies: string[] } {
  const { ring, messages, source, omittedToolOnly, requested: n, live } = sel;
  const trimmedBefore = sel.trimmedBefore;
  const textCap = stringCap ?? limits.msgTextCap ?? Infinity;
  const argCap = limits.toolArgValueCap ?? Infinity;

  // Multi-block: metadata block describes each message; one raw text block per
  // message carries its rendered body (prose + plan/questions, order-faithful
  // — see renderMessageBody), in order — block k+1 ↔ messages[k]. When more
  // than one message is returned, each body is prefixed with a boundary line
  // (messageBoundaryHeader) so consecutive raw text blocks never visually run
  // together. meta stays untouched either way: textChars/index/etc. always
  // describe the raw prose, not the decorated body. plan/questions CONTENT
  // lives only in the body now — meta carries just presence markers
  // (hasPlan/questionCount) so a caller scanning metadata across a multi-
  // message result can spot which index to read without opening every body.
  const bodies: string[] = [];
  const total = messages.length;
  const metaMessages = messages.map((m, index) => {
    const textChars = (m.text ?? '').length;
    const capped = capText(m.text ?? '', textCap);
    const plan = stringCap !== undefined && m.plan ? capText(m.plan, stringCap) : null;
    const questions = stringCap !== undefined && m.questions
      ? capText(renderQuestions(m.questions), stringCap) : null;
    const narration = m.narration ? capText(m.narration, textCap) : null;
    const rendered = renderMessageBody(plan ? { ...m, plan: plan.text } : m, capped.text, questions?.text, narration?.text);
    const body = total > 1 && boundaryHeaders
      ? messageBoundaryHeader(index, total, m.msgId, textChars) + (rendered ? `\n${rendered}` : '')
      : rendered;
    bodies.push(body);
    const entry: Record<string, unknown> = {
      index,
      msgId: m.msgId,
      hasToolUse: m.hasToolUse,
      textChars,
      textTruncated: capped.truncated,
    };
    if (m.promptedBy) entry.promptedBy = m.promptedBy;
    if (narration) {
      entry.narrationChars = (m.narration ?? '').length;
      entry.narrationTruncated = narration.truncated;
    }
    if (m.plan || m.planPath) entry.hasPlan = true;
    if (plan?.truncated) entry.planTruncated = true;
    if (m.planPath) entry.planPath = m.planPath;
    if (m.questions) entry.questionCount = m.questions.length;
    if (questions?.truncated) entry.questionsTruncated = true;
    if (m.blocks) entry.blocks = m.blocks.map(b => capBlockInput(b, includeToolCalls, textCap, argCap));
    return entry;
  });

  const lastSeq = ring.length ? ring[ring.length - 1]._seq : -1;
  const meta: Record<string, unknown> = {
    sessionId: sel.sessionId,
    messages: metaMessages,
    source,
    omittedToolOnly,
    // On the disk path this is {firstSeq:0, lastSeq:-1, trimmed:false} —
    // honest, since nothing is retained in memory.
    retained: { firstSeq: trimmedBefore, lastSeq, trimmed: trimmedBefore > 0 },
  };
  // Never a bare ambiguous result: when we couldn't fill the request, say why.
  // Every branch here is phrased for the session's ACTUAL state: on a retired
  // read there is no agent to be active and nothing more will arrive, so the
  // live wordings ("the agent is active", "...yet") would send a conductor off
  // to wait on a worker that cannot act again.
  if (messages.length < n) {
    if (omittedToolOnly > 0) {
      meta.hint = live
        ? `Showing ${messages.length} text message(s); ${omittedToolOnly} recent assistant message(s) had only tool calls — the agent is active. Pass includeToolCalls:true, or use get_transcript to inspect tool activity.`
        : `Showing ${messages.length} text message(s); this session is retired (no running process) and its last ${omittedToolOnly} assistant message(s) carry only tool calls — it stopped mid-work. Pass includeToolCalls:true, or use get_transcript to see what it had done.`;
    } else if (messages.length === 0) {
      meta.hint = !live
        ? 'This session is retired (no running process) and its transcript holds no assistant text messages. Nothing further will arrive.'
        : trimmedBefore > 0 && source !== 'disk'
          ? 'No assistant messages retained in memory and the session transcript was unavailable on disk. Try get_transcript.'
          : 'No assistant text messages have arrived yet.';
    }
  }
  return { meta, bodies };
}

// Read the top-level directory listing, hiding dotfiles by default.
// Used by project_status for a quick "what's in this dir?" snapshot.
// Errors return an empty list.
async function listTopLevelEntries(system: System, cwd: string): Promise<Array<{ name: string; kind: string }>> {
  try {
    const entries = await system.readDir(cwd);
    return entries
      .filter(e => !e.name.startsWith('.'))
      .map(e => ({ name: e.name, kind: e.kind === 'dir' ? 'dir' : (e.kind === 'file' ? 'file' : 'other') }))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch {
    return [];
  }
}

// Read-only project / worktree introspection. Returns the cwd, git state
// (branch + head + dirty + recent commits), top-level files, and — for
// worktrees — the mergeStatus + a diff stat vs the base branch.
export async function projectStatus({ project, worktree, logLimit = 20 }: { project: string; worktree?: string; logLimit?: number }, { limits = TEXT_LIMITS }: McpCtx = {}) {
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(project, worktree);
  const out: {
    project: string; worktree: string | null; cwd: string;
    files: Array<{ name: string; kind: string }>;
    // Absent alongside `gitRefusal`: git refused to say.
    isGitRepo?: boolean;
    gitRefusal?: string;
    unbornHead: boolean;
    branch?: string | null;
    head?: { sha: string | null; subject: string | null } | null;
    dirty?: string[];
    // `git status` did not answer. Absent on every ordinary read, so its
    // presence always means the dirty list below is missing rather than empty.
    dirtyUnknown?: true;
    dirtyTotal?: number;
    dirtyTruncated?: boolean;
    recentCommits?: string[];
    baseBranch?: string;
    baseSha?: string;
    mergeStatus?: { ahead: number | null; behind: number | null };
    diffStat?: string;
  } = {
    project,
    worktree: worktreeMeta?.worktreeName ?? null,
    cwd,
    files: await listTopLevelEntries(system, cwd),
    isGitRepo: false,
    unbornHead: false,
  };
  let repo: boolean;
  try { repo = await isGitRepo(system, cwd); }
  catch (e) {
    if (!isGitOwnershipRefusal(e)) throw e;
    // The files were listed without git; everything below needs it.
    delete out.isGitRepo;
    out.gitRefusal = (e as Error).message;
    return dualResult(out, () => textResult(renderProjectStatus(out)));
  }
  if (!repo) return dualResult(out, () => textResult(renderProjectStatus(out)));
  out.isGitRepo = true;
  out.unbornHead = await hasUnbornHead(system, cwd);
  // Branch (may be null on detached HEAD).
  const branchR = await runGit(system, cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  out.branch = branchR.code === 0 ? branchR.stdout.trim() || null : null;
  // HEAD sha + subject.
  const headR = await runGit(system, cwd, ['log', '-1', '--pretty=%H%n%s']);
  if (headR.code === 0) {
    const [sha, ...subj] = headR.stdout.trim().split('\n');
    out.head = { sha: sha ?? null, subject: subj.join('\n') || null };
  } else {
    out.head = null;
  }
  // Dirty lines (porcelain). For worktrees, filter out our own dotdir.
  //
  // A status that did NOT answer is reported as unknown, never as an empty
  // list: "nothing is dirty" is a positive claim about the tree, and rendering
  // it for a check that failed is the same read-side defect as the guards that
  // treated a failed check as a passed one. The realistic trigger is git's own
  // output fence firing on a pathological tree — precisely the tree least safe
  // to describe as clean.
  if (worktreeMeta) {
    const d = await worktreeDirtyLines(system, cwd);
    if (d.ok) out.dirty = d.lines; else out.dirtyUnknown = true;
  } else {
    const d = await runGit(system, cwd, ['status', '--porcelain']);
    if (d.code === 0) out.dirty = d.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    else out.dirtyUnknown = true;
  }
  // Cap the dirty list so a pathological working tree can't blow up the
  // response (mirrors project_read / project_diff's bounded-output pattern).
  // JSON lists it whole: git's output fence (GIT_OUTPUT_LIMIT_BYTES) bounds it.
  const dirty = out.dirty ?? [];
  const dirtyCap = limits.dirtyCap ?? Infinity;
  if (dirty.length > dirtyCap) {
    out.dirtyTotal = dirty.length;
    out.dirty = dirty.slice(0, dirtyCap);
    out.dirtyTruncated = true;
  } else {
    out.dirtyTruncated = false;
  }
  // Recent commits (oneline). Negative or 0 logLimit → skip.
  if (typeof logLimit === 'number' && Number.isInteger(logLimit) && logLimit > 0) {
    const logR = await runGit(system, cwd, ['log', `-${logLimit}`, '--pretty=%h %s']);
    out.recentCommits = logR.code === 0
      ? logR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
      : [];
  }
  // Worktree-only: mergeStatus + diff stat vs base.
  if (worktreeMeta) {
    out.baseBranch = worktreeMeta.baseBranch;
    out.baseSha = worktreeMeta.baseSha;
    out.mergeStatus = await getWorktreeMergeStatus(system, worktreeMeta).catch(() => ({ ahead: null, behind: null }));
    const diffR = await runGit(system, cwd, ['diff', '--stat', `${worktreeMeta.baseBranch}...HEAD`]);
    out.diffStat = diffR.code === 0 ? diffR.stdout.trim() : '';
  }
  return dualResult(out, () => textResult(renderProjectStatus(out)));
}

// Path-traversal-guarded file read. Path is project-relative; absolute
// paths or `..` segments that escape the project / worktree root are
// rejected. Caps at maxBytes (default per the projectRead param) so this stays cheap to
// call from an LLM loop. Returns text content with lineCount; binary
// files are reported as base64 (line params ignored for binary).
// Optional line params (text only): offset (1-based start line, default per projectRead),
// limit (max lines, default: to EOF), lineNumbers (cat-n prefix).
export async function projectRead({ project, worktree, relativePath,
  maxBytes, lineNumbers = false, offset = 1, limit }: {
  project: string; worktree?: string; relativePath: string;
  maxBytes?: number; lineNumbers?: boolean; offset?: number; limit?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new Error('relativePath required');
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error('relativePath must be project-relative (no absolute paths)');
  }
  const { cwd, system } = await resolveProjectCwd(project, worktree);
  const resolved = path.resolve(cwd, relativePath);
  // Path-traversal guard: resolved must stay under cwd.
  const rel = path.relative(cwd, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`relativePath escapes project root: ${relativePath}`);
  }
  const stat = await system.stat(resolved);
  if (!stat) {
    throw httpError(404, `file not found: ${relativePath}`);
  }
  if (stat.kind === 'dir') {
    throw new Error(`'${relativePath}' is a directory — use project_status to list it`);
  }
  if (stat.kind !== 'file') {
    throw new Error(`'${relativePath}' is not a regular file`);
  }
  // The schema bounds maxBytes to [1, limits.readBody] — the format's read cap,
  // also its default; validateArgs refuses anything larger, so nothing here
  // clamps it.
  const cap = maxBytes ?? limits.readBody;

  // Always read up to cap bytes first (preserves existing binary behaviour and
  // avoids loading huge files on the fast path).
  const buf = await system.readFileBytes(resolved, { length: Math.min(stat.size, cap) });
  const truncatedByBytes = stat.size > cap;

  // Best-effort text detection: probe for NULs in the first 4 KB (unchanged).
  const probe = buf.slice(0, Math.min(4096, buf.length));
  const isBinary = probe.includes(0);
  if (isBinary) {
    // Binary: line params ignored. Metadata block + a base64 body block.
    // Base64 grows 4/3, so the raw bytes are cut to 3/4 of the cap to keep
    // the ENCODED body within it.
    const rawCap = Math.floor(cap * 3 / 4);
    return readResult(
      { path: relativePath, size: stat.size, truncated: stat.size > rawCap, encoding: 'base64' },
      buf.subarray(0, rawCap).toString('base64'),
    );
  }

  // Fast path: no line params requested — preserve the byte-capped read.
  // lineCount reflects lines in the bytes we have; if truncated it may be
  // partial (the truncated flag already signals that to the caller).
  const lineParamsActive = lineNumbers || offset !== 1 || limit != null;
  // A cut with no newline in it means the FIRST line alone is longer than the
  // cap: that is the one mid-line cut, and it is served by the line path below
  // so it is signalled the same way whatever the params (marker, lineTruncated,
  // endLine).
  const firstLineOverCap = truncatedByBytes && !buf.includes(0x0a);
  if (!lineParamsActive && !firstLineOverCap) {
    const text = buf.toString('utf8');
    const rawLines = text.split('\n');
    const lineCount = text.endsWith('\n') ? rawLines.length - 1 : rawLines.length;
    // lineCountExact:false → the byte cap may have cut a partial final line.
    return readResult(
      { path: relativePath, size: stat.size, truncated: truncatedByBytes,
        encoding: 'utf8', lineCount, lineCountExact: !truncatedByBytes },
      text,
    );
  }

  // Slow path: line params active — read the full file for accurate line ops.
  const fullText = truncatedByBytes
    ? await system.readFile(resolved)
    : buf.toString('utf8');

  const allLines = fullText.split('\n');
  const hasTrailingNL = fullText.endsWith('\n');
  if (hasTrailingNL) allLines.pop(); // remove sentinel empty element
  const lineCount = allLines.length;

  const startIdx = typeof offset === 'number' && Number.isInteger(offset) && offset >= 1 ? offset - 1 : 0;
  const endIdx = typeof limit === 'number' && Number.isInteger(limit) && limit >= 1
    ? Math.min(startIdx + limit, lineCount)
    : lineCount;

  const slicedLines = allLines.slice(startIdx, endIdx); // empty [] if past EOF
  const startLine = startIdx + 1;

  // Reassemble under the byte cap, WHOLE LINES ONLY: a cut read ends on the
  // last line that fits, and endLine names it, so offset:endLine+1 continues
  // with nothing lost or repeated. The one exception is a single line longer
  // than the cap: it is cut mid-line with an in-band marker and lineTruncated
  // (it is then both the first and the last line served, and no cursor reaches
  // its remainder).
  const w = String(lineCount).length;
  const out: string[] = [];
  let bytes = 0;
  let truncated = false;
  let lineTruncated = false;
  for (let i = 0; i < slicedLines.length; i++) {
    const rendered = lineNumbers ? String(startLine + i).padStart(w) + '\t' + slicedLines[i] : slicedLines[i];
    const add = Buffer.byteLength(rendered, 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + add > cap) {
      truncated = true;
      if (out.length === 0) {
        // The marker rides only where it fits: the body never exceeds maxBytes,
        // and lineTruncated signals the cut either way.
        const marker = ` … [line cut: ${Buffer.byteLength(slicedLines[i], 'utf8')} bytes]`;
        const markerBytes = Buffer.byteLength(marker, 'utf8');
        out.push(markerBytes <= cap ? utf8Prefix(rendered, cap - markerBytes) + marker : utf8Prefix(rendered, cap));
        lineTruncated = true;
      }
      break;
    }
    out.push(rendered);
    bytes += add;
  }
  // endLine: last line number served; equals startLine when nothing is.
  const endLine = Math.max(startLine, startLine + out.length - 1);
  let content = out.join('\n');
  // Restore the trailing newline when the slice ends at the file's last line.
  if (!truncated && out.length > 0 && endLine >= lineCount && hasTrailingNL) {
    if (bytes + 1 <= cap) content += '\n';
    else truncated = true;
  }

  // Slow path read the full file, so lineCount covers the whole file.
  const meta: {
    path: string; size: number; truncated: boolean; encoding: string;
    lineCount: number; lineCountExact: boolean; lineTruncated?: boolean; startLine?: number; endLine?: number;
  } = {
    path: relativePath, size: stat.size, truncated, encoding: 'utf8',
    lineCount, lineCountExact: true,
  };
  if (lineTruncated) meta.lineTruncated = true;
  if (offset !== 1 || limit != null || truncated) {
    meta.startLine = startLine;
    meta.endLine = endLine;
  }
  return readResult(meta, content);
}

// project_read's two views of one read: the metadata block + the raw body
// block in text, one object with the body under `body` in JSON.
function readResult(meta: Record<string, unknown>, body: string): DualResult {
  return dualResult({ ...meta, body }, () => textPayload(meta, body));
}

// ---- project_bash / system_bash ----

const BASH_DEFAULT_TIMEOUT_MS = 120_000; // matches the built-in Bash tool's default
const BASH_MAX_TIMEOUT_MS = 600_000;     // matches the built-in Bash tool's documented max

export function clampBashTimeoutMs(timeout: unknown): number {
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) return BASH_DEFAULT_TIMEOUT_MS;
  return Math.min(timeout, BASH_MAX_TIMEOUT_MS);
}

// The command wrapped in claude's own restored shell environment, sourced with
// the same shell that produced the bundle (bundleShellKind).
async function claudeShellSpec(command: string): Promise<ExecSpec> {
  const bundlePath = await getShellEnvBundlePath();
  // Quoted: orchStoreRoot() derives from the user-configurable PROJECTS_ROOT.
  const wrapped = `source ${shQuote(bundlePath)} >/dev/null 2>&1; ${command}`;
  return bundleShellKind(bundlePath) === 'zsh'
    ? { argv: ['zsh', '--no-rcs', '-c', wrapped] }
    : { argv: ['bash', '--noprofile', '--norc', '-c', wrapped] };
}

// The post-exec half of project_bash / system_bash: the spawn-error payload, the
// truncation marker, and the metadata block. `place` is the identity fields the
// calling tool names its target by — {project, worktree, cwd} or
// {system, remoteId, cwd} — and is spread FIRST so the block an LLM reads as
// text leads with what the command ran against. Everything after it is
// placement-generic.
//
// `meta` is a Record rather than an inline type because the key set genuinely
// varies by caller; the fields this function itself sets are the typed half.
function bashPayload(place: Record<string, string | null>, r: ExecResult, outputCap: number): DualResult {
  if (r.spawnError) {
    const meta = { ...place, exitCode: null, durationMs: r.durationMs, error: true };
    const spawnError = r.spawnError;
    return dualResult({ ...meta, output: spawnError }, () => textPayload(meta, spawnError));
  }
  // headCapBytes admits the whole chunk that crosses it, so the retained output
  // can overshoot the cap by up to one chunk — cut it back here, where the
  // result budget is owed.
  const capped = utf8Prefix(r.output, outputCap);
  const truncated = r.truncated || capped.length < r.output.length;
  const output = truncated ? capped + '\n… [truncated at the output cap]' : r.output;
  const meta: Record<string, unknown> = {
    ...place,
    exitCode: r.timedOut ? null : r.code,
    durationMs: r.durationMs,
  };
  if (truncated) meta.truncated = true;
  if (r.timedOut) meta.timedOut = true;
  // The command was killed on a system whose provider cannot signal a process
  // GROUP, so only the direct child was reached. Surfaced because the caller's
  // next move depends on it: the tree it just timed out may still be holding a
  // lock, a port or the CPU, and nothing else will ever say so.
  if (r.descendantsMaySurvive) meta.descendantsMaySurvive = true;
  // Not a cap: the command exited while a background process still held its
  // output open, so what that process wrote afterwards was not read (on POSIX
  // the runner also stops the process unless it detached from the command's
  // group; on Windows it is left running).
  if (r.outputMayBeIncomplete) meta.outputMayBeIncomplete = true;
  const body = (r.outputMayBeIncomplete
    ? `${output.trimEnd()}\n… [output may be incomplete: a background process held the output open after the command exited, so output it wrote later is missing]`
    : output.trimEnd());
  return dualResult({ ...meta, output: body }, () => textPayload(meta, body));
}

// Run a shell command inside a project/worktree cwd, in claude's own
// restored shell environment (rg/find/grep shims + shell functions, via the
// cached bundle from claudeShellEnv.ts). The bundle is sourced with the same
// shell (bash or zsh) that produced it — see bundleShellKind(). Read-only
// inspection only (see project_bash's description in mcp/tools.ts). `description`
// is a display-layer field, rendered by the frontend
// (web/src/conversation/format.ts) and never read here.
export async function bashProject({ project, worktree, command, timeout }: {
  project: string; worktree?: string; command: string; timeout?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('project_bash requires a non-empty command string');
  }
  const timeoutMs = clampBashTimeoutMs(timeout);
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(project, worktree);
  // Responses report the CANONICAL name, never the caller's spelling — see
  // docs/protocol/mcp.md → Input params. All three exit paths below echo it.
  const wtName = worktreeMeta?.worktreeName ?? null;

  // BUCKET 3, and local-only BY CONSTRUCTION rather than by refusal: the bundle
  // is a file on cc's own machine reconstructing the shims of the `claude`
  // binary installed there, so sourcing it on another system would source a path
  // that is not there (or, worse, someone else's file at the same path). On a
  // non-local system the command runs in a plain login shell instead — which is
  // where that system's own toolchain lives, so there is nothing to reconstruct.
  const spec: ExecSpec = system.id === LOCAL_SYSTEM_ID
    ? await claudeShellSpec(command)
    : { shell: command };

  // One-shot exec on the project's system. `stdin: 'ignore'` is load-bearing:
  // an interactive command would otherwise hang until the timeout. The HEAD cap
  // keeps draining both streams to completion — truncate what is *shown*, let
  // the command run — matching the built-in Bash tool's semantics.
  const r = await system.exec(spec, {
    cwd, timeoutMs, stdin: 'ignore', headCapBytes: limits.bashOutput,
  });

  return bashPayload({ project, worktree: wtName, cwd }, r, limits.bashOutput);
}

// Which remoteIds registered Systems are configured for. The same caller as
// `GET /api/systems/:id/remotes`; every per-System outcome is a block in the
// text, so nothing here throws for a System that could not be enumerated.
export async function enumerateRemotes({ system }: { system?: string }) {
  const entries = system ? [await enumerateSystemRemotes(system)] : await enumerateAllRemotes();
  return dualResult({ remotes: entries }, () => textResult(renderRemoteEnumeration(entries)));
}

// The (system, remoteId) addressing system_bash and system_transfer share. Same
// normalisation as set_project_remote: '' and an omitted value both mean the
// provider's own default target. systemById owns every named refusal.
async function addressedSystem(system: string, remoteId: string | null | undefined, subject: string)
  : Promise<{ sys: System; target: string | null }> {
  const target = remoteId === '' || remoteId === undefined ? null : remoteId;
  return { sys: await systemById(system, target, subject), target };
}

// Run a shell command on a registered system addressed DIRECTLY — no project in
// play. `systemById` is the same resolution a project on that system goes
// through, so its named refusals are identical; what differs is that the subject
// is the system itself rather than a project on it. Read-only inspection only
// (see project_bash's description in mcp/tools.ts). `description` is a display-layer
// field, rendered by the frontend (web/src/conversation/format.ts) and never
// read here.
export async function bashSystem({ system, remoteId, command, cwd, timeout }: {
  system: string; remoteId?: string | null; command: string; cwd?: string | null; timeout?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof system !== 'string' || !system.trim()) {
    throw new Error('system_bash requires a system id');
  }
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('system_bash requires a non-empty command string');
  }
  // `local` is cc's own machine, where the caller already has its own Bash tool
  // and this tool's whole reason — reaching a box nothing is placed on — does
  // not apply. systemById RETURNS the local handle for it rather than refusing,
  // so the refusal has to be here: without it a caller who meant a remote id and
  // mistyped it would silently run the command on cc's host and be told it
  // succeeded.
  if (system === LOCAL_SYSTEM_ID) {
    throw httpError(400,
      `system_bash does not serve system '${LOCAL_SYSTEM_ID}' — that is cc's own machine; `
      + 'use your own Bash tool for it',
      { code: 'SYSTEM_IS_LOCAL' });
  }
  const runCwd = cwd ?? '/';
  // NOT requireAbsolute: that helper's contract is that a relative path is cc's
  // OWN bug (src/systems/system.ts), and this one is a caller's bad argument. It
  // is checked HERE, before systemById, so a bad cwd is refused without first
  // launching a provider process — and so the refusal is reachable in a test
  // with no live system. System.exec's own requireAbsolute stays the backstop.
  if (!path.isAbsolute(runCwd)) {
    throw httpError(400,
      `system_bash: cwd must be an absolute path on the system, got ${JSON.stringify(runCwd)}`,
      { code: 'CWD_NOT_ABSOLUTE' });
  }
  const { sys, target } = await addressedSystem(system, remoteId, `system_bash on system '${system}'`);
  // A plain login shell, never claudeShellSpec: the shell-env bundle is a file
  // on cc's own machine, and this tool never runs there. Same `stdin:'ignore'`
  // and HEAD cap as project_bash, for the same two reasons documented there.
  const r = await sys.exec({ shell: command }, {
    cwd: runCwd,
    timeoutMs: clampBashTimeoutMs(timeout),
    stdin: 'ignore',
    headCapBytes: limits.bashOutput,
  });
  return bashPayload({ system, remoteId: target, cwd: runCwd }, r, limits.bashOutput);
}

// ---- system_transfer ----

type TransferSide = 'from' | 'to';
type EndpointArg = { system: string; remoteId: string | null; path: string };

const ENDPOINT_KEYS = new Set(['system', 'remoteId', 'path']);

// The endpoint's shape, or the reason it is not one. The schema is shallow
// (validateArgs checks no nested properties), so the shape is checked here.
// The path is used VERBATIM — no lexical normalisation, because the far side's
// kernel resolves `..` after a symlink differently from path.normalize and the
// OS's answer is the true one.
function endpointDefect(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'must be an object {system, remoteId?, path}';
  const o = v as Record<string, unknown>;
  const unknown = Object.keys(o).filter(k => !ENDPOINT_KEYS.has(k));
  if (unknown.length) return `unknown key(s) ${unknown.map(k => JSON.stringify(k)).join(', ')} — allowed: system, remoteId, path`;
  if (typeof o.system !== 'string' || !o.system.trim()) return '`system` must be a non-empty registry id';
  if (o.remoteId !== undefined && o.remoteId !== null && typeof o.remoteId !== 'string') return '`remoteId` must be a string or null';
  if (typeof o.path !== 'string') return '`path` must be a string';
  if (!path.posix.isAbsolute(o.path)) return `\`path\` must be absolute on that system, got ${JSON.stringify(o.path)}`;
  if (o.path.endsWith('/')) return `\`path\` must name a file, not end in '/', got ${JSON.stringify(o.path)}`;
  if (o.path.includes('\0')) return '`path` must not contain a NUL';
  return null;
}

// Copy ONE regular file from one System to another — `local` accepted on either
// side — or move it with `move:true`. The ordering and every engine refusal live
// in transferFile (src/systems/transfer.ts); this adds validation, addressing
// and the store guard, and returns every expected failure as a soft refusal
// carrying the `side` it is about.
export async function systemTransfer({ from, to, overwrite = false, move = false }: {
  from: unknown; to: unknown; overwrite?: boolean; move?: boolean;
}) {
  const sides: [TransferSide, unknown][] = [['from', from], ['to', to]];
  for (const [side, v] of sides) {
    const defect = endpointDefect(v);
    if (defect) return { ok: false, code: 'ENDPOINT_INVALID', side, reason: `system_transfer: \`${side}\` ${defect}` };
  }
  const ends = { from: from as EndpointArg, to: to as EndpointArg };
  for (const [side, e] of Object.entries(ends) as [TransferSide, EndpointArg][]) {
    // placementOf pins `local` to remoteId null, so ignoring one here would run
    // against cc's host when the caller meant a remote.
    if (e.system === LOCAL_SYSTEM_ID && e.remoteId !== undefined && e.remoteId !== null && e.remoteId !== '') {
      return {
        ok: false, code: 'SYSTEM_NO_REMOTES', side,
        reason: `system_transfer: \`${side}\` names remote '${e.remoteId}' on system '${LOCAL_SYSTEM_ID}', `
          + 'which is cc\'s own machine and serves no named targets',
      };
    }
  }
  // An ACCIDENT guard, not a sandbox: cc writes its store under its own locks
  // and caches, so bytes written — or a file removed — behind its back are lost
  // or corrupt state. Lexical, so an alias through a symlink gets past it.
  // Copying out of the store is allowed.
  const store = orchStoreRoot();
  const guarded: [TransferSide, EndpointArg][] = move ? [['from', ends.from], ['to', ends.to]] : [['to', ends.to]];
  for (const [side, e] of guarded) {
    if (e.system === LOCAL_SYSTEM_ID && withinPosix(e.path, store) !== null) {
      return {
        ok: false, code: 'PATH_IN_CC_STORE', side,
        reason: `system_transfer: \`${side}\` '${e.path}' is inside cc's own store (${store}); `
          + (side === 'to' ? 'cc does not write into it' : 'a file may be copied out of it, not moved'),
      };
    }
  }
  const resolved: Partial<Record<TransferSide, { sys: System; target: string | null }>> = {};
  for (const [side, e] of Object.entries(ends) as [TransferSide, EndpointArg][]) {
    try {
      resolved[side] = await addressedSystem(e.system, e.remoteId, `system_transfer ${side} on system '${e.system}'`);
    } catch (err) {
      if (!isSystemRefusal(err)) throw err;
      return { ok: false, code: err.code, side, reason: err.message };
    }
  }
  const src = resolved.from as { sys: System; target: string | null };
  const dst = resolved.to as { sys: System; target: string | null };
  const r = await transferFile({ sys: src.sys, path: ends.from.path }, { sys: dst.sys, path: ends.to.path }, { move, overwrite });
  if (!r.ok) return r;
  return {
    from: { system: ends.from.system, remoteId: src.target, path: ends.from.path },
    to: { system: ends.to.system, remoteId: dst.target, path: ends.to.path },
    bytes: r.bytes,
    mode: r.mode,
    moved: r.moved,
  };
}
