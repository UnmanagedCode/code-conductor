// MCP tool handlers. Thin shells over the orchestrator's existing modules
// (InstanceManager, projects.ts, worktrees.ts) — never duplicate business
// logic, never self-HTTP.

import path from 'node:path';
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
  summarizeWorkspaces,
  addWorkspace as fsAddWorkspace,
  removeWorkspace as fsRemoveWorkspace,
  renameWorkspace as fsRenameWorkspace,
  setProjectWorkspace as fsSetProjectWorkspace,
  tryResolveProject,
  placeOf,
  projectRootPlace,
} from '../projects.ts';
import { CONDUCT_PROJECT_NAME } from '../conduct.ts';
import { readAgentNames } from '../cliSessionRegistry.ts';
import { capabilityRefusal, capabilitySoftRefusal, remotePlacementRefused } from '../capabilities.ts';
import { hostPlatform, type PlatformCapabilities } from '../platform/index.ts';
import {
  listWorktrees as fsListWorktrees, getWorktreeMergeStatus,
  createWorktree as fsCreateWorktree, removeWorktree, getWorktree, requireWorktree, unknownWorktreeMessage,
  syncWorktree as fsSyncWorktree, mergeWorktreeIntoParent,
  worktreeDirtyLines, runGit,
  listDependentWorktrees, dependentsRefusal, worktreeLockedRefusal, worktreeWorkLanded,
  type WorktreeMeta,
} from '../worktrees.ts';
import { listedWorktrees, measureWithinDeadline } from '../projectFacts.ts';
import { resolveSystem } from '../systems/registry.ts';
import type { System } from '../systems/system.ts';
import { buildApprovePrompt, buildRejectPrompt } from '../../shared/planApproval.ts';
// DOM-free formatter shared with the UI question card
// (web/src/conversation/cards.tsx) so an answer_question MCP answer is byte-identical to a UI
// submit — one canonical function, no fork.
import { formatUserQuestionAnswers, type Question, type UserQuestionAnswer } from '../../shared/userQuestionAnswers.ts';
import { getCatalog as getProjectConventionsCatalog, composeProjectScaffold } from '../projectConventions.ts';
import { composeProjectConventionsDocWithMeta, creationSelection, placementDisclosure, slugsOf, type ProjectConventionSelection } from '../projectClaudeMd.ts';
import { getCatalog as getConductorConventionsCatalog, getSelection as getConductorSelection } from '../conductorConventions.ts';
import { isKnownFamily, isKnownTier, defaultVersion, familyOf, CLAUDE_BACKEND_ID } from '../modelVersions.ts';
import { getTierBackend, resolveRoleBackend, isResolvableRole, backendsForModel, defaultSpawnBinding, getDefaultSpawnTier, getLandingRenewNudge } from '../appSettings.ts';
import {
  textPayload, textResult, dualResult, payloadChars, type McpFormat,
} from '../toolContent.ts';
import { TEXT_LIMITS, type FormatLimits } from './limits.ts';
import {
  renderProjects, renderWorktrees, renderSessions, renderSession,
  renderPlaybook,
} from './readRenderers.ts';
import { pageInstanceEvents, pagePersistedEvents } from '../eventArchive.ts';
import {
  capText, MSG_TEXT_CAP, TOOL_ARG_VALUE_CAP, mergeRecentWithDisk, capBlockInput,
  hasPlanOrQuestions, ringTurnIndex, bondTrailingTurn, loadDiskSelection,
} from './messageReconstruction.ts';
import { reconstructMessages, type ReconMessage } from '../reconstructMessages.ts';
import { loadPlaybooks, playbookDetail, legalMovesFrom, decide, missingPlaybookCause, type Playbook } from '../playbooks.ts';
import { runMembers, playbookBinding, type Projection } from '../playbookState.ts';
import { conductProjectPath, isConductorInstance } from '../conduct.ts';
import { isDeadStatus } from '../instanceStatus.ts';
// Static import is safe here:
// sessionLineage.ts imports orchStoreRoot from projects.ts, and nothing imports
// this module.
import { publicIdFor } from '../sessionLineage.ts';
import { applySessionTitle, TITLE_SCHEMA } from '../sessionTitles.ts';
import { getTitle } from '../sessionStore.ts';
import { validateArgs } from '../argValidation.ts';
import { buildRenewRequest, renewalDeferredBy } from '../sessionRenew.ts';
import { getInst, getInstOrDisk, notLiveRefusal, type SoftRefusal } from './sessionLookup.ts';
import { findSendTarget, deliver, NO_CALLBACK } from './workerSend.ts';
import { buildForwardFrame } from '../../shared/forwardFrame.ts';
import { contextReading } from '../sessionPrune.ts';
import type { PlaybookGate } from './playbookGate.ts';
import type { InstanceLike, InstanceManagerLike, InstanceSummary } from '../instanceTypes.ts';
import type { InstanceListRow } from '../../shared/wireRows.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import { errCode, errMsg } from '../../shared/basics.ts';
import type { JsonSchema } from '../headless/structured.ts';
export { projectDiff } from './handlers/projectDiff.ts';
export { projectStatus, projectRead } from './handlers/projectStatus.ts';
export { clampBashTimeoutMs, bashProject, enumerateRemotes, bashSystem, systemTransfer } from './handlers/systemTools.ts';

// ---------- helpers ----------

// The per-handler call context injected by the MCP server
// (src/mcp/server.ts). `playbookGate` is the enforcement checkpoint's own
// gate, so the read tools see the projection that actually governs. `limits`
// are the request format's caps (src/mcp/limits.ts). `format` is read only
// where the two views are built differently (get_recent_messages).
export interface McpCtx {
  instances?: InstanceManagerLike | null;
  callerId?: string | null;
  // The CLI's id for this call; a tool-result nudge is queued under it.
  toolUseId?: string | null;
  playbookGate?: PlaybookGate;
  capabilities?: PlatformCapabilities;
  limits?: FormatLimits;
  format?: McpFormat;
  // The background program whose `cc.agent` this spawn is (src/codeMode/ctx.ts).
  agentRunId?: string;
  agentSchema?: JsonSchema;
}

