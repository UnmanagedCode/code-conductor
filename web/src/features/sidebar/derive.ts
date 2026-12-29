// Pure derivations behind the sidebar tree: merging disk session lists with
// live instances, workspace grouping, the Projects-lens filter, and the
// reveal-on-select target. No React, no DOM.
import { CONDUCT_PROJECT, conductorChips, hasSessionId, isTopLevelConductor, liveDirectOwnerOf, ownerLabel, ownsRun, sessionFromInstance, workersOf, isLiveStatus } from '@shared/conductors';
import type { ConductorsSplit, SpawnedProject } from '@shared/conductors';
import { waitingOn } from '@shared/needsYou';
import { ALL_SCOPE, OTHER_SCOPE, conductorScope, isParked, resolveScope, type Scope } from '@shared/topics';
import type { TopicsDoc } from '@shared/wireRows';
import type { Instance, Project, Worktree } from '@/state/types';

/** A row of a Sessions subnode: a disk row with any live instance overlaid. */
export type SessionItem = {
  sessionId: string;
  title?: string | null;
  firstPrompt?: string | null;
  lastActivity?: number;
  instanceId?: string | null;
  instanceStatus?: string | null;
  instanceDisplayStatus?: string | null;
  instancePersistent?: boolean;
  instanceAwaitingWake?: boolean;
  instanceWaitingOnJob?: boolean;
  instanceOnRun?: boolean;
  conducted?: boolean;
  archived?: boolean;
  synthetic?: boolean;
  rootSessionId?: string | null;
  playbook?: string | null;
  stage?: string | null;
  [k: string]: unknown;
};

export const wtName = (i: Instance): string | null => i.worktree?.worktreeName ?? null;

/** Sessions-cache / fold key of a place: `project` or `project:worktree`. */
export const placeKeyOf = (project: string, worktree?: string | null) => (worktree ? `${project}:${worktree}` : project);
/** A Conductors-lens project or worktree row's fold key: the conductor or lead whose tree holds it, and its place key. */
export const treeRowKeyOf = (holder: string, placeKey: string) => `${holder}|${placeKey}`;

/**
 * Overlay live instances onto the on-disk list. A running instance whose jsonl
 * isn't on disk yet becomes a synthetic row. Newest activity first, one list whatever the rows' kinds.
 */
export function mergeLive(onDisk: any[] | null | undefined, live: Instance[]): SessionItem[] {
  const byId = new Map<string, SessionItem>((onDisk ?? []).map((s) => [s.sessionId, { ...s, instancePersistent: !!s.persistent }]));
  for (const inst of live) {
    if (!hasSessionId(inst)) continue;
    const row = byId.get(inst.sessionId);
    if (row) {
      row.instanceId = inst.id;
      row.instanceStatus = inst.status;
      row.instanceDisplayStatus = inst.displayStatus;
      row.instanceMode = inst.mode;
      row.instancePersistent = !!inst.persistent;
      row.instanceAwaitingWake = !!inst.awaitingWake;
      row.instanceWaitingOnJob = !!inst.waitingOnJob;
      row.instanceOnRun = ownsRun(inst);
      row.conducted = !!inst.conducted || !!row.conducted;
      if (inst.title) row.title = inst.title;
      row.rootSessionId = inst.rootSessionId ?? null;
      // A disk row carries no playbook binding: its instance's, running or exited, is the only one.
      row.playbook = inst.playbook ?? null;
      row.stage = inst.stage ?? null;
    } else {
      byId.set(inst.sessionId, sessionFromInstance(inst));
    }
  }
  return [...byId.values()].sort((a, b) => activityKey(b) - activityKey(a));
}

/** A row's place in newest-first order: a synthetic row with no activity yet is the newest. */
const activityKey = (s: SessionItem) => s.lastActivity ?? (s.synthetic ? Infinity : 0);

