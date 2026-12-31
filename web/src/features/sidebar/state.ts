// Sidebar-only UI state: which groups are open, the Projects-lens filter, the
// per-place session-list cache, and the 15s tick that keeps "ago" labels fresh.
import { createSignal, createStore, useSignal, useStore } from '@/state/createStore';
import { localStore } from '@shared/pageScope';
import { agoTick } from '@/app/agoTick';
import { appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import { on } from '@/app/events';
import type { uiStore } from '@/app/ui';
import { loadSessions } from '@/app/sessionActions';
import { placeKeyOf, wtName, type Filter } from './derive';

const WORKSPACES_EXPANDED_KEY = 'code-conductor:workspaces-expanded';
const OTHER_COLLAPSED_KEY = 'code-conductor:other-projects-collapsed';
const TOPICS_COLLAPSED_KEY = 'code-conductor:topics-collapsed';

function loadList(key: string): string[] {
  try {
    const arr = JSON.parse(localStore()?.getItem(key) ?? '[]');
    return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function saveList(key: string, list: string[]) {
  try {
    if (list.length === 0) localStore()?.removeItem(key);
    else localStore()?.setItem(key, JSON.stringify(list));
  } catch { /* private mode / quota */ }
}

function loadFlag(key: string): boolean {
  try {
    return localStore()?.getItem(key) === '1';
  } catch {
    return false;
  }
}

function saveFlag(key: string, on: boolean) {
  try {
    if (on) localStore()?.setItem(key, '1');
    else localStore()?.removeItem(key);
  } catch { /* private mode / quota */ }
}

export type SidebarUi = {
  /** Projects-lens project rows the user closed. An untoggled row is open when it has a worktree or a session (`projectOpenOf`). */
  collapsedProjects: string[];
  /** Projects-lens project rows the user opened, so an empty project stays open. */
  openedProjects: string[];
  /** Projects-lens worktree rows open, by place key (closed by default). */
  expandedWorktrees: string[];
  /** Conductors-lens project and worktree rows the user closed, keyed `<holder sid>|<place key>` (open by default). */
  collapsedTreeRows: string[];
  /** Workspaces open (closed by default; persisted). */
  expandedWorkspaces: string[];
  /** The Other projects band (projects with no workspace) is collapsed (open by default; persisted under its own key, so no workspace name can collide with it). */
  otherProjectsCollapsed: boolean;
  /** Conductor blocks expanded into their tree. */
  expandedConductors: string[];
  /** Conductors-list topic sections the user collapsed, by scope key (open by default; persisted). */
  collapsedTopics: string[];
  /** Topic sections whose Parked group is open, by scope key (closed by default). */
  openParked: string[];
  /** Topic sections whose Inactive group is open, by scope key (closed by default; not persisted). */
  openInactive: string[];
  filter: Filter;
};

export const sidebarStore = createStore<SidebarUi>({
  collapsedProjects: [],
  openedProjects: [],
  expandedWorktrees: [],
  collapsedTreeRows: [],
  expandedWorkspaces: loadList(WORKSPACES_EXPANDED_KEY),
  otherProjectsCollapsed: loadFlag(OTHER_COLLAPSED_KEY),
  expandedConductors: [],
  collapsedTopics: loadList(TOPICS_COLLAPSED_KEY),
  openParked: [],
  openInactive: [],
  filter: '',
});

const toggleIn = (list: string[], key: string, on: boolean) =>
  on ? (list.includes(key) ? list : [...list, key]) : list.filter((k) => k !== key);

export function setProjectOpen(project: string, open: boolean) {
  sidebarStore.set((s) => ({
    collapsedProjects: toggleIn(s.collapsedProjects, project, !open),
    openedProjects: toggleIn(s.openedProjects, project, open),
  }));
}
/** Drops a project's explicit close, so its row follows the default again (open while it has a worktree or a session). */
export function clearProjectClose(project: string) {
  sidebarStore.set((s) => ({ collapsedProjects: toggleIn(s.collapsedProjects, project, false) }));
}
/** Opens or closes a worktree row, by its place key. */
export function setWorktreeOpen(placeKey: string, open: boolean) {
  sidebarStore.set((s) => ({ expandedWorktrees: toggleIn(s.expandedWorktrees, placeKey, open) }));
}
/** Opens or closes a Conductors-lens project or worktree row, by its `treeRowKeyOf` key. */
export function setTreeRowOpen(key: string, open: boolean) {
  sidebarStore.set((s) => ({ collapsedTreeRows: toggleIn(s.collapsedTreeRows, key, !open) }));
}
export function setWorkspaceOpen(name: string, open: boolean) {
  const next = toggleIn(sidebarStore.get().expandedWorkspaces, name, open);
  sidebarStore.set({ expandedWorkspaces: next });
  saveList(WORKSPACES_EXPANDED_KEY, next);
}
export function setOtherProjectsOpen(open: boolean) {
  sidebarStore.set({ otherProjectsCollapsed: !open });
  saveFlag(OTHER_COLLAPSED_KEY, !open);
}
export function setTopicOpen(key: string, open: boolean) {
  const next = toggleIn(sidebarStore.get().collapsedTopics, key, !open);
  sidebarStore.set({ collapsedTopics: next });
  saveList(TOPICS_COLLAPSED_KEY, next);
}
export function setParkedOpen(key: string, open: boolean) {
  sidebarStore.set((s) => ({ openParked: toggleIn(s.openParked, key, open) }));
}
export function setInactiveOpen(key: string, open: boolean) {
  sidebarStore.set((s) => ({ openInactive: toggleIn(s.openInactive, key, open) }));
}
export function setConductorOpen(sid: string, open: boolean) {
  sidebarStore.set((s) => ({ expandedConductors: toggleIn(s.expandedConductors, sid, open) }));
}
export function setFilter(filter: Filter) {
  sidebarStore.set({ filter });
}

export function useSidebarUi() {
  return useStore(sidebarStore, (s) => s);
}

// ── Session lists ────────────────────────────────────────────────────────

/** place key → on-disk session rows (GET …/sessions), filled lazily when a subnode opens. */
export const sessionsCache = new Map<string, any[]>();
const loading = new Map<string, Promise<void>>();
const errors = new Map<string, string>();
export const sessionsSignal = createSignal();

export function invalidateSessions(key?: string) {
  if (key) { sessionsCache.delete(key); errors.delete(key); }
  else { sessionsCache.clear(); errors.clear(); }
  sessionsSignal.bump();
}

export function sessionsStatus(key: string): 'ready' | 'loading' | 'error' | 'idle' {
  if (sessionsCache.has(key)) return 'ready';
  if (loading.has(key)) return 'loading';
  if (errors.has(key)) return 'error';
  return 'idle';
}
export const sessionsError = (key: string) => errors.get(key) ?? null;

/** Fetch a place's session list once; concurrent calls coalesce. */
export function ensureSessions(project: string, worktree: string | null): Promise<void> {
  const key = placeKeyOf(project, worktree);
  if (sessionsCache.has(key)) return Promise.resolve();
  const pending = loading.get(key);
  if (pending) return pending;
  // A failed load stays failed until the next invalidation (no hot retry loop).
  if (errors.has(key)) return Promise.resolve();
  const p = (async () => {
    try {
      const rows = await loadSessions(project, worktree);
      sessionsCache.set(key, Array.isArray(rows) ? rows : []);
    } catch (e: any) {
      errors.set(key, e?.message ?? String(e));
    } finally {
      loading.delete(key);
      sessionsSignal.bump();
    }
  })();
  loading.set(key, p);
  sessionsSignal.bump();
  return p;
}

// Cache invalidation from the outside world.
on('sessionsStale', (place) => invalidateSessions(place ? placeKeyOf(place.project, place.worktree) : undefined));

let prevSids = new Set<string | null>();
let prevStatus = new Map<string, string>();
appStore.subscribe(() => {
  const instances: Instance[] = appStore.get().instances;
  const sids = new Set(instances.map((i) => i.sessionId));
  let changed = sids.size !== prevSids.size;
  if (!changed) for (const s of sids) if (!prevSids.has(s)) { changed = true; break; }
  prevSids = sids;
  // A session appearing or disappearing changes which disk rows exist.
  if (changed) { invalidateSessions(); }
  // A turn ending writes the transcript: refetch that place's list.
  const next = new Map<string, string>();
  for (const i of instances) {
    next.set(i.id, i.status);
    const before = prevStatus.get(i.id);
    if (!changed && before && before !== 'idle' && i.status === 'idle') invalidateSessions(placeKeyOf(i.project, wtName(i)));
  }
  prevStatus = next;
});

// ── Lens scroll ──────────────────────────────────────────────────────────

type Lens = ReturnType<typeof uiStore.get>['lens'];
/** Each lens's body scroll offset. Module state, so the phone drawer's remount keeps it; not a store, so a scroll re-renders nothing. */
const lensScroll = new Map<Lens, number>();
export const lensScrollOf = (lens: Lens) => lensScroll.get(lens) ?? 0;
export function setLensScroll(lens: Lens, top: number) {
  lensScroll.set(lens, top);
}
/** Forgets every offset (tests). */
export function resetLensScroll() {
  lensScroll.clear();
}

// ── Ago ticker ───────────────────────────────────────────────────────────

export { agoTick };
export const useAgoTick = () => useSignal(agoTick);
