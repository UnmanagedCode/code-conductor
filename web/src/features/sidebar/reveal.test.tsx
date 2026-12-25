// Reveal on select on the seeded fleet: a selection opens its owner's bubble in
// the Conductors lens and every collapsed group on its path in the Projects
// lens, once per selection, a re-selection of the selected session included;
// and the sidebar, remounted as the phone drawer is, keeps each lens's scroll
// offset and opens onto the selected row.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { emit } from '@/app/events';
import { chooseOption } from '@/test/radixSelect';
import {
  A, ALPHA, B, FLEET_UI, blockOf, conductor, conductorRowOf, disk, el, fleet, projectRowOf, rowOf, sectionLead, sectionLeadFleet, seed, seedFleet, treeOf, worker, wt,
  type Fleet,
} from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { routeFetch } from '@/test/routeFetch';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';
import type { TopicsDoc } from '@shared/wireRows';

const selectInstance = vi.fn();
vi.mock('@/app/controller', () => ({
  selectInstance: (...a: unknown[]) => selectInstance(...a),
  send: vi.fn(),
  refreshProjects: vi.fn(async () => {}),
  refreshInstances: vi.fn(async () => {}),
}));
const loadSessions = vi.fn((..._a: any[]): Promise<any[]> => Promise.resolve([]));
const closeSession = vi.fn();
const resumeSession = vi.fn();
const removeWorktree = vi.fn();
const persistSession = vi.fn();
vi.mock('@/app/sessionActions', () => ({
  loadSessions: (...a: unknown[]) => loadSessions(...a),
  closeSession: (...a: unknown[]) => closeSession(...a),
  resumeSession: (...a: unknown[]) => resumeSession(...a),
  persistSession: (...a: unknown[]) => persistSession(...a),
  removeWorktree: (...a: unknown[]) => removeWorktree(...a),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppsButton: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore, invalidateSessions, setProjectOpen, setWorktreeOpen, setTreeRowOpen, resetLensScroll } = await import('./state');
const { revealSession } = await import('./reveal');

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);
const WS_KEY = 'code-conductor:workspaces-expanded';
const OTHER_KEY = 'code-conductor:other-projects-collapsed';

/**
 * What `selectInstance` does to the sidebar's inputs (the controller is mocked
 * here): sets the selection, then announces it. A click on the selected row
 * does the same with the same id.
 */
function select(id: string | null) {
  act(() => {
    appStore.set({ activeId: id });
    emit('select', { id, sessionId: appStore.get().instances.find((i) => i.id === id)?.sessionId ?? null, userGesture: true });
  });
}

const caretOf = (sid: string) => el(`[data-conductor="${sid}"] > [data-row] button[aria-label="Show workers"]`);
/** `sid`'s row in a conductor's expanded tree, or null. */
const treeRowOf = (conductor: string, sid: string) =>
  blockOf(conductor).querySelector(`[data-session-row="${sid}"] > [data-row]`) as HTMLElement | null;
/** How many session rows a conductor's bubble holds (none while collapsed). */
const treeRows = (conductor: string) => blockOf(conductor).querySelectorAll('[data-session-row]').length;
/** The workspace's open/close toggle (`[aria-expanded]`: the header row also holds the Edit-workspace pencil button). */
const workspaceToggle = (name: string) => el(`section[data-workspace="${name}"] > div > button[aria-expanded]`);
/** A Projects-lens worktree row's chevron, by place key. */
const worktreeChevron = (key: string) => el(`[data-worktree="${key}"] > [data-worktree-row] > [data-chevron]`);
/** A Projects-lens project row's chevron. */
const projectChevron = (project: string) => el(`[data-project-list] [data-project-row="${project}"] > [data-chevron]`);
/** A Conductors-lens project row's chevron inside `conductor`'s tree. */
const treeProjectChevron = (conductor: string, project: string) =>
  blockOf(conductor).querySelector(`[data-project-row="${project}"] > [data-chevron]`) as HTMLElement;
const body = () => el('[data-sidebar-body]');
/** Scrolls the sidebar body as a user does: the offset, then the event. */
const scrollBody = (top: number) => {
  body().scrollTop = top;
  fireEvent.scroll(body());
};
const tab = (name: 'Conductors' | 'Projects') => screen.getByRole('tab', { name });
async function pick(label: string) {
  chooseOption(screen.getByRole('combobox', { name: 'Filter by conductor' }), label);
  await settle();
}

/** On-disk rows by place key: one in `solo-a`, one in `main`'s main checkout. */
const DISK: Record<string, any[]> = {
  'solo:solo-a': [disk('d-solo', 'solo on disk')],
  main: [disk('d-main', 'main on disk')],
};
/**
 * The fleet with a second worktree `solo-b` holding only B's worker, `hand`
 * moved to a second workspace `Ops`, and disk counts matching `DISK`.
 */
function pathWorld(): Fleet {
  const f = fleet();
  f.projects = f.projects.map((p) => {
    if (p.name === 'solo') return { ...p, worktrees: [wt('solo-a', { sessions: { count: 1, lastActivity: 5 } }), wt('solo-b')] };
    if (p.name === 'main') return { ...p, sessions: { count: 1, archivedCount: 0, handCount: 0, lastActivity: 5 } };
    if (p.name === 'hand') return { ...p, workspace: 'Ops' };
    return p;
  });
  f.workspaces = ['Acme', 'Ops'];
  f.instances.push(worker('wb-solo', B, 'solo', 'solo-b'));
  return f;
}

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  closeSession.mockReset();
  resumeSession.mockReset();
  removeWorktree.mockReset();
  persistSession.mockReset();
  loadSessions.mockReset().mockImplementation((...a: any[]) => Promise.resolve(DISK[a[1] ? `${a[0]}:${a[1]}` : a[0]] ?? []));
  invalidateSessions();
  resetLensScroll();
  sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedConductors: [], otherProjectsCollapsed: false, openInactive: [], filter: '', collapsedTopics: [], openParked: [], ...FLEET_UI });
  setTopicsDoc({ topics: [], members: {} });
  scopeStore.set({ scope: 'all' });
  // An empty selection first: the reveal's module memory starts from "nothing selected".
  seed();
});