/** Live instances split by place: main checkout per project, and per `project:worktree`. */
export function partitionInstances(instances: Instance[]) {
  const directByProject = new Map<string, Instance[]>();
  const byWorktree = new Map<string, Instance[]>();
  for (const i of instances) {
    const wt = wtName(i);
    const map = wt ? byWorktree : directByProject;
    const key = wt ? `${i.project}:${wt}` : i.project;
    let arr = map.get(key);
    if (!arr) map.set(key, (arr = []));
    arr.push(i);
  }
  return { directByProject, byWorktree };
}

/** Disk count plus live sessions the cached disk list does not know yet. */
export function sessionsTotal(
  { key, liveInstances, summary }: { key: string; liveInstances: Instance[]; summary?: { count?: number } | null },
  cache: Map<string, any[]>,
) {
  const onDisk = summary?.count ?? 0;
  let extra = 0;
  if (onDisk > 0 || liveInstances.length > 0) {
    const cached = cache.get(key);
    if (cached) {
      const sids = new Set(cached.map((s) => s.sessionId));
      for (const i of liveInstances) if (i.sessionId && !sids.has(i.sessionId)) extra++;
    } else {
      extra = liveInstances.length;
    }
  }
  return onDisk + extra;
}

/** Whether a project lists anything: a worktree, or a session in its main checkout (`mainTotal`, from `sessionsTotal`). Any worktree's sessions imply the worktree. */
export const projectHasContent = (project: Project, mainTotal: number) =>
  (Array.isArray(project.worktrees) && project.worktrees.length > 0) || mainTotal > 0;

/** A project row's fold: the user's explicit choice, else open exactly when the project has a worktree or a session. */
export const projectOpenOf = ({ opened, collapsed, hasContent }: { opened: boolean; collapsed: boolean; hasContent: boolean }) =>
  collapsed ? false : opened ? true : hasContent;

export const hasHandSession = ({ liveInstances, summary }: { liveInstances: Instance[]; summary?: { handCount?: number } | null }) =>
  (summary?.handCount ?? 0) > 0 || liveInstances.some((i) => !i.conducted);

/** `''` (All), `'hand'` (Hand-spawned only) or an owner sessionId. */
export type Filter = string;
export const filterOwner = (filter: Filter) => (filter && filter !== 'hand' ? filter : null);

export function chipsOf(sid: string, instances: Instance[], spawns: Record<string, SpawnedProject[]>, registered: Set<string>) {
  return conductorChips({ workers: workersOf(sid, instances), spawned: spawns[sid] ?? [], registered });
}

/**
 * The projects a conductor filter lists: the owner's chip projects (its direct workers' and its spawn history's) plus
 * the project of every live instance it is the root owner of, so a section lead's worker's project stays listed
 * whatever spawn history has recorded yet.
 */
export function filterProjects(owner: string, instances: Instance[], spawns: Record<string, SpawnedProject[]>, registered: Set<string>): Set<string> {
  return new Set([
    ...chipsOf(owner, instances, spawns, registered).map((c) => c.project),
    ...instances.filter((i) => i.rootSessionId === owner).map((i) => i.project),
  ]);
}

/** Filter options: All, Hand-spawned, each conductor with a chip, then other live owners. */
export function filterOptions(
  { conductors, instances, spawns, registered }: { conductors: ConductorsSplit; instances: Instance[]; spawns: Record<string, SpawnedProject[]>; registered: Set<string> },
): { value: string; label: string }[] {
  const order: string[] = [];
  for (const c of [...conductors.live, ...conductors.inactive]) {
    if (chipsOf(c.sessionId, instances, spawns, registered).length > 0) order.push(c.sessionId);
  }
  for (const i of instances) {
    const sid = i.rootSessionId;
    if (sid && !order.includes(sid)) order.push(sid);
  }
  return [
    { value: '', label: 'All sessions' },
    { value: 'hand', label: 'Hand-spawned only' },
    ...order.map((sid) => ({ value: sid, label: ownerLabel(sid, { conductors, instances }) })),
  ];
}

/** Does `filter` show this instance's row? */
export function filterShows(filter: Filter, inst: Instance) {
  const owner = filterOwner(filter);
  if (owner) return inst.rootSessionId === owner;
  return filter === 'hand' ? !inst.conducted : true;
}