// Loose type for handlers that don't destructure their args (schema-validated
// by the tool registry; see mcp/tools.ts).
type McpArgs = Record<string, unknown>;

// The conductor-facing projection of an instance summary.
//
// An EXPLICIT ALLOWLIST, not a spread with keys deleted: a field added to
// summary() reaches a conductor-facing return only by being added here, and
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
// restart switch is UI-started; a tool that sends to the worker names one in flight
// as SESSION_SWITCHING_MODEL), `pristine` (the browser's presence state for New
// conductor — UI-only; no MCP payload carries a hidden one), `displayLabel` (the
// sidebar's label, for plugins; list_sessions / describe_session render their
// own from `title` and `firstPrompt`), `rewriteBlocksPrompts` (UI-only, like
// `modelSwitch`: a tool that sends to the worker refuses SESSION_ROTATING, and its
// wakes are held).
export const CONDUCTOR_VIEW_KEYS: (keyof InstanceSummary)[] = [
  'project',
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
  // conductor's worker on the same task — the input to the "drive only sessions
  // you spawned or the user hands you" rule, which the server does not enforce.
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
  // Which of the caller's background programs a worker belongs to.
  'runId',
  // Explain a stalled worker and when it comes back.
  'autoResumeAt',
  'overageActive',
  'overageResetsAt',
  // Spawn-tree links and the sticky ask — what a conductor-first view groups and sorts by.
  'rootSessionId',
  'parentSessionId',
  'awaitingUser',
  'awaitingUserSource',
];

// The fields conductorRowView adds to the shared projection. Exported so the
// doc-drift gate (tests/mcp-conductor-view.test.mjs) and the rendering gate
// (tests/mcp-text-render.test.mjs) read one definition.
export const LIST_ONLY_KEYS = ['awaitingWake', 'backgroundRuns', 'playbook', 'stage', 'agentName'];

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
// `describe_session`'s live branch, so the two tools cannot drift on what a
// live worker's row contains. Never hand-roll a second one — a projection that
// emitted exactly CONDUCTOR_VIEW_KEYS would pass every key-set check and still
// be the way a field escapes the documented list (tests/mcp-conductor-view.test.mjs
// pins both this and toConductorView to a single definition each).
function conductorRowView(
  row: InstanceListRow,
  proj: Projection | null,
  agentNames: Map<string, string>,
): Record<string, unknown> {
  return {
    ...toConductorView(row),
    awaitingWake: row.awaitingWake,
    backgroundRuns: row.backgroundRuns,
    ...playbookBinding(proj, row.sessionId),
    agentName: agentNames.get(row.id) ?? null,
  };
}

// The confirmed SendMessage names of these rows' processes, by instance id.
function agentNamesFor(instances: McpCtx['instances'], rows: InstanceSummary[]): Promise<Map<string, string>> {
  return readAgentNames(rows.flatMap(r => instances?.get(r.id) ?? []));
}

// ---------- read-only ----------

export async function listProjects(_args: McpArgs, { instances }: McpCtx) {
  const projects = await fsListProjects();
  const enriched = await Promise.all(projects.map(async (p) => {
    // Always measured, never the REST listing's cached facts: a conductor acts on
    // what it reads here.
    const facts = await measureWithinDeadline(p);
    const worktreesWithSessions = await Promise.all((await listedWorktrees(p, facts)).map(async (w) => ({
      ...w,
      sessions: await summarizeSessions(placeOf(p, w.worktreePath)).catch(() => ({ count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 })),
    })));
    return {
      ...p,
      liveCount: instances ? instances.liveCountForProject(p.name) : 0,
      systemUnreachable: facts.systemUnreachable,
      gitRefusal: facts.gitRefusal,
      isGitRepo: facts.isGitRepo,
      unbornHead: facts.unbornHead,
      worktrees: worktreesWithSessions,
      sessions: await summarizeSessions(placeOf(p, p.path)).catch(() => ({ count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 })),
    };
  }));
  return dualResult({ projects: enriched }, () => textResult(renderProjects(enriched)));
}

// Live-row order within a list_sessions group. Map insertion order (what
// list() hands back) interleaves projects, and boot-restore reshuffles it.
// This keeps a worktree's workers in spawn order, so an implementer and the
// reviewer spawned after it read as adjacent rows. createdAt never mutates,
// so `[n]` numbering is stable across calls unless the fleet changed;
// sessionId makes the order total.
export function compareInstanceRows(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const wt = (v: unknown) => (v && typeof v === 'object' ? s((v as Record<string, unknown>).worktreeName) : '');
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return s(a.project).localeCompare(s(b.project))
    || wt(a.worktree).localeCompare(wt(b.worktree))
    || n(a.createdAt) - n(b.createdAt)
    || s(a.sessionId).localeCompare(s(b.sessionId));
}

