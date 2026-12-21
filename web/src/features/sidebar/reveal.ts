// Reveal on select: every selection opens the rows that hold the session in
// both lenses (workspace, project and worktree rows, conductor bubble and
// a section lead's block in it, the project and worktree rows of its tree, its topic section and its Parked or Inactive group) and switches a filter or a
// topic scope that hides it — once per selection, so a
// group the user collapses afterwards stays collapsed. A selection whose
// instance isn't listed yet (a resume in flight) is revealed when it appears. A project the host's Projects-lens scope
// hides is never revealed: none of its groups open and no filter is cleared for it.
import { ApiError, apiFetch } from '@shared/http';
import { appStore } from '@/state/app';
import { inProjectsScope, lensAllowed, projectsScope } from '@/state/embed';
import { on } from '@/app/events';
import { refreshProjects } from '@/app/controller';
import { deriveConductors, isLiveStatus } from '@shared/conductors';
import type { Instance } from '@/state/types';
import { placeKeyOf, projectHasContent, revealTarget, topicReveal, type RevealTarget } from './derive';
import { scopeStore, setScope, topicsStore } from '@/features/topics/store';
import { sessionLabel } from '@shared/promptPreview';
import { clearQuery, textFilterStore } from './textFilterState';
import { matchesAll, tokensOf, workspaceOf } from './textFilter';
import { ensureSessions, sessionsCache, setConductorOpen, setFilter, clearProjectClose, setInactiveOpen, setParkedOpen, setTopicOpen, setOtherProjectsOpen, setTreeRowOpen, setWorkspaceOpen, setWorktreeOpen, sidebarStore } from './state';

let lastActive: string | null = null;
let pending: string | null = null;

/** Scrolls every selected row under `root` into view. */
export function scrollActiveIntoView(root: ParentNode) {
  for (const el of root.querySelectorAll('[data-active="true"]')) {
    (el as HTMLElement).scrollIntoView?.({ block: 'nearest' });
  }
}

let frame = 0;
/** One scroll per frame however many reveals ask for it: a selection reveals through both arms. */
function scheduleScroll() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    scrollActiveIntoView(document);
  });
}

/** Switches a topic scope that hides the holder, and opens its topic section and its Parked or Inactive group. */
function applyTopicReveal(t: Pick<RevealTarget, 'scope' | 'topicSection' | 'parked' | 'inactive'>) {
  if (t.scope) setScope(t.scope);
  if (t.topicSection) setTopicOpen(t.topicSection, true);
  if (t.parked) setParkedOpen(t.parked, true);
  if (t.inactive) setInactiveOpen(t.inactive, true);
}

/** Opens, in both lenses, what holds `inst`, and scrolls its rows into view. */
function revealInstance(inst: Instance) {
  generation++;
  const { instances, projects, conductSessions } = appStore.get();
  const conductors = deriveConductors({ conductRows: conductSessions, instances });
  const t = revealTarget({ inst, instances, projects: projects.filter((p) => inProjectsScope(p, projectsScope())), conductors, filter: sidebarStore.get().filter, topics: topicsStore.get().doc, scope: scopeStore.get().scope });
  applyTopicReveal(t);
  if (t.workspace) setWorkspaceOpen(t.workspace, true);
  else if (t.projectRow) setOtherProjectsOpen(true);
  // A revealed session makes its project non-empty, so the default opens the row; only an explicit close needs lifting.
  if (t.projectRow) clearProjectClose(t.projectRow);
  if (t.worktreeRow) setWorktreeOpen(t.worktreeRow, true);
  for (const k of t.treeRows) setTreeRowOpen(k, true);
  if (t.conductor) setConductorOpen(t.conductor, true);
  for (const lead of t.leads) setConductorOpen(lead, true);
  if (t.filter != null) setFilter(t.filter);
  scheduleScroll();
}

function tryReveal() {
  const { activeId, instances } = appStore.get();
  if (activeId !== lastActive) {
    lastActive = activeId;
    pending = activeId;
  }
  if (!pending) return;
  const inst = instances.find((i) => i.id === pending);
  if (!inst) return;
  pending = null;
  revealInstance(inst);
}

appStore.subscribe(tryReveal);

let pendingSid: string | null = null;
/** Bumped by every reveal, so an awaited disk reveal finds out a newer one has superseded it. */
let generation = 0;