/** What a scope needs from the model to decide what it shows. */
export type ScopeCtx = { filter: Filter; owners: Map<string, Set<string>>; byWorktree: Map<string, Instance[]> };

/** A place's rows under the scope: an owner's (live) rows, or the non-conducted ones for Hand. */
export function scopeSessionRows<T extends SessionItem>(rows: T[], filter: Filter): T[] {
  const owner = filterOwner(filter);
  return rows.filter((s) => (owner ? s.rootSessionId === owner : filter === 'hand' ? !s.conducted : true));
}

const worktreeHasHand = (project: string, wt: Worktree, byWorktree: ScopeCtx['byWorktree']) =>
  hasHandSession({ liveInstances: byWorktree.get(placeKeyOf(project, wt.worktreeName)) ?? [], summary: wt.sessions as { handCount?: number } | undefined });

/** The worktrees of `project` the scope lists. */
export function scopeWorktrees({ project, worktrees, filter, owners, byWorktree }: ScopeCtx & { project: Project; worktrees: Worktree[] }): Worktree[] {
  const owner = filterOwner(filter);
  if (owner) return worktrees.filter((wt) => owners.get(placeKeyOf(project.name, wt.worktreeName))?.has(owner));
  if (filter === 'hand') return worktrees.filter((wt) => worktreeHasHand(project.name, wt, byWorktree));
  return worktrees;
}

/** Whether the scope lists a project at all. `ownedProjects` is the owner's `filterProjects`: its chip projects plus the projects of its root-owned live instances. */
export function scopeShowsProject({ project, direct, filter, byWorktree, ownedProjects }: ScopeCtx & {
  project: Project; direct: Instance[]; ownedProjects: Set<string>;
}): boolean {
  if (filterOwner(filter)) return ownedProjects.has(project.name);
  if (filter !== 'hand') return true;
  const worktrees: Worktree[] = Array.isArray(project.worktrees) ? project.worktrees : [];
  return hasHandSession({ liveInstances: direct, summary: project.sessions })
    || worktrees.some((wt) => worktreeHasHand(project.name, wt, byWorktree));
}

/** Whether the scope shows a project's main-checkout Sessions group and its Worktrees group. `total` is the unscoped session count. */
export function scopeShowsMain({ project, direct, total, filter, owners, byWorktree }: ScopeCtx & {
  project: Project; direct: Instance[]; total: number;
}): { sessions: boolean; worktrees: boolean } {
  const worktrees: Worktree[] = Array.isArray(project.worktrees) ? project.worktrees : [];
  const owner = filterOwner(filter);
  if (owner) {
    return {
      sessions: direct.some((i) => i.rootSessionId === owner),
      worktrees: worktrees.some((wt) => owners.get(placeKeyOf(project.name, wt.worktreeName))?.has(owner)),
    };
  }
  if (filter === 'hand') {
    return { sessions: hasHandSession({ liveInstances: direct, summary: project.sessions }), worktrees: worktrees.some((wt) => worktreeHasHand(project.name, wt, byWorktree)) };
  }
  return { sessions: total > 0, worktrees: worktrees.length > 0 };
}

export type ProjectGroup = { workspace: string; members: Project[]; count: number };

/**
 * Workspaces (sorted, empty ones kept) then unassigned projects, both narrowed
 * by `visible`. A workspace whose members are all hidden by an active filter drops out.
 */