describe('Conductors lens', () => {
  beforeEach(() => { uiStore.set({ lens: 'conductors' }); });

  it("selecting a worker expands its owning bubble only and highlights its row in that tree, and another conductor's worker opens that one's", async () => {
    // Invariant: a worker's selection opens exactly its owner's bubble and marks only its row there; the reveal never closes a bubble.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
    expect(caretOf(B).getAttribute('aria-expanded')).toBe('false');
    select('i-wa-solo1');
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('true');
    expect(treeRowOf(A, 'wa-solo1')?.getAttribute('data-active')).toBe('true');
    expect(treeRowOf(A, 'wa-solo2')?.hasAttribute('data-active')).toBe(false);
    expect(caretOf(B).getAttribute('aria-expanded')).toBe('false');
    expect(treeRows(B)).toBe(0);
    expect(sidebarStore.get().openInactive).toEqual([]);
    select('i-wb-main');
    expect(sidebarStore.get().expandedConductors).toEqual([A, B]);
    expect(treeRowOf(B, 'wb-main')?.getAttribute('data-active')).toBe('true');
    expect(treeRowOf(A, 'wa-solo1')?.hasAttribute('data-active')).toBe(false);
  });

  it('a worker spawned by a worker opens the root owner bubble and shows highlighted in its tree', async () => {
    // Invariant: a nested worker (its caller a worker, its owner the root conductor) reveals under the root's bubble only.
    const f = fleet();
    f.instances.push(worker('wa-nested', A, 'solo', 'solo-a', { callerInstanceId: 'i-wa-solo1' }));
    seedFleet(f);
    renderSidebar();
    await settle();
    select('i-wa-nested');
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    expect(treeRowOf(A, 'wa-nested')?.getAttribute('data-active')).toBe('true');
    expect(caretOf(B).getAttribute('aria-expanded')).toBe('false');
    expect(treeRows(B)).toBe(0);
  });

  it('selecting a live conductor opens no bubble, its own included, and changes no group', async () => {
    // Invariant: a conductor is its own bubble's head: its selection marks its row and writes no sidebar state.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    const before = { ...sidebarStore.get() };
    select(`i-${A}`);
    expect(sidebarStore.get()).toEqual(before);
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
    expect(treeRows(A)).toBe(0);
    expect(conductorRowOf(A).getAttribute('data-active')).toBe('true');
    expect(caretOf(B).getAttribute('aria-expanded')).toBe('false');
  });

  it('the reveal fires once per selection: a manual collapse survives re-renders, and selecting another session and back re-opens it', async () => {
    // Invariant: only a selection reveals; a re-render with the same selection leaves the user's collapse alone.
    const f = fleet();
    seedFleet(f);
    renderSidebar();
    await settle();
    select('i-wa-solo1');
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(caretOf(A));
    expect(sidebarStore.get().expandedConductors).toEqual([]);
    act(() => appStore.set({ instances: f.instances.map((i) => ({ ...i })) }));
    act(() => appStore.set({ projects: [...f.projects] }));
    await settle();
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
    select('i-wb-main');
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
    select('i-wa-solo1');
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('true');
  });

  it('selecting the selected session again re-opens what the user collapsed on its path, in both lenses, and only that', async () => {
    // Invariant: every selection reveals, the selected session's re-selection included (a click on the selected row or its strip entry).
    seedFleet(fleet());
    renderSidebar();
    await settle();
    select('i-wa-solo1');
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    expect(treeProjectChevron(A, 'solo').getAttribute('aria-expanded'), 'a tree project row starts open').toBe('true');
    act(() => setTreeRowOpen(`${A}|solo`, false));
    act(() => setTreeRowOpen(`${A}|solo:solo-a`, false));
    act(() => setTreeRowOpen(`${A}|mixed`, false));
    expect(treeProjectChevron(A, 'solo').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(caretOf(A));
    act(() => setProjectOpen('solo', false));
    act(() => setProjectOpen('mixed', false));
    act(() => setWorktreeOpen('solo:solo-a', false));
    act(() => setWorktreeOpen('mixed:mix', false));
    expect(sidebarStore.get().expandedConductors).toEqual([]);
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    select('i-wa-solo1');
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('true');
    expect(sidebarStore.get().collapsedTreeRows).toEqual([`${A}|mixed`]);
    expect(treeProjectChevron(A, 'solo').getAttribute('aria-expanded')).toBe('true');
    expect(treeRowOf(A, 'wa-solo1')).not.toBeNull();
    expect(sidebarStore.get().collapsedProjects).toEqual(['mixed']);
    expect(sidebarStore.get().expandedWorktrees).toEqual(['solo:solo-a']);
  });

  it('a hand-spawned session opens no bubble, and a null selection changes nothing', async () => {
    // Invariant: only an owned session opens a bubble, and clearing the selection reveals nothing, a collapsed bubble included.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    select('i-h-hand');
    expect(sidebarStore.get().expandedConductors).toEqual([]);
    expect(sidebarStore.get().openInactive).toEqual([]);
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
    expect(caretOf(B).getAttribute('aria-expanded')).toBe('false');
    select('i-wa-solo1');
    fireEvent.click(caretOf(A));
    const before = { ...sidebarStore.get() };
    select(null);
    expect(sidebarStore.get()).toEqual(before);
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('false');
  });

  it("selecting a section lead's worker expands the lead and the section lead", async () => {
    // Invariant: a worker whose live direct owner is a section lead reveals both its lead's block and the section lead's nested block, and its row renders highlighted inside the section lead's tree.
    seedFleet(sectionLeadFleet());
    renderSidebar();
    await settle();
    select('i-SW');
    expect(sidebarStore.get().expandedConductors).toEqual(expect.arrayContaining(['L', 'SL']));
    expect(sidebarStore.get().expandedConductors).not.toContain('H');
    const row = treeOf('SL')!.querySelector('[data-session-row="SW"] > [data-row]') as HTMLElement;
    expect(row.getAttribute('data-active')).toBe('true');
  });

  it('selecting a worker three leads deep expands every lead on its chain and renders its row', async () => {
    // Invariant: reveal re-opens every fold on the path: the root conductor and each nested section lead between it and the worker, so the worker's row renders, selected.
    const f = sectionLeadFleet();
    seedFleet({
      ...f,
      instances: [
        ...f.instances,
        sectionLead('L1', 'L'),
        sectionLead('L2', 'L', { callerInstanceId: 'i-L1' }),
        sectionLead('L3', 'L', { callerInstanceId: 'i-L2' }),
        worker('W3', 'L', 'alpha', null, { callerInstanceId: 'i-L3' }),
      ],
      conductSessions: [...f.conductSessions, ...['L1', 'L2', 'L3'].map((sid, n) => ({ sessionId: sid, firstPrompt: `lead ${sid}`, lastActivity: 200 - n, conducted: true }))],
    });
    renderSidebar();
    await settle();
    expect(document.querySelector('[data-session-row="W3"]'), 'fixture check: hidden before the reveal').toBeNull();
    select('i-W3');
    await settle();
    expect(sidebarStore.get().expandedConductors).toEqual(expect.arrayContaining(['L', 'L1', 'L2', 'L3']));
    const row = treeOf('L3')!.querySelector('[data-session-row="W3"] > [data-row]') as HTMLElement;
    expect(row.getAttribute('data-active')).toBe('true');
  });

  it('a selection whose instance is not listed yet is revealed once it appears, and only once', async () => {
    // Invariant: a selection set before its instance lists (a resume in flight) stays pending until the instance appears, then reveals once.
    const f = fleet();
    seedFleet(f);
    renderSidebar();
    await settle();
    act(() => appStore.set({ activeId: 'i-wa-late' }));
    expect(sidebarStore.get().expandedConductors).toEqual([]);
    act(() => appStore.set({ instances: [...f.instances, worker('wa-late', A, 'mixed', 'mix')] }));
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    fireEvent.click(caretOf(A));
    act(() => appStore.set({ instances: [...appStore.get().instances] }));
    expect(sidebarStore.get().expandedConductors).toEqual([]);
  });
});

describe('topic scope and sections', () => {
  beforeEach(() => { uiStore.set({ lens: 'conductors' }); });
  const T1 = { id: 't_alpha', name: 'Alpha topic', color: 'orange' };
  const T2 = { id: 't_beta', name: 'Beta topic', color: 'teal' };
  /** A filed under T1 (parked when asked), B under T2. */
  const filed = (aParked = false): TopicsDoc => ({ topics: [T1, T2], members: { [A]: { topic: T1.id, parked: aParked }, [B]: { topic: T2.id, parked: false } } });

  it('selecting a conductor filed under another topic switches the scope to it and highlights its row', async () => {
    // Invariant: a scope never hides the selection — it switches to the conductor's topic.
    setTopicsDoc(filed());
    seedFleet(fleet());
    renderSidebar();
    await settle();
    act(() => setScope(T2.id));
    expect(document.querySelector(`[data-conductor="${A}"]`)).toBeNull();
    select(`i-${A}`);
    expect(scopeStore.get().scope).toBe(T1.id);
    expect(conductorRowOf(A).getAttribute('data-active')).toBe('true');
  });

  it("a worker reveals under its root conductor's topic and opens that bubble", async () => {
    // Invariant: a worker's scope is its owning conductor's, and the usual bubble reveal follows the switch.
    setTopicsDoc(filed());
    const f = fleet();
    f.instances.push(worker('wa-nested', A, 'solo', 'solo-a', { callerInstanceId: 'i-wa-solo1' }));
    seedFleet(f);
    renderSidebar();
    await settle();
    act(() => setScope('other'));
    select('i-wa-nested');
    expect(scopeStore.get().scope).toBe(T1.id);
    expect(sidebarStore.get().expandedConductors).toEqual([A]);
    expect(treeRowOf(A, 'wa-nested')?.getAttribute('data-active')).toBe('true');
  });

  it('a hand-spawned session under a topic scope switches to Other', async () => {
    // Invariant: a session no conductor owns belongs to Other, so a topic scope gives way to Other.
    setTopicsDoc(filed());
    seedFleet(fleet());
    renderSidebar();
    await settle();
    act(() => setScope(T1.id));
    select('i-h-hand');
    expect(scopeStore.get().scope).toBe('other');
  });

  it("a parked conductor opens its section's Parked group, live or known only from disk, and leaves Inactive closed", async () => {
    // Invariant: a parked conductor lives in its section's Parked group, so that group opens — not Inactive.
    setTopicsDoc({ ...filed(true), members: { ...filed(true).members, D: { topic: T2.id, parked: true } } });
    const f = fleet();
    seedFleet(f);
    act(() => appStore.set({ conductSessions: [{ sessionId: 'D', lastActivity: 1 } as any] }));
    renderSidebar();
    await settle();
    select(`i-${A}`);
    expect(sidebarStore.get().openParked).toEqual([T1.id]);
    expect(conductorRowOf(A).getAttribute('data-active')).toBe('true');
    act(() => revealSession('D'));
    expect(sidebarStore.get().openParked).toEqual([T1.id, T2.id]);
    expect(sidebarStore.get().openInactive).toEqual([]);
  });

  it("an inactive conductor opens its own section's Inactive group and its collapsed section, selected or known only from disk", async () => {
    // Invariant: the reveal opens the Inactive group of the conductor's own topic section (no other), and that section when collapsed.
    setTopicsDoc({ ...filed(), members: { ...filed().members, X: { topic: T2.id, parked: false }, D: { topic: T1.id, parked: false } } });
    sidebarStore.set({ collapsedTopics: [T2.id] });
    const f = fleet();
    f.instances.push(conductor('X', { status: 'exited' }));
    seedFleet(f);
    act(() => appStore.set({ conductSessions: [{ sessionId: 'D', lastActivity: 1 } as any] }));
    renderSidebar();
    await settle();
    select('i-X');
    expect(sidebarStore.get().openInactive).toEqual([T2.id]);
    expect(sidebarStore.get().collapsedTopics).toEqual([]);
    expect(conductorRowOf('X').getAttribute('data-active')).toBe('true');
    act(() => revealSession('D'));
    expect(sidebarStore.get().openInactive).toEqual([T2.id, T1.id]);
    expect(sidebarStore.get().openParked).toEqual([]);
    expect(document.querySelector(`[data-conductors-inactive="${T1.id}"] [data-conductor="D"]`)).not.toBeNull();
  });

  it("a collapsed topic section holding the selection opens", async () => {
    // Invariant: the reveal opens the topic section on the selection's path, and only that one.
    setTopicsDoc(filed());
    sidebarStore.set({ collapsedTopics: [T1.id, T2.id] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    select('i-wa-solo1');
    expect(sidebarStore.get().collapsedTopics).toEqual([T2.id]);
    expect(treeRowOf(A, 'wa-solo1')?.getAttribute('data-active')).toBe('true');
  });

  it('moving the selected conductor to another topic leaves the scope', async () => {
    // Guard: only a selection (or the host's active session) switches the scope; a topics document change does not.
    setTopicsDoc(filed());
    seedFleet(fleet());
    renderSidebar();
    await settle();
    act(() => setScope(T1.id));
    select(`i-${A}`);
    act(() => setTopicsDoc({ ...filed(), members: { ...filed().members, [A]: { topic: T2.id, parked: false } } }));
    await settle();
    expect(scopeStore.get().scope).toBe(T1.id);
  });

  it('a conductor already shown changes neither the scope nor any group', async () => {
    // Invariant: the reveal switches nothing that already shows the selection — All, or the conductor's own topic.
    setTopicsDoc(filed());
    seedFleet(fleet());
    renderSidebar();
    await settle();
    const before = { ...sidebarStore.get() };
    select(`i-${A}`);
    expect(scopeStore.get().scope).toBe('all');
    act(() => setScope(T1.id));
    select(`i-${A}`);
    expect(scopeStore.get().scope).toBe(T1.id);
    expect(sidebarStore.get()).toEqual(before);
  });
});

describe('Projects lens', () => {
  beforeEach(() => { uiStore.set({ lens: 'projects' }); });

  it('every closed row on the path opens (workspace, project row, worktree row) and its list loads, and only that path', async () => {
    // Invariant: a selection opens exactly its workspace, its project row and its worktree row, and the place's disk list loads; siblings at each level stay closed.
    sidebarStore.set({ expandedWorkspaces: [], expandedWorktrees: [], collapsedProjects: ['solo', 'mixed'] });
    seedFleet(pathWorld());
    renderSidebar();
    await settle();
    expect(workspaceToggle('Acme').getAttribute('aria-expanded')).toBe('false');
    expect(workspaceToggle('Ops').getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-project="solo"]')).toBeNull();
    expect(loadSessions.mock.calls.filter(([p]) => p === 'solo')).toEqual([]);
    loadSessions.mockClear();
    select('i-wa-solo1');
    await settle();
    expect(sidebarStore.get().expandedWorkspaces).toEqual(['Acme']);
    expect(JSON.parse(localStorage.getItem(WS_KEY) ?? 'null')).toEqual(['Acme']);
    expect(workspaceToggle('Acme').getAttribute('aria-expanded')).toBe('true');
    expect(workspaceToggle('Ops').getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().collapsedProjects).toEqual(['mixed']);
    expect(projectChevron('solo').getAttribute('aria-expanded')).toBe('true');
    expect(projectChevron('mixed').getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().expandedWorktrees).toEqual(['solo:solo-a']);
    expect(worktreeChevron('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(worktreeChevron('solo:solo-b').getAttribute('aria-expanded')).toBe('false');
    expect(rowOf('wa-solo1').getAttribute('data-active')).toBe('true');
    expect(rowOf('d-solo')).not.toBeNull();
    expect(loadSessions.mock.calls).toEqual([['solo', 'solo-a']]);
  });

  it('a closed project row re-opens in place and its main-checkout list loads, and another closed project stays closed', async () => {
    // Invariant: the reveal re-opens the project row in place (same row and chevron nodes), loads only its list, and leaves another closed project closed.
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'], collapsedProjects: ['main', 'hand'] });
    seedFleet(pathWorld());
    renderSidebar();
    await settle();
    const row = projectRowOf('main');
    const chevron = projectChevron('main');
    expect(chevron.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-place="main"]')).toBeNull();
    expect(loadSessions.mock.calls.filter(([p]) => p === 'main')).toEqual([]);
    loadSessions.mockClear();
    select('i-wa-main1');
    await settle();
    expect(projectRowOf('main') === row).toBe(true);
    expect(projectChevron('main') === chevron).toBe(true);
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
    expect(loadSessions.mock.calls).toEqual([['main', null]]);
    expect(rowOf('wa-main1').getAttribute('data-active')).toBe('true');
    expect(rowOf('d-main')).not.toBeNull();
    expect(projectChevron('hand').getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().collapsedProjects).toEqual(['hand']);
    expect(sidebarStore.get().openedProjects, 'the reveal lifts the close and records no open').toEqual([]);
  });

  it('a revealed project keeps following its sessions: it collapses once its last session goes', async () => {
    // Invariant: a reveal only lifts an explicit close and pins nothing open, so the derived default still applies to the revealed project afterwards.
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'] });
    seedFleet(pathWorld());
    renderSidebar();
    await settle();
    expect(projectChevron('main').getAttribute('aria-expanded'), 'default open: it has sessions').toBe('true');
    select('i-wa-main1');
    await settle();
    expect(sidebarStore.get().openedProjects).toEqual([]);
    const emptied = pathWorld();
    emptied.projects = emptied.projects.map((p: any) => (p.name === 'main' ? { ...p, sessions: { count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 } } : p));
    emptied.instances = emptied.instances.filter((i: any) => i.project !== 'main');
    act(() => seedFleet(emptied));
    await settle();
    expect(projectChevron('main').getAttribute('aria-expanded')).toBe('false');
  });

  it('the reveal persists the workspace itself, even when it is already open', async () => {
    // Invariant: the reveal saves the workspace it reveals whatever its state; nothing else had saved it.
    seedFleet(pathWorld());
    renderSidebar();
    await settle();
    expect(workspaceToggle('Acme').getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(WS_KEY)).toBeNull();
    select('i-wa-solo1');
    expect(workspaceToggle('Acme').getAttribute('aria-expanded')).toBe('true');
    expect(JSON.parse(localStorage.getItem(WS_KEY) ?? 'null')).toEqual(['Acme']);
    expect(workspaceToggle('Ops').getAttribute('aria-expanded')).toBe('false');
  });

  it('selecting a session in an unassigned project opens a collapsed Other band and saves it; one in a workspace leaves it collapsed', async () => {
    // Invariant: a reveal opens the Other projects band only for a selection inside it (and saves that), and a workspace selection leaves a collapsed band and its saved key alone.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    const toggle = () => el('section[data-workspace=""] > [data-workspace-band] > button[aria-expanded]');
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem(OTHER_KEY)).toBe('1');
    expect(document.querySelector('[data-project-row="hand"]')).toBeNull();
    select('i-wa-solo1');
    await settle();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem(OTHER_KEY)).toBe('1');
    expect(document.querySelector('[data-project-row="hand"]')).toBeNull();
    select('i-h-hand');
    await settle();
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(OTHER_KEY)).toBeNull();
    expect(document.querySelector('[data-project-row="hand"]')).not.toBeNull();
  });

  it('revealing an exited session on disk in an unassigned project opens a collapsed Other band, saves it and shows the row', async () => {
    // Invariant: the disk reveal (/locate) of a session in an unassigned project opens the collapsed Other projects band, removes its saved collapse, and the row is reachable.
    const calls = routeFetch({ 'GET /api/sessions/DISKHAND/locate': () => ({ json: { project: 'hand', worktreeName: null, archived: false } }) });
    try {
      loadSessions.mockImplementation((...a: any[]) => Promise.resolve(a[0] === 'hand' ? [disk('DISKHAND', 'exited hand session')] : []));
      seedFleet(fleet());
      renderSidebar();
      await settle();
      const toggle = () => el('section[data-workspace=""] > [data-workspace-band] > button[aria-expanded]');
      fireEvent.click(toggle());
      expect(localStorage.getItem(OTHER_KEY)).toBe('1');
      expect(document.querySelector('[data-project-row="hand"]')).toBeNull();
      act(() => revealSession('DISKHAND'));
      await settle();
      expect(calls.some((c) => c.url.endsWith('/api/sessions/DISKHAND/locate'))).toBe(true);
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      expect(localStorage.getItem(OTHER_KEY)).toBeNull();
      expect(rowOf('DISKHAND')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('revealing an exited session on disk in a workspace project leaves a collapsed Other band collapsed', async () => {
    // Invariant: the disk reveal (/locate) of a session in a workspace project opens its workspace and leaves a collapsed Other projects band, and its saved key, alone.
    const calls = routeFetch({ 'GET /api/sessions/DISKSOLO/locate': () => ({ json: { project: 'solo', worktreeName: null, archived: false } }) });
    try {
      loadSessions.mockImplementation((...a: any[]) => Promise.resolve(a[0] === 'solo' && !a[1] ? [disk('DISKSOLO', 'exited solo session')] : []));
      seedFleet(fleet());
      renderSidebar();
      await settle();
      const toggle = () => el('section[data-workspace=""] > [data-workspace-band] > button[aria-expanded]');
      fireEvent.click(toggle());
      expect(localStorage.getItem(OTHER_KEY)).toBe('1');
      act(() => revealSession('DISKSOLO'));
      await settle();
      expect(calls.some((c) => c.url.endsWith('/api/sessions/DISKSOLO/locate'))).toBe(true);
      expect(JSON.parse(localStorage.getItem(WS_KEY) ?? 'null'), 'the disk reveal ran: it saved the workspace').toEqual(['Acme']);
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      expect(localStorage.getItem(OTHER_KEY)).toBe('1');
      expect(document.querySelector('[data-project-row="hand"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a worktree row revealed under an owner filter stays open once the filter clears, and only that one', async () => {
    // Invariant: the reveal records the worktree row the filter only force-opened, so it outlives the filter; a row only forced returns to closed.
    sidebarStore.set({ expandedWorktrees: [] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(worktreeChevron('solo:solo-a').getAttribute('aria-expanded')).toBe('false');
    await pick(ALPHA);
    expect(worktreeChevron('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(worktreeChevron('mixed:mix').getAttribute('aria-expanded')).toBe('true');
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    select('i-wa-solo1');
    expect(sidebarStore.get().expandedWorktrees).toEqual(['solo:solo-a']);
    await pick('All sessions');
    expect(worktreeChevron('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(worktreeChevron('mixed:mix').getAttribute('aria-expanded')).toBe('false');
  });
});

describe('Projects-lens filter', () => {
  beforeEach(() => { uiStore.set({ lens: 'projects' }); });

  it('selecting a conductor leaves the filter, every Projects group and the stored expansion unchanged', async () => {
    // Invariant: a conductor has no Projects row, so its selection switches no filter and opens no group, even one the filter hides.
    sidebarStore.set({ collapsedProjects: ['main'] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    await pick(ALPHA);
    const before = { ...sidebarStore.get() };
    const toggles = () => [...document.querySelectorAll('[data-project-list] button[aria-expanded]:not([aria-haspopup])')].map((b) => b.getAttribute('aria-expanded'));
    const shown = toggles();
    select(`i-${B}`);
    await settle();
    expect(sidebarStore.get()).toEqual(before);
    expect(toggles()).toEqual(shown);
    expect(el('[data-filter]').getAttribute('data-filter')).toBe(A);
    expect(localStorage.getItem(WS_KEY)).toBeNull();
  });
});

describe('the phone drawer', () => {
  let scroll: MockInstance<(arg?: boolean | ScrollIntoViewOptions) => void>;
  beforeEach(() => {
    uiStore.set({ lens: 'projects' });
    scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  });
  afterEach(() => { scroll.mockRestore(); });

  it('a reveal survives the sidebar unmounting and mounting again, as the phone drawer does on a selection', async () => {
    // Invariant: what a reveal opens is module state, so the drawer's remount shows it in both lenses.
    sidebarStore.set({ expandedWorkspaces: [], expandedWorktrees: [] });
    seedFleet(fleet());
    const first = renderSidebar();
    await settle();
    select('i-wa-solo1');
    first.unmount();
    renderSidebar();
    await settle();
    expect(workspaceToggle('Acme').getAttribute('aria-expanded')).toBe('true');
    expect(worktreeChevron('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(rowOf('wa-solo1').getAttribute('data-active')).toBe('true');
    act(() => uiStore.set({ lens: 'conductors' }));
    expect(caretOf(A).getAttribute('aria-expanded')).toBe('true');
  });

  it('the reveal scrolls the selected row into view on the next frame, once the groups it opened have rendered', async () => {
    // Invariant: the scroll waits a frame, so it lands on the row the reveal itself had to open, and on that row only.
    sidebarStore.set({ collapsedProjects: ['main'] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    await settle();
    scroll.mockClear();
    select('i-wa-main1');
    expect(scroll).not.toHaveBeenCalled();
    await settle();
    expect(scroll.mock.contexts.length).toBe(1);
    expect(scroll.mock.contexts[0] === rowOf('wa-main1')).toBe(true);
    expect(scroll.mock.calls[0]).toEqual([{ block: 'nearest' }]);
  });

  it('a sidebar mounting with a selection scrolls its row into view, as the phone drawer does on re-opening, and one mounting with none scrolls nothing', async () => {
    // Invariant: a mount scrolls exactly the selected rows into view, so a re-opened drawer opens onto the selection.
    seedFleet(fleet());
    const first = renderSidebar();
    await settle();
    select('i-wa-main1');
    await settle();
    first.unmount();
    scroll.mockClear();
    const second = renderSidebar();
    expect(scroll.mock.contexts.length).toBe(1);
    expect(scroll.mock.contexts[0] === rowOf('wa-main1')).toBe(true);
    expect(scroll.mock.calls[0]).toEqual([{ block: 'nearest' }]);
    second.unmount();
    select(null);
    await settle();
    scroll.mockClear();
    renderSidebar();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('each lens keeps its own scroll offset across a lens switch and across the sidebar unmounting and mounting again', async () => {
    // Invariant: the body's offset is per-lens module state: a switch restores the lens shown, and a remount restores the lens it opens on.
    seedFleet(fleet());
    const first = renderSidebar();
    await settle();
    scrollBody(120);
    fireEvent.mouseDown(tab('Conductors'));
    expect(uiStore.get().lens).toBe('conductors');
    expect(body().scrollTop).toBe(0);
    scrollBody(40);
    fireEvent.mouseDown(tab('Projects'));
    expect(body().scrollTop).toBe(120);
    first.unmount();
    renderSidebar();
    expect(body().scrollTop).toBe(120);
    fireEvent.mouseDown(tab('Conductors'));
    expect(body().scrollTop).toBe(40);
  });

  it('resetting the lens offsets returns a remounted sidebar to the top of each lens', async () => {
    // Invariant: resetLensScroll (the tests' reset) forgets every lens's recorded offset.
    seedFleet(fleet());
    const first = renderSidebar();
    await settle();
    scrollBody(120);
    first.unmount();
    resetLensScroll();
    renderSidebar();
    expect(body().scrollTop).toBe(0);
  });
});