// Each target carries its WorktreeMeta so groupGit need not enumerate
// worktrees (a `git worktree list` per project) a second time.
async function sessionCwdsFor(p: { name: string; path: string; degraded?: string }) {
  // A DEGRADED ROW CONTRIBUTES NO TARGET. Its record could not be parsed, and
  // the placement read below would throw on it. The unfiltered scope includes
  // these rows (they stay listed so they can be deleted), and one throw in
  // its Promise.all would take down the fleet view for every project.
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

// Branch + divergence for a group header. Best-effort: never fails the
// listing. ahead/behind is a worktree fact (against its base branch), so a
// main checkout gets its branch only (why: groupDivergence,
// src/mcp/readRenderers.ts).
async function groupGit(system: System, dir: string, meta: WorktreeMeta | null) {
  if (meta) return { branch: meta.branch ?? null, mergeStatus: await getWorktreeMergeStatus(system, meta).catch(() => null) };
  const headRef = await runGit(system, dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
  return { branch: headRef?.code === 0 ? headRef.stdout.trim() || null : null, mergeStatus: null };
}

export async function listSessions(args: McpArgs, { instances, playbookGate }: McpCtx) {
  // A typo'd name is refused: it would otherwise render as an empty fleet,
  // which reads as "everything finished". `.conduct` is matched by NAME
  // rather than probed as a directory: the dir is created lazily at first
  // conductor spawn, and a conductor must be able to reach its own sessions
  // either way (an absent dir scans to nothing).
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
  const liveRows = (instances ? instances.listVisible() : []).filter(r => !isDeadStatus(r.status))
    .filter(r => project === null || r.project === project);
  const agentNames = await agentNamesFor(instances, liveRows);
  const live = liveRows.map(r => conductorRowView(r, proj, agentNames))
    .sort(compareInstanceRows);
  // NOT built from `live` above: those rows carry PUBLIC ids, and the exclusion
  // set below is matched against transcript filenames (backing ids).

  // The unfiltered scope opts `.conduct` back in: without it a conductor
  // looking for its own prior session to resume (after a restart, a /clear or
  // a crash) gets every other project's stopped sessions and none of its own.
  const scope = target ? [target] : await fsListProjects({ includeConduct: true });
  let targets = (await Promise.all(scope.map(sessionCwdsFor))).flat();
  if (worktreeArg !== null) {
    // EXACT match on the registered key: there is one spelling per worktree.
    // An unmatched name must never fall through to the project root
    // (`worktree: null`) and report the project's own sessions as the
    // worktree's.
    const all = targets;
    targets = targets.filter(t => t.worktree === worktreeArg);
    if (!targets.length) {
      const names = all.flatMap(t => (t.worktree === null ? [] : [t.worktree]));
      throw new Error(unknownWorktreeMessage(project as string, worktreeArg, names));
    }
  }

  const groups = await Promise.all(targets.map(async t => {
    // One walk yields both the rows and the archived count. The walk skips
    // the per-transcript first-prompt read for archived rows it is not
    // listing, so the count for a `+N archived` line is nearly free.
    const attached = instances ? instances.liveBackingIdsForPlace(t.place) : null;
    const { rows, archivedCount } = await listSessionsForCwdWithCounts(t.place, attached, { includeArchived })
      .catch(() => ({ rows: [], archivedCount: 0 }));
    const liveHere = live.filter(r => r.project === t.project
      && (r.worktree && typeof r.worktree === 'object'
        ? (r.worktree as Record<string, unknown>).worktreeName : null) === t.worktree);
    // An unfiltered listing drops an empty group before computing its
    // branch/divergence, since there is nothing to resume. An explicitly
    // named project always renders, so an empty fleet does not read as a
    // missing project.
    const empty = !liveHere.length && !rows.length && !archivedCount;
    if (empty && project === null) return null;
    // Same rule as the project listing, and it matters more here: the UNFILTERED
    // scope spans every project, so one unreachable record would have broken the
    // tool a conductor uses to find its own sessions.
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
      // Newest first. `lastActivity` comes from the last timestamped record
      // INSIDE the transcript rather than the file's mtime (why:
      // src/sessionActivity.ts).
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
// Definitions are the authority on what the graph IS, the event log's projection
// on where workers ARE. The read tools here and list_playbooks (listPlaybooks,
// src/playbooks.ts) expose both; never restate the graph in prose elsewhere.
// None of them creates a file: with no event log they answer with empty state
// (see PlaybookGate.readProjection).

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
  // `turn` and `wake` rows are excluded so they cannot evict the call/session
  // history under the history cap.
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

// Each outgoing edge is answered by DRY-RUNNING the checkpoint's own
// decide(), never a second reading of the rules, so a refused edge carries
// the gate's code and reason.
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

// A boundary mapping, not an alias: MCP says `worktree`; the REST/internal field stays `worktreeName`.
function toMcpWorktree({ worktreeName, ...rest }: WorktreeMeta) {
  return { worktree: worktreeName, ...rest };
}

export async function listWorktrees({ project }: { project: string }) {
  const wts = (await fsListWorktrees(project)).map(toMcpWorktree);
  return dualResult({ worktrees: wts }, () => textResult(renderWorktrees(wts)));
}

// One session's row, keyed on the orchestrator handle, with the owning project
// + worktree folded into it. Deliberately NOT getInstOrDisk, which is tuned for
// a session's bytes and answers with a backing id this surface must not emit.
//
// HANDLE-ONLY, AND ENFORCED: the conductor must never see or use a ~/.claude
// session UUID, so a backing/segment id is refused rather than resolved. The
// test is `publicIdFor(input) !== input`, NEVER a length or shape test: a session
// with no lineage row has public id == backing id, so a full UUID may be its only
// handle. The refusal cannot fire for a session still in `byId`, because the
// dispatch chokepoint (src/mcp/server.ts) first rewrites any of its backing ids
// to the public id; do not try to defeat that. Full contract:
// docs/protocol/mcp.md → Public vs backing id.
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
    const view = { sessionId, live: conductorRowView(live, proj, await agentNamesFor(instances, [live])) };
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
    // Located but not listed: the transcript went away under us.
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
  // session: a persistent worker is retained in byId after it exits, and its
  // transcript may never have landed or be gone. That is SESSION_NOT_LIVE,
  // not SESSION_UNKNOWN; notLiveRefusal is shared with getInst/getInstOrDisk
  // so the wording a conductor acts on cannot drift.
  const exit = instances?.exitCauseFor(sessionId) ?? null;
  if (instances?.anyForSession(sessionId) || exit) return notLiveRefusal(sessionId, { exit, hasTranscript: false });
  return { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` };
}

// get_transcript's stand-in for an event too large for any page: an MCP output
// shape, not a UI event.
type OmittedEvent = { _seq?: number; kind: UiEvent['kind']; omitted: true; chars: number };

// Disk-backed event paging, ring first: pageInstanceEvents reads the
// transcript when the requested window reaches below trimmedBefore and
// reconciles disk + ring by _seq, so eviction within the current segment is
// invisible to the caller. Evicted events of an earlier segment (before a
// renew or a `/clear`) are not served; a `history_gap` marks them.
// NOTE: a single turn larger than the ring cap can leave a mid-turn gap (the
// archive's dense _seq space can't overlap the live ring); get_transcript
// covers dropped PRIOR turns of this segment — for prose mid-giant-turn use
// get_recent_messages.
export async function getTranscript({ sessionId, fromSeq, limit = 200 }: { sessionId: string; fromSeq?: number; limit?: number }, { instances, limits = TEXT_LIMITS }: McpCtx) {
  const r = await getInstOrDisk(instances, sessionId);
  if ('soft' in r) return r.soft;
  // `fromSeq` is INCLUSIVE; the pager's `after` is EXCLUSIVE (the REST
  // `after=` cursor). The names differ on purpose: translate here, do not
  // unify them.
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
  // The cursor comes from the last event that HAS a `_seq`: a page can END on
  // a synthetic one (see SeqEvent in eventArchive.ts), and reading the tail
  // blindly yields NaN, which serializes as null and strands the poller. On a
  // budget cut it is the last KEPT one, so the next poll resumes at the first
  // dropped event.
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
    // Poll again with fromSeq = nextFrom to get only events since this batch.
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

// Resolves a spawn's `model` name to {model, backend} plus the tier/role it
// resolved THROUGH. Exported as the authority on which model names are
// spawnable (tests/playbook-schema.test.mjs runs the built-in playbooks'
// `pin: {model}` through it).
export function resolveSpawnModel(
  input: string | null | undefined,
  { resume, backend: pick }: { resume?: string | null; backend?: string | null } = {},
): {
  model: string | null | undefined; backend: string | undefined; tier?: string; role?: string;
} {
  // Tiers, roles and family aliases are disjoint name-spaces (custom names can't
  // be tier/family aliases, plugin names are '/'-namespaced), so the branch order
  // below is safe.
  // An omitted model on a RESUME resolves to nothing at all: both stay undefined,
  // deferring to _doCreate's session-store recovery — an asserted 'claude' here
  // would make explicitBackend truthy and suppress it.
  let model: string | null | undefined = input;
  // Asserted only when the caller NAMED something that resolves to a backend,
  // mirroring `model`: a bare resume must not forward backend:'claude'.
  let backend: string | undefined = input ? CLAUDE_BACKEND_ID : undefined;
  // The tier or role the model was resolved THROUGH, forwarded to create() so
  // its stored default effort applies when the caller passed no `effort`. At
  // most one is set; a family alias or raw model id sets neither → the global
  // default.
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
    const binding = getTierBackend(model);
    tier = model;
    backend = binding.backend;
    model = binding.model;
  } else if (model && isResolvableRole(model)) {
    const binding = resolveRoleBackend(model);
    role = model;
    backend = binding.backend;
    model = binding.model;
  } else if (model && isKnownFamily(model)) {
    model = defaultVersion(model);
  } else if (model) {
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
      // Refuse instead of resolving to a broken bare-claude spawn.
      throw Object.assign(
        new Error(`unknown model '${model}' — pass a capability tier (fast/balanced/powerful/frontier) or a specific model id`),
        { statusCode: 400, code: 'BAD_MODEL' },
      );
    }
  } else if (!resume) {
    // Never fall through to a null model: `claude` with no --model picks the
    // ACCOUNT default, which is not ours to choose. A resume is excluded — it
    // recovers the model it last ran (see _doCreate's readLastSessionModel).
    const binding = defaultSpawnBinding();
    tier = getDefaultSpawnTier();
    backend = binding.backend;
    model = binding.model;
  }
  return { model, backend, ...(tier ? { tier } : {}), ...(role ? { role } : {}) };
}

// Queued for the PostToolUse hook of a spawn_instance call
// (src/toolResultNudges.ts). State only the fact and the tool, with the
// CALLER as the explicit subject: it arrives right after the worker's view.
// How to choose a title belongs in set_session_title's description.
export const SELF_TITLE_NUDGE =
  'Your own session — the one that just called spawn_instance, not the worker it started — has no title yet. '
  + 'Name it with `set_session_title`, which always titles the calling session.';

// Queues `text` on the calling session for this call's PostToolUse hook. Never
// throws: a nudge must not be able to change the call's outcome.
function queueCallerNudge({ instances, callerId, toolUseId }: McpCtx, text: string | null): void {
  if (!text || !toolUseId || !instances || !callerId) return;
  try {
    instances.liveForSession(callerId)?.queueToolNudge(toolUseId, text);
  } catch (err) {
    console.warn(`[mcp] could not queue a tool-result nudge for caller '${callerId}':`, err);
  }
}

// Never throws: the check must not be able to change the spawn's outcome.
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
    // create() takes worktree as boolean|string: `true` makes a fresh worktree, a
    // name attaches to an existing one.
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
      // No `persistent`: a fresh conductor worker is a normal session
      // (archived on exit, transcript kept and resumable), and its mode still
      // defaults to plan, so workers plan before acting. On resume,
      // create()'s store recovery (isPersistent(resume)) decides, so a
      // session the human made persistent stays persistent.
      debug: args.debug,
      // Marks a "conducted" session (a worker an orchestrator conducts). Only
      // this and adopt_session first mark one; the browser UI / HTTP spawn path
      // leaves it false.
      conducted: true,
      // Which conductor spawned this worker, for the frontend's sub-agent
      // panel. An instanceId, not a sessionId: SubagentPanel and
      // conductedSubtreeOf match on instanceId.
      callerInstanceId: callerInst?.id ?? null,
      runId: ctx.agentRunId ?? null,
      outputSchema: ctx.agentSchema,
      actor: callerId ? { type: 'conductor' as const, sessionId: callerId } : { type: 'system' as const },
    };
    inst = await instances.create(createArgs);
  } catch (e) {
    // A bare model id configured on several backends: refused before anything
    // spawns, candidates both structured and in the prose.
    if (errCode(e) === 'MODEL_AMBIGUOUS') {
      const { model, backends } = e as { model: string; backends: string[] };
      return {
        ok: false, code: 'MODEL_AMBIGUOUS', model, backends,
        reason: `model '${model}' is configured on ${backends.length} backends (${backends.join(', ')}) — `
          + `pass backend:"<id>" naming one of them. No worker was spawned.`,
      };
    }
    // A resume id with no resumable conversation on disk (bogus, or a
    // marker-only crash stub) is soft-refused, so the conductor gets an
    // actionable hint.
    if (errCode(e) === 'SESSION_UNKNOWN') {
      // Echo `args.resume`, the caller's own SPELLING: a prefix the transport
      // already resolved to the handle, or an exact id verbatim, which for a
      // named segment is deliberately NOT the handle (src/mcp/server.ts). Do
      // not "correct" it to the rebound id: by here create() has rebound
      // `resume` to the BACKING id, a ~/.claude UUID the conductor never
      // held. `cwd` rides as a property for that reason (see the throw in
      // src/instances.ts), and it distinguishes "wrong place" from "wrong
      // id".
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

// Remaps a refusal about the FORWARD SOURCE session to its FORWARD_ sibling,
// carrying `forwardSessionId` and deliberately no `sessionId` (why:
// SoftRefusal, src/mcp/sessionLookup.ts). FORWARD_SESSION_NOT_LIVE means the
// source's transcript cannot be reached, not merely that its process is gone
// (see getInstOrDisk).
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

export async function sendPrompt(
  { sessionId, text, idleTimeoutSeconds, forward, plugin }: {
    sessionId: string; text: string; idleTimeoutSeconds?: number;
    // The plugin whose backend wrote `text` (JSON-format schema only).
    plugin?: string;
    // Consumed by this handler, unlike `stage`/`provenance`. `sessionId` is
    // `unknown`: the schema declares `forward` as a bare object and
    // validateArgs does no nested-object validation (src/argValidation.ts),
    // so `forward:{}` or `forward:{sessionId:123}` arrives as-is and is
    // checked below.
    forward?: { sessionId?: unknown };
    // Playbook-policy inputs, consumed by src/mcp/playbookGate.ts before this
    // handler runs; declared so the type matches the schema the router
    // validates against.
    stage?: string;
    provenance?: Record<string, string>;
  },
  ctx: McpCtx,
) {
  const r = await findSendTarget(ctx, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;

  // Every `forward` refusal fires here — before deliver, so before the event log (dispatch's gate.commit records an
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
    // `forward` has no size/range selector: it hands over the whole default
    // `get_recent_messages` selection or nothing.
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

  const sent = await deliver(ctx, inst, composedText, { idleTimeoutSeconds, ...(plugin ? { author: `plugin:${plugin}` as const } : {}) });
  if ('soft' in sent) return sent.soft;
  return { sessionId: inst.sessionId, status: inst.status, ...forwardedField, ...sent };
}

export async function setMode({ sessionId, mode }: { sessionId: string; mode: string }, { instances }: McpCtx) {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  await inst.setMode(mode);
  return { sessionId: inst.sessionId, mode: inst.mode };
}

// Shorten the heartbeat window on one of the caller's sessions, for a
// heartbeat that is already running and for the target's later turns. It arms
// no wake (a target entering a turn does, see src/idleSubscriptions.ts), but
// it does record the caller as an owner of a target in its tree. `armed` says
// whether a live heartbeat was re-armed; an idle target whose wake is held for
// background work still has one.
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
  return { sessionId, armed: res.armed, ...(res.owned ? {} : { noCallback: NO_CALLBACK }) };
}

// Take a running session over as the caller's worker. The rules are
// InstanceManager.adoptSession's.
export async function adoptSession({ sessionId }: { sessionId: string }, { instances, callerId }: McpCtx) {
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'Spawn this instance through the orchestrator so its MCP config carries the caller sessionId.',
    );
  }
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  const caller = instances.liveForSession(callerId);
  if (!caller) throw new Error(`caller session not live: ${callerId}`);
  return instances.adoptSession(r.inst, caller);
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

// Send the CALLING session's conductors a message without ending a turn. The
// recipients are resolved by the idle-wake hub (notifyOwners), so there is no
// target argument; the caller comes from the MCP URL path as above.
export async function notifyConductor({ message }: { message: string }, { instances, callerId }: McpCtx) {
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'notify_conductor speaks for the calling session, so it only works for a code-conductor-managed instance.',
    );
  }
  const r = await instances.notifyOwners(callerId, message);
  return 'code' in r ? { ok: false, code: r.code, sessionId: callerId, reason: r.reason } : r;
}

// TWO FORMS, one tool (docs/protocol/mcp.md → Session renewal).
//
// Bare (`{summary}`) renews the CALLING session: a server-driven `/clear` rotates
// its context in place (SAME process and public sessionId; only the CLI's backing
// id moves), and the summary plus a server-generated state block, built at reseed
// time, becomes its first user turn. The `/clear` is not fired here, so this tool
// call's turn completes normally first; src/sessionRenew.ts decides when.
//
// Targeted (`{sessionId, directive?, followUp?}`) REQUESTS that a worker renew
// itself; the request's turn wakes the caller like any other. The worker's own
// bare self-call is the ONLY channel a summary is ever authored on, and ending
// that turn without it is a decline, reported on the conductor's wake
// (SessionRenewController._expireRequest).
export async function renewSession(
  { sessionId, summary, directive, followUp }:
  { sessionId?: string; summary?: string; directive?: string; followUp?: string },
  ctx: McpCtx,
) {
  const { instances, callerId } = ctx;
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      'renew_session acts on the calling session, so it only works for a ' +
      'code-conductor-managed instance whose MCP config carries the caller sessionId.',
    );
  }
  // FORM GUARDS: one code for every combination mistake (same remedy: re-call with
  // fixed args); `reason` names the violation. Cheapest first, before any I/O.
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
    // THE interlock, MCP side. A prune (or rewind) makes prompt() 409, and
    // this renewal's reseed IS a prompt(), so arming now would clear the
    // context and then lose the summary. A fork blocks no prompt, so
    // `blockedBy('renew')` lets it through. Re-arming a RENEWAL is
    // deliberately still allowed: same instance and mechanism, arm() is
    // idempotent.
    if (r.inst.transition.blockedBy('renew')) {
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
  const r = await findSendTarget(ctx, sessionId as string);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  if (inst.sessionId === callerId) {
    // No store read: both ids are already resolved public ids. Refused rather
    // than folded into the bare form: the two forms mean genuinely different
    // things, and prompting yourself mid-turn is never what was meant.
    return invalidForm('that sessionId is your own — renew_session({summary}) is the form that renews '
      + 'you, and it takes the summary you wrote. Pass another worker\'s sessionId to ask IT to renew.');
  }
  // The same interlock, widened to the TARGET: a worker that already has a
  // renewal armed refuses rather than have it clobbered.
  if (inst.transition.blockedBy('request-renewal')) {
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: 'a context rotation is already in progress on that worker — retry once it completes.' };
  }
  // A request needs a turn OF ITS OWN. Sent mid-turn, it lands in a turn the
  // worker did not open for it, and that turn's end would expire it as a
  // DECLINE the worker never saw, drop the followUp and spend the conductor's
  // armed wake on unrelated work. `status` alone is not enough: an IDLE
  // worker can still owe a re-invocation turn, or have its sends parked in
  // the overage queue, where `prompt()` opens no turn and the conductor would
  // be told on every heartbeat that a healthy worker "did NOT finish".
  // `renewalDeferredBy` is the predicate the controller defers the `/clear`
  // on — shared, never copied.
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
  // Register BEFORE sending: a turn that completed before registration would
  // leave the entry alive for an extra turn.
  const reg = instances.requestSessionRenew(inst.id, { followUp: followUp ?? null, requestedBy: callerId });
  if (!reg.requested) {
    // Unreachable through the interlock above, which refuses every live renewal —
    // but a silent no-op here would prompt a worker whose renewal is already in
    // flight, so it fails loudly instead of guessing.
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: 'a renewal is already pending on that worker — retry once it completes.' };
  }
  // The guards above found the worker idle, so this opens a turn of its own —
  // the turn that wakes the conductor with the accept-or-decline.
  const sent = await deliver(ctx, inst, buildRenewRequest({ directive }), {
    undo: () => instances.dropSessionRenewRequest(inst.id),
  });
  if ('soft' in sent) return sent.soft;
  return {
    requested: true,
    sessionId: inst.sessionId,
    ...(sent.noCallback
      ? { note: 'the worker writes its own summary and may decline, and nothing tells you which. '
          + 'describe_session shows a new lastRotatedAt once it has renewed.', noCallback: sent.noCallback }
      : { note: 'the worker writes its own summary and may decline; you are woken either way.' }),
  };
}

// Prune a worker's context (the MCP face of Instance.pruneSession). The defaults
// live HERE, not on the schema — schema `default` is documentation only (see
// src/argValidation.ts), the same split as get_transcript's `limit = 200`.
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
  // Pre-check what Instance.pruneSession throws on, so the conductor gets a
  // soft refusal with a code instead of an isError — matching the
  // renew_session guards above.
  const held = inst.transition.blockedBy('prune');
  if (held) {
    return { ok: false, code: 'SESSION_ROTATING', sessionId: inst.sessionId,
      reason: held === 'respawn' || held === 'resume'
        ? 'that worker is being started again — retry once it is running.'
        : 'a context rotation is already in progress on that worker — retry once it completes.' };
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
  // `oldSessionId`/`newSessionId` are dropped on purpose: they are BACKING
  // ids, which no conductor-facing payload emits. keptTurns/prunedTurns are
  // the only legible report of a clamped keepLatestTurns.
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
  // LIVE-only: getInst resolves only running instances, so an already-exited
  // persistent instance cannot be reaped by sessionId (resume it first to act on it).
  await instances!.remove(inst.id, { actor: callerId ? { type: 'conductor', sessionId: callerId } : { type: 'system' } });
  return { sessionId };
}

// ---------- mutating: plan approval ----------

export async function approvePlan(
  { sessionId, feedback, idleTimeoutSeconds }: {
    sessionId: string; feedback?: string; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  // An approval that is not sent leaves the worker in plan mode: a refusal found
  // here precedes setMode, and `undo` covers one that appears afterwards.
  const r = await findSendTarget(ctx, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  let undo: (() => Promise<void>) | undefined;
  if (inst.mode === 'plan') {
    try { await inst.setMode('bypassPermissions'); }
    catch (e) {
      throw new Error(`failed to switch session ${sessionId} to bypassPermissions: ${errMsg(e)}`);
    }
    undo = async () => {
      try { await inst.restoreMode('plan'); }
      catch (e) {
        throw new Error(`the approval was not sent, and session ${sessionId} is still in bypassPermissions: `
          + `restoring plan mode failed: ${errMsg(e)}`);
      }
    };
  }
  const text = buildApprovePrompt(feedback);
  const sent = await deliver(ctx, inst, text, { idleTimeoutSeconds, undo });
  if ('soft' in sent) return sent.soft;
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...sent };
}

// Reject a worker's plan: it stays in plan mode and produces a revised one; the
// conductor then reviews get_recent_messages and approves or rejects again.
export async function rejectPlan(
  { sessionId, feedback, idleTimeoutSeconds }: {
    sessionId: string; feedback?: string; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  const r = await findSendTarget(ctx, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;
  const text = buildRejectPrompt(feedback);
  const sent = await deliver(ctx, inst, text, { idleTimeoutSeconds });
  if ('soft' in sent) return sent.soft;
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...sent };
}

interface AnswerEntry {
  option?: string;
  options?: string[];
  text?: string;
  note?: string;
}

// Answer a worker's AskUserQuestion with a STRUCTURED answer, sent as a normal
// user turn through the same shared/userQuestionAnswers.ts formatter as the UI
// question card (web/src/conversation/cards.tsx), so the bytes match, except on a
// conducted worker for the trailing author marker block (src/promptAuthor.ts).
// The worker is NOT necessarily idle here — the can_use_tool deny only ends the
// turn if the CLI has nothing queued behind it (see Instance._handleStdoutLine),
// so the send is unconditional: mid-turn it picks up MID_TURN_NOTE, or on a model
// that cannot take one is routed behind a block-edge stop (promptOrQueueSteer).
// Which route ran is deliberately not reported.
//
// `answers` is aligned BY INDEX (0-based) to the pending questions, which
// get_recent_messages renders 1-based in its "--- questions ---" body section.
// They are re-derived from the ring via reconstructMessages. Soft-refuses (never
// throws) on mismatch.
// Ring only: a question that only the transcript still holds is refused
// NO_PENDING_QUESTION, although get_recent_messages can show it.
export async function answerQuestion(
  { sessionId, answers, idleTimeoutSeconds }: {
    sessionId: string; answers: AnswerEntry[]; idleTimeoutSeconds?: number;
  },
  ctx: McpCtx,
) {
  const r = await findSendTarget(ctx, sessionId);
  if ('soft' in r) return r.soft;
  const inst = r.inst;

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
  const sent = await deliver(ctx, inst, text, { idleTimeoutSeconds });
  if ('soft' in sent) return sent.soft;
  return { sessionId: inst.sessionId, mode: inst.mode, sentText: text, ...sent };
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
  "This worktree's work has landed. If more work follows in this session — workers still in flight, queued tasks, further steps of your plan — send your landing report, then call `renew_session` as this turn's last call. Don't renew if this landing ends the work or little of your history concerns now-landed work.";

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
  // One read serves the lock, the dirty check and the landing nudge. Names
  // match exactly here and below, so an unknown spelling (a slug, a branch)
  // finds no instances and no dependents, and removeWorktree's 404 refuses it
  // before anything is removed, under force too.
  const wt = await getWorktree(project, worktree);
  // The user's lock refuses an agent's delete and force does not override it,
  // so this precedes the kill and the `!force` block. removeWorktree stays
  // lock-agnostic: it is also the human's REST delete, which the lock
  // deliberately leaves alone. An unknown name falls through to
  // removeWorktree's 404.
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
  // Expected business refusals, pre-checked here so they return soft rather than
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
    // Expected refusals that force cannot clear.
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
  return fsSyncWorktree(project, wt.worktreeName);
}

export async function mergeWorktree({ project, worktree, allowDirty }: { project: string; worktree: string; allowDirty?: boolean }) {
  // requireWorktree never raises a system refusal (listWorktrees degrades an
  // unreachable system to an unfiltered listing): an unknown name still 404s
  // listing the worktrees, and a known name on an unreachable system becomes
  // SYSTEM_UNREACHABLE in mergeWorktreeIntoParent below.
  const wt = await requireWorktree(project, worktree);
  // The behind-guard lives inside mergeWorktreeIntoParent (shared with the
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
// Workspace names are registered independently of project membership, so an
// empty one still shows. REST twins: src/routes/projects.ts,
// src/routes/workspaces.ts.

export async function listWorkspaces() {
  const rows = await summarizeWorkspaces();
  // The text view is the bare array; JSON results are objects.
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

// Change which TARGET of its system a project is on; remoteId null or ""
// clears it to the provider's own default.
// The guard lives in the shared setProjectRemote (src/projectLifecycle.ts),
// so neither this nor the REST PUT can skip it; passing `liveInstanceIds` is
// this caller's half of its contract.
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

// ONE line per create or adopt, on the single `degraded` flag, emitted only
// AFTER the operation succeeds: the message names a marker that a refused create
// or adopt never writes. It says `may` because the flag fans out to every
// convention scope and fires even when the project scope lost nothing. It names
// no cause, plugin or remedy: the flag carries no cause (the catalog's
// extraProvider is opaque), and the two degrade sources clear differently — a
// compose-sourced one by itself, a scan-sourced one only via Rescan or disabling
// the plugin.
// Create and adopt only: `ensureProjectConventionsMd`'s regeneration sweep
// composes once per project and would warn for projects a degrade cannot have
// touched. Adopt calls this only when the selection names slugs: `none` has no
// slug to lose, and an omitted selection keeps the tree's own marker as it is.
function warnDegradedComposition(op: 'createProject' | 'adoptProject', name: string): void {
  console.warn(`${op}: project '${name}' composed over a DEGRADED convention catalog — a plugin's project conventions may be missing from its CONVENTIONS.md marker, and no later regeneration adds them back; a one-time scaffold directive may not have been emitted at all, and nothing reissues one`);
}

// The placement and convention fields are `unknown`: both surfaces take them
// straight off a request body (`POST /api/projects` delegates here), and
// `validatePlacementInput` and `creationSelection` do the narrowing.
export async function createProject({ name, conventions, noProjectConventions, system, remoteId, systemPath }: {
  name: string; conventions?: unknown; noProjectConventions?: unknown; system?: unknown; remoteId?: unknown; systemPath?: unknown;
}, { capabilities = hostPlatform.capabilities }: { capabilities?: PlatformCapabilities } = {}) {
  const selection = creationSelection({ conventions, noProjectConventions });
  if (remotePlacementRefused(capabilities, system)) throw capabilityRefusal('remoteSystems');
  const { text: conventionsDoc, degraded } = await composeProjectConventionsDocWithMeta(selection, {
    // Pass the placement here: no spawn regenerates CONVENTIONS.md, so without it
    // the project's first worker can run without the system note.
    system: placementDisclosure(system, systemPath),
  });
  const scaffold = await composeProjectScaffold(name, slugsOf(selection));
  const created = await fsCreateProject(name, { conventionsDoc, system, remoteId, systemPath });
  if (degraded) warnDegradedComposition('createProject', name);
  // The scaffold directive is RETURNED, not persisted — fold it into your FIRST
  // send_prompt to the project's first worker (see create_project's description).
  return { ...created, ...(scaffold ? { scaffold } : {}) };
}

// Like createProject, the selection and scaffold are checked and composed
// before anything is registered, and POST /api/projects/external shares this.
// A bad selection is a SOFT refusal, like every other adopt refusal; the
// scaffold rides on `ok:true` only and is never persisted.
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

// Both listings return an OBJECT so the catalog's `degraded` flag can ride
// along: neither `Array.prototype.map` nor `JSON.stringify` (applied to a
// non-text result by src/mcp/server.ts) carries an array's own property, and a
// conductor would read a short list during an outage as the complete one.
// `incomplete` is PRESENT ONLY WHEN DEGRADED: its presence is the signal, so the
// tool descriptions (system-prompt text, paid every session) need not mention it.
//
// ONE SENTENCE PER SURFACE, not a shared constant: only one of them is about
// something committed. Neither may assert that anything IS missing, because the
// flag fans out to every convention scope and carries no cause. A leading "may"
// governs only the clause it opens, so the consequence clause must be
// CONDITIONAL on the loss ("whatever is missing here…").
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

// isTextBearing is a handler-side filter, not part of the reconstruction engine
// (../reconstructMessages.ts).
function isTextBearing(m: ReconMessage): boolean {
  return m.text.length > 0 || !!m.narration || hasPlanOrQuestions(m);
}

// Prefixed to each body when get_recent_messages returns more than one
// message, so consecutive raw text blocks do not visually run together.
function messageBoundaryHeader(index: number, total: number, msgId: string, textChars: number): string {
  return `--- message ${index + 1}/${total} · ${msgId} · ${textChars} chars ---`;
}

// Index-numbered so a reader can answer_question by index.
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

// Segments are ordered by the arrival-order seq ../reconstructMessages.ts
// records, NOT hardcoded prose-then-plan; one missing its seq sorts last.
// Narration gets its own header so a reader never takes the worker's progress
// note for its answer.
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

// Spliced into a forwarded message's prose where MSG_TEXT_CAP cuts it. It is
// for the receiving worker (the conductor has no lever to raise the cap or
// re-forward differently), so it must say whether a recovery route exists
// (the plan file) without implying the path recovers the cut prose.
function forwardTruncationMarker(planPath: string | undefined): string {
  return planPath
    ? '--- [truncated: this message\'s prose exceeded the forward size cap and was cut here. The plan ' +
      `document at ${planPath} is complete — read it. The cut prose itself is not recoverable from your ` +
      'side; ask the orchestrator rather than inferring it.] ---'
    : '--- [truncated: this message\'s prose exceeded the forward size cap and was cut here. The ' +
      'remainder is not recoverable from your side — ask the orchestrator rather than inferring it.] ---';
}

// shared/forwardFrame.ts owns the frame layout, which the conversation view
// parses back into the forward bubble; this only renders the bodies, with
// get_recent_messages' own renderMessageBody.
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

// get_recent_messages. Payload, narration, default-call bonding and result
// budget: docs/protocol/mcp-results.md. Bonding exists because the CLI starts
// a fresh message after the ExitPlanMode/AskUserQuestion tool_result denial,
// which can split a turn's prose from that call.
export async function getRecentMessages(args: McpArgs, ctx: McpCtx) {
  const a = args as { sessionId: string; count?: number; includeToolCalls?: boolean; includeThinking?: boolean };
  const sel = await selectRecentMessages(a, ctx);
  if ('soft' in sel) return sel.soft;
  const verbatim = a.includeToolCalls === true;
  const limits = ctx.limits ?? TEXT_LIMITS;
  // No text-block boundary line in JSON: each entry already carries index, msgId
  // and textChars.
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

// The selection half of get_recent_messages, shared with send_prompt's
// `forward`. A retired session is served from its transcript, on a forward
// too: what governs a forward source is not liveness but the playbook gate
// (checkForwardSource, ../playbooks.ts).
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
  // Is there a PROCESS behind this selection? Not what `source` says: a live
  // worker whose ring evicted the range also reports 'disk'. Anything phrased
  // around what the worker will do next ("still working", "wait for its next
  // turn_end") must branch on THIS: telling a conductor to wait on a retired
  // session stalls it forever.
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

  const ringSatisfies = (includeToolCalls ? all : all.filter(isTextBearing)).length >= bondNeed;
  if (!ringSatisfies && inst.sessionId && inst.ring.trimmedBefore > 0) {
    const merged = await mergeRecentWithDisk(inst, all, includeThinking);
    if (merged) { all = merged; source = 'disk'; }
  }

  const filtered = includeToolCalls ? all : all.filter(isTextBearing);
  let messages = filtered.slice(-n);
  // A defaulted single-message slice bonds back to the turn's plan/question
  // message (see bondTrailingTurn).
  if (isDefaultCount && messages.length === 1) {
    messages = bondTrailingTurn(filtered, ringTurnIndex(ring));
  }
  const omittedToolOnly = includeToolCalls ? 0 : (all.length - filtered.length);

  return {
    sessionId: inst.sessionId as string, trimmedBefore: inst.ring.trimmedBefore,
    ring, messages, source, omittedToolOnly, requested: n, live: true,
  };
}

// get_recent_messages without its result-budget fit, for the idle-wake
// callback to fold the same selection into its stub (flattened by
// flattenPayload, src/toolContent.ts).
export async function buildRecentMessages({ sessionId, count, includeToolCalls = false, includeThinking = false }: {
  sessionId: string; count?: number; includeToolCalls?: boolean; includeThinking?: boolean;
}, ctx: McpCtx): Promise<{ meta: Record<string, unknown>; bodies: string[] } | { soft: SoftRefusal }> {
  const sel = await selectRecentMessages({ sessionId, count, includeToolCalls, includeThinking }, ctx);
  if ('soft' in sel) return sel;
  return renderRecentMessages(sel, includeToolCalls);
}

// The rendering half of buildRecentMessages. `stringCap`, when set, caps every
// string the result carries below its usual cap (`limits`); unset, the rendering is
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

  // One raw text block per message, in order, after the metadata block: block
  // k+1 ↔ messages[k]. meta always describes the raw prose, not the body with
  // its boundary line. plan/questions CONTENT lives only in the body; meta
  // carries presence markers (hasPlan/questionCount) so a caller can spot
  // which index to read.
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
    // On the disk path nothing is retained in memory, and this says so.
    retained: { firstSeq: trimmedBefore, lastSeq, trimmed: trimmedBefore > 0 },
  };
  // Never a bare ambiguous result: when we couldn't fill the request, say
  // why, in words true of the session's ACTUAL state. Live wordings ("the
  // agent is active", "...yet") on a retired read would send a conductor off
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