export function groupProjects({ projects, workspaces, visible, filtering, keep }: {
  projects: Project[]; workspaces: string[]; visible: (p: Project) => boolean; filtering: boolean;
  /** A workspace that stays listed with no visible member (a name hit of the text filter). */
  keep?: (workspace: string) => boolean;
}): { groups: ProjectGroup[]; unassigned: Project[] } {
  const byWorkspace = new Map<string, Project[]>();
  const unassigned: Project[] = [];
  for (const p of projects) {
    const w = typeof p.workspace === 'string' && p.workspace.trim() !== '' ? p.workspace.trim() : null;
    if (!w) { unassigned.push(p); continue; }
    let arr = byWorkspace.get(w);
    if (!arr) byWorkspace.set(w, (arr = []));
    arr.push(p);
  }
  for (const name of workspaces) if (!byWorkspace.has(name)) byWorkspace.set(name, []);
  const groups = [...byWorkspace.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((workspace) => {
      const all = byWorkspace.get(workspace)!;
      return { workspace, members: all.filter(visible), count: all.length };
    })
    .filter((g) => !filtering || g.members.length > 0 || !!keep?.(g.workspace));
  return { groups, unassigned: unassigned.filter(visible) };
}

export type RevealTarget = {
  workspace: string | null;
  /** The Projects-lens project row holding the selection. */
  projectRow: string | null;
  /** The Projects-lens worktree row holding it, by place key. */
  worktreeRow: string | null;
  /** The Conductors-lens project and worktree rows on its path, under the holder (its section lead, else its conductor): `treeRowKey`s. */
  treeRows: string[];
  conductor: string | null;
  /** The live section leads on the selection's spawn chain below `conductor`, root-first: each block nests in the one before. */
  leads: string[];
  /** The topic section whose Inactive group holds the conductor. */
  inactive: Scope | null;
  filter: Filter | null;
  /** The topic scope to switch to when the current one hides the holder: its conductor's scope, or Other for a hand session. */
  scope: Scope | null;
  /** The topic section holding the conductor, to open if collapsed. */
  topicSection: Scope | null;
  /** The topic section whose Parked group holds the conductor. */
  parked: Scope | null;
};

/**
 * Where a top-level conductor sits under topics: the scope to switch to when `scope` hides it, its section, and its Parked
 * group, or its Inactive group when `inactive` (a parked conductor sits in Parked, never under Inactive).
 */
export function topicReveal(conductorSid: string, topics: TopicsDoc, scope: Scope, inactive: boolean): Pick<RevealTarget, 'scope' | 'topicSection' | 'parked' | 'inactive'> {
  const own = conductorScope(topics, conductorSid);
  const current = resolveScope(topics, scope);
  const parked = isParked(topics, conductorSid);
  return {
    scope: current !== ALL_SCOPE && current !== own ? own : null,
    topicSection: own,
    parked: parked ? own : null,
    inactive: inactive && !parked ? own : null,
  };
}

/** What a selection opens in both lenses, and the filter and topic scope it switches to when the current ones hide it. */
export function revealTarget({ inst, instances, projects, conductors, filter, topics, scope }: {
  inst: Instance; instances: Instance[]; projects: Project[]; conductors: ConductorsSplit; filter: Filter; topics: TopicsDoc; scope: Scope;
}): RevealTarget {
  const t: RevealTarget = { workspace: null, projectRow: null, worktreeRow: null, treeRows: [], conductor: null, leads: [], inactive: null, scope: null, topicSection: null, parked: null, filter: null };
  const isConductor = isTopLevelConductor(inst);
  const conductorSid = isConductor ? inst.sessionId : inst.rootSessionId;
  const inInactive = conductors.inactive.some((c) => c.sessionId === conductorSid);
  if (conductorSid && (inInactive || conductors.live.some((c) => c.sessionId === conductorSid))) {
    if (!isConductor) t.conductor = conductorSid;
    Object.assign(t, topicReveal(conductorSid, topics, scope, inInactive));
  } else if (!inst.conducted) {
    // A hand-spawned session is Other: a topic scope hides its strip entry.
    const current = resolveScope(topics, scope);
    if (current !== ALL_SCOPE && current !== OTHER_SCOPE) t.scope = OTHER_SCOPE;
  }
  if (!isConductor) t.leads = leadChainOf(inst, instances);
  const p = isConductor ? null : projects.find((q) => q.name === inst.project);
  if (p) {
    const ws = typeof p.workspace === 'string' ? p.workspace.trim() : '';
    if (ws) t.workspace = ws;
    const wt = wtName(inst);
    t.projectRow = p.name;
    if (wt) t.worktreeRow = placeKeyOf(p.name, wt);
    if (!filterShows(filter, inst)) t.filter = inst.rootSessionId || (inst.conducted ? '' : 'hand');
  }
  const holder = t.leads.at(-1) ?? t.conductor;
  if (holder && !isConductor && inst.project !== CONDUCT_PROJECT) {
    const wt = wtName(inst);
    t.treeRows = [treeRowKeyOf(holder, inst.project), ...(wt ? [treeRowKeyOf(holder, placeKeyOf(inst.project, wt))] : [])];
  }
  return t;
}

/** The live section leads between `inst` and its root conductor, root-first: each one's live direct owner, walked up. */
function leadChainOf(inst: Instance, instances: Instance[]): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: Instance | undefined = inst;
  while (cur) {
    const direct = liveDirectOwnerOf(cur, instances);
    if (!direct || direct === inst.rootSessionId || seen.has(direct)) break;
    seen.add(direct);
    chain.push(direct);
    cur = instances.find((i) => i.sessionId === direct);
  }
  return chain.reverse();
}