function tryRevealSession() {
  if (!pendingSid) return;
  const { instances, conductSessions } = appStore.get();
  const carrying = instances.filter((i) => i.sessionId === pendingSid);
  const inst = carrying.find((i) => isLiveStatus(i.status)) ?? carrying[0];
  if (inst) {
    pendingSid = null;
    revealInstance(inst);
    return;
  }
  // No instance carries it: an inactive conductor known only from its disk row sits in its topic section's Inactive
  // group, or in its Parked group when parked.
  if (deriveConductors({ conductRows: conductSessions, instances }).inactive.some((c) => c.sessionId === pendingSid)) {
    const t = topicReveal(pendingSid, topicsStore.get().doc, scopeStore.get().scope, true);
    pendingSid = null;
    applyTopicReveal(t);
    scheduleScroll();
    return;
  }
  // A session on disk only (an exited worker) has a row only in the Projects lens, inside its project's groups.
  if (!lensAllowed('projects')) {
    pendingSid = null;
    return;
  }
  if (diskTarget?.sid !== pendingSid) {
    void locateOnDisk(pendingSid);
    return;
  }
  const { sid, project, worktree } = diskTarget;
  // On a cold sidebar the project list has not landed: stay pending, the list's arrival retries.
  const listed = appStore.get().projects.find((p) => p.name === project);
  if (!listed) return;
  if (!inProjectsScope(listed, projectsScope())) { pendingSid = null; diskTarget = null; return; }
  pendingSid = null;
  diskTarget = null;
  const mine = ++generation;
  if (typeof listed.workspace === 'string' && listed.workspace.trim()) setWorkspaceOpen(listed.workspace.trim(), true);
  else setOtherProjectsOpen(true);
  clearProjectClose(project);
  if (worktree) setWorktreeOpen(placeKeyOf(project, worktree), true);
  // An owner filter hides the row's project, so it gives way, as it does for a live session.
  if (sidebarStore.get().filter !== '') setFilter('');
  // The row shows only while its project has content, and the summary may predate the session (one cc did not spawn):
  // read the list again, only when the default would leave the row closed, and record nothing as the user's choice.
  const content = projectHasContent(listed, listed.sessions?.count ?? 0);
  if (content) { finishDiskReveal(sid, project, worktree); return; }
  void refreshProjects()
    .catch((e) => console.warn('refreshProjects before a reveal failed:', e))
    .then(() => { if (mine === generation) finishDiskReveal(sid, project, worktree); });
}

/** Loads the revealed disk session's place, lets a text query that hides its row give way, and scrolls to it. */
function finishDiskReveal(sid: string, project: string, worktree: string | null) {
  const listed = appStore.get().projects.find((p) => p.name === project);
  // The host scope may have narrowed while the project list was re-read: a hidden project loads and clears nothing.
  if (!listed || !inProjectsScope(listed, projectsScope())) return;
  const mine = generation;
  void ensureSessions(project, worktree).then(() => {
    if (mine !== generation || !inProjectsScope(listed, projectsScope())) return;
    // A text query gives way only when it hides this row: the tree matches a row on its workspace, project, worktree,
    // branch and label together (searchTree), so a query that still matches leaves the user's search alone.
    const tokens = tokensOf(textFilterStore.get().query);
    const row = sessionsCache.get(placeKeyOf(project, worktree))?.find((r) => r.sessionId === sid);
    if (tokens.length > 0 && row) {
      const wt = worktree ? listed.worktrees.find((w) => w.worktreeName === worktree) : null;
      if (!matchesAll(tokens, [workspaceOf(listed), project, worktree, wt?.branch, sessionLabel(row)])) clearQuery();
    }
    scheduleScroll();
  });
}

/** The place the pending session's disk row sits in, once looked up. */
let diskTarget: { sid: string; project: string; worktree: string | null } | null = null;
/** The pending session id already asked about, so a list change does not ask again. */
let located: string | null = null;

/** Looks up where the on-disk session `sid` lives. Not found (it may be listed later) keeps it pending; a failed read or a newer message drops this attempt, so the next message for it asks again. */
async function locateOnDisk(sid: string) {
  if (located === sid) return;
  located = sid;
  const mine = generation;
  try {
    const hit = await apiFetch<{ project: string; worktreeName: string | null } | null>(`/api/sessions/${encodeURIComponent(sid)}/locate`);
    // A newer reveal supersedes this lookup: drop the pending session too, so a later list change cannot reveal it late.
    if (mine !== generation) { located = null; if (pendingSid === sid) pendingSid = null; return; }
    if (pendingSid !== sid) { located = null; return; }
    if (!hit?.project) return;
    diskTarget = { sid, project: hit.project, worktree: hit.worktreeName };
    tryRevealSession();
  } catch (e) {
    located = null;
    if (e instanceof ApiError && e.status === 404) { located = sid; return; }
    if (pendingSid === sid) pendingSid = null;
    if (!(e instanceof ApiError)) console.warn('reveal: locating the session failed:', e);
  }
}

appStore.subscribe(tryRevealSession);

/**
 * Reveals session `sessionId` by id, whatever selection says (the sidebar page's host names the shown session): a live
 * instance carrying it is preferred, else any listed one, else an inactive conductor row. A session no list carries yet
 * is revealed when it appears, and a repeat for the same session opens what holds it again; `null` drops a pending one.
 */
export function revealSession(sessionId: string | null) {
  generation++;
  pendingSid = sessionId;
  located = null;
  diskTarget = null;
  tryRevealSession();
}

// A selection reveals even when it names the selected session: a click on the
// selected row or its strip entry re-opens what the user collapsed on its path.
on('select', ({ id }) => {
  pending = id;
  tryReveal();
});
