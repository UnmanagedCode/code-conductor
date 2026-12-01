// Reveal on select: every selection opens the groups that hold the session in
// both lenses (workspace, Worktrees, Sessions subnode, conductor bubble and
// a section lead's block in it, Inactive) and switches a filter that hides it — once per selection, so a
// group the user collapses afterwards stays collapsed. A selection whose
// instance isn't listed yet (a resume in flight) is revealed when it appears.
import { appStore } from '@/state/app';
import { on } from '@/app/events';
import { deriveConductors, isLiveStatus } from '@shared/conductors';
import type { Instance } from '@/state/types';
import { revealTarget } from './derive';
import { setConductorOpen, setFilter, setSessionsOpen, setWorkspaceOpen, setWorktreesOpen, sidebarStore } from './state';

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

/** Opens, in both lenses, what holds `inst`, and scrolls its rows into view. */
function revealInstance(inst: Instance) {
  const { instances, projects, conductSessions } = appStore.get();
  const conductors = deriveConductors({ conductRows: conductSessions, instances });
  const t = revealTarget({ inst, instances, projects, conductors, filter: sidebarStore.get().filter });
  if (t.workspace) setWorkspaceOpen(t.workspace, true);
  if (t.worktreesOf) setWorktreesOpen(t.worktreesOf, true);
  if (t.sessionsKey) setSessionsOpen(t.sessionsKey, true);
  if (t.conductor) setConductorOpen(t.conductor, true);
  if (t.sectionLead) setConductorOpen(t.sectionLead, true);
  if (t.inactive) sidebarStore.set({ inactiveOpen: true });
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
  // No instance carries it: an inactive conductor known only from its disk row sits in the Inactive group.
  if (deriveConductors({ conductRows: conductSessions, instances }).inactive.some((c) => c.sessionId === pendingSid)) {
    pendingSid = null;
    sidebarStore.set({ inactiveOpen: true });
    scheduleScroll();
  }
}

appStore.subscribe(tryRevealSession);

/**
 * Reveals session `sessionId` by id, whatever selection says (the sidebar page's host names the shown session): a live
 * instance carrying it is preferred, else any listed one, else an inactive conductor row. A session no list carries yet
 * is revealed when it appears; `null` drops a pending one.
 */
export function revealSession(sessionId: string | null) {
  pendingSid = sessionId;
  tryRevealSession();
}

// A selection reveals even when it names the selected session: a click on the
// selected row or its strip entry re-opens what the user collapsed on its path.
on('select', ({ id }) => {
  pending = id;
  tryReveal();
});