/** Whether a dot of this status reads as running (green): a turn or a running tool, never merely a live idle instance. */
export const isRunningDot = (status: string | null | undefined) => status === 'turn' || status === 'running';

/** A container row's roll-up: its session count, and how many of its live instances run and need you. */
export type Rollup = { total: number; running: number; waiting: number };

/** The roll-up of `total` sessions whose live instances are `instances`: a needs-you instance counts as waiting, not running. */
export function rollupOf(instances: readonly Instance[], total: number): Rollup {
  let running = 0;
  let waiting = 0;
  for (const i of instances) {
    const d = dotState({ status: i.displayStatus ?? i.status, awaitingWake: i.awaitingWake, waitingOnJob: i.waitingOnJob, awaitingUser: i.awaitingUser });
    if (d.needsYou) waiting++;
    else if (isRunningDot(d.status)) running++;
  }
  return { total, running, waiting };
}

/** Sums roll-ups. */
export const addRollups = (rs: readonly Rollup[]): Rollup =>
  rs.reduce((a, r) => ({ total: a.total + r.total, running: a.running + r.running, waiting: a.waiting + r.waiting }), { total: 0, running: 0, waiting: 0 });

export type RollPart = { kind: 'total' | 'running' | 'waiting'; text: string };

/** A place's roll-up as its non-zero parts: `N · R running · W waiting`. */
export function placeParts(r: Rollup): RollPart[] {
  const parts: RollPart[] = [];
  if (r.total > 0) parts.push({ kind: 'total', text: String(r.total) });
  if (r.running > 0) parts.push({ kind: 'running', text: `${r.running} running` });
  if (r.waiting > 0) parts.push({ kind: 'waiting', text: `${r.waiting} waiting` });
  return parts;
}

/** A topic section's roll-up as its non-zero parts: `W waiting · R running`. */
export function topicParts(c: { waiting: number; running: number }): RollPart[] {
  const parts: RollPart[] = [];
  if (c.waiting > 0) parts.push({ kind: 'waiting', text: `${c.waiting} waiting` });
  if (c.running > 0) parts.push({ kind: 'running', text: `${c.running} running` });
  return parts;
}

/** A place roll-up's long form: `7 sessions: 3 running, 1 waiting, 3 idle`. */
export function rollupTitle(r: Rollup): string {
  const idle = Math.max(0, r.total - r.running - r.waiting);
  const parts = [r.running && `${r.running} running`, r.waiting && `${r.waiting} waiting`, idle && `${idle} idle`].filter(Boolean);
  return `${r.total} session${r.total === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/** The dot's run state for a session-like row. */
export function dotState(s: { status?: string | null; awaitingWake?: boolean; waitingOnJob?: boolean; onRun?: boolean; awaitingUser?: string | null }) {
  const status = s.status ?? 'offline';
  const needsYou = !!s.awaitingUser && status !== 'offline' && isLiveStatus(status);
  return { status, waiting: waitingOn(status, s.awaitingWake, s.waitingOnJob, s.onRun), needsYou };
}

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 560;
export const SIDEBAR_DEFAULT_WIDTH = 288;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'code-conductor:sidebar-width';
