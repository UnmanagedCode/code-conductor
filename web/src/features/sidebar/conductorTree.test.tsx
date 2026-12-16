import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { CLOSE_TITLES } from '@shared/closeAction';
import { barOf, blockOf, conductor, conductorDotOf, conductorOpenOf, conductorRowOf, el, hand, inactiveGroup, proj, sectionLead, sectionLeadFleet, seed, treeOf, worker, wt, type Fleet } from '@/test/sidebarFleet';
import { conductorColor } from '@shared/conductorColor';
import { pickProjectMenuItem, pickWorktreeMenuItem } from '@/test/rowMenu';
import { settle } from '@/test/settle';

const selectInstance = vi.fn();
vi.mock('@/app/controller', () => ({
  selectInstance: (...a: unknown[]) => selectInstance(...a),
  send: vi.fn(),
  refreshProjects: vi.fn(),
  refreshInstances: vi.fn(),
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
const { sidebarStore, invalidateSessions } = await import('./state');
const { viewStore } = await import('@/features/views/api');
const { closeDialog, dialogStore } = await import('@/features/dialogs/api');
/** The sidebar state a fresh page starts from, read before any test writes it. */
const FRESH = sidebarStore.get();

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);

/** A conductor's chips as `project:kind`, in order, and whether any other text (the empty-list placeholder) sits beside them. */
function chipsOf(sid: string) {
  const box = blockOf(sid).querySelector('[data-chips]') as HTMLElement;
  const chips = [...box.querySelectorAll('[data-chip]')];
  return {
    chips: chips.map((c) => `${c.textContent}:${c.getAttribute('data-chip')}`),
    placeholder: box.textContent !== chips.map((c) => c.textContent).join(''),
  };
}
/** The caret in a block's own row: an expanded block also holds its nested section leads' carets. */
const caretOf = (sid: string) => within(conductorRowOf(sid)).getByRole('button', { name: 'Show workers' });
const expand = (sid: string) => { fireEvent.click(caretOf(sid)); return treeOf(sid)!; };
/** The tree's rows in document order: `project:<name>`, `worktree:<name>` or `worker:<sid>`. */
const treeRows = (sid: string) => [...treeOf(sid)!.querySelectorAll('[data-project-row], [data-worktree-row], [data-session-row]')].map((n) => {
  const e = n as HTMLElement;
  if (e.dataset.projectRow !== undefined) return `project:${e.dataset.projectRow}`;
  if (e.dataset.worktreeRow !== undefined) return `worktree:${e.dataset.worktreeRow}`;
  return `worker:${e.dataset.sessionRow}`;
});
const projectItem = (tree: HTMLElement, name: string) => (tree.querySelector(`[data-project-row="${name}"]`) as HTMLElement | null)?.parentElement ?? null;
const worktreeItem = (tree: HTMLElement, name: string) => (tree.querySelector(`[data-worktree-row="${name}"]`) as HTMLElement | null)?.parentElement ?? null;
const workerRows = (root: HTMLElement) => [...root.querySelectorAll('[data-session-row]')].map((e) => e.getAttribute('data-session-row'));
const labels = (root: HTMLElement) => new Set([...root.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')));
/** The row's review, its loose spawn/remove and an inline close: none may appear as a button in a conductor tree. */
const NEVER_IN_TREE = ['Review changes', 'New session in this worktree', 'Remove worktree', CLOSE_TITLES.stop, CLOSE_TITLES.archive];

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  closeSession.mockReset();
  resumeSession.mockReset();
  removeWorktree.mockReset();
  persistSession.mockReset();
  loadSessions.mockReset().mockResolvedValue([]);
  invalidateSessions();
  sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedWorktrees: [], expandedWorkspaces: [], expandedConductors: [], openInactive: [], filter: '' });
  uiStore.set({ lens: 'conductors' });
  viewStore.set({ review: null, commits: null });
  location.hash = '';
  seed();
});
afterEach(() => {
  for (const k of Object.keys(dialogStore.get()) as (keyof ReturnType<typeof dialogStore.get>)[]) closeDialog(k);
});

describe('conductor chips', () => {
  it('one live chip per project with a live owned worker, sorted by name, and a conductor with no chip says so', async () => {
    // Invariant: live chips are the distinct projects of the conductor's live owned workers, by name; an empty chip list shows a placeholder instead.
    seed({
      projects: [proj('zeta'), proj('alpha', { worktrees: [wt('wt1')] })],
      instances: [
        conductor('A'), conductor('B'),
        worker('w1', 'A', 'zeta'), worker('w2', 'A', 'alpha', 'wt1'), worker('w3', 'A', 'zeta'),
        worker('dead', 'A', 'other', null, { status: 'exited', rootSessionId: null }),
      ],
    });
    renderSidebar();
    await settle();
    expect(chipsOf('A')).toEqual({ chips: ['alpha:live', 'zeta:live'], placeholder: false });
    expect(chipsOf('B')).toEqual({ chips: [], placeholder: true });
  });

  it('idle chips follow the live chips, newest spawn first and by name on a tie, and a project with a live worker is never also idle', async () => {
    // Invariant: idle chips are the other spawned projects, newest spawn first with ties by name, after every live chip; a spawned project with a live worker is live only.
    seed({
      projects: ['alpha', 'zeta', 'older', 'newer', 'tie-b', 'tie-a'].map((n) => proj(n)),
      instances: [conductor('A'), worker('w1', 'A', 'zeta'), worker('w2', 'A', 'alpha')],
      conductorSpawns: { A: [
        { project: 'older', lastSpawnAt: '2026-01-01T00:00:00Z' },
        { project: 'tie-b', lastSpawnAt: '2026-01-02T00:00:00Z' },
        { project: 'zeta', lastSpawnAt: '2026-01-05T00:00:00Z' },
        { project: 'newer', lastSpawnAt: '2026-01-03T00:00:00Z' },
        { project: 'tie-a', lastSpawnAt: '2026-01-02T00:00:00Z' },
      ] },
    });
    renderSidebar();
    await settle();
    expect(chipsOf('A').chips).toEqual(['alpha:live', 'zeta:live', 'newer:idle', 'tie-a:idle', 'tie-b:idle', 'older:idle']);
  });

  it('an idle chip for an unregistered project is not shown, and a conductor whose spawned projects are all unregistered says it has no chip', async () => {
    // Invariant: only registered projects become idle chips; with none left, the placeholder shows.
    seed({
      projects: [proj('kept'), proj('other')],
      instances: [conductor('A'), conductor('B')],
      conductorSpawns: {
        A: [{ project: 'removed', lastSpawnAt: '2026-01-02T00:00:00Z' }, { project: 'kept', lastSpawnAt: '2026-01-01T00:00:00Z' }],
        B: [{ project: 'gone-1', lastSpawnAt: '2026-01-02T00:00:00Z' }, { project: 'gone-2', lastSpawnAt: '2026-01-01T00:00:00Z' }],
      },
    });
    renderSidebar();
    await settle();
    expect(chipsOf('A')).toEqual({ chips: ['kept:idle'], placeholder: false });
    expect(chipsOf('B')).toEqual({ chips: [], placeholder: true });
  });

  it('a live conductor with only spawned projects shows idle chips and no placeholder, and an inactive conductor shows its spawned projects as idle chips', async () => {
    // Invariant: spawn history alone fills the chips, for a live conductor and for one under Inactive.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      projects: [proj('p'), proj('q')],
      instances: [conductor('A')],
      conductSessions: [{ sessionId: 'D', title: 'Done', lastActivity: 1 }],
      conductorSpawns: {
        A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z' }],
        D: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z' }, { project: 'q', lastSpawnAt: '2026-01-02T00:00:00Z' }],
      },
    });
    renderSidebar();
    await settle();
    expect(chipsOf('A')).toEqual({ chips: ['p:idle'], placeholder: false });
    expect(inactiveGroup()!.contains(blockOf('D'))).toBe(true);
    expect(chipsOf('D')).toEqual({ chips: ['q:idle', 'p:idle'], placeholder: false });
  });

  it('a chip whose project gains a live worker moves to its place among the live chips, and goes back to idle when the worker goes', async () => {
    // Invariant: a project is one chip, live while it has a live owned worker and idle otherwise, placed by the live or idle ordering.
    const base = { projects: [proj('m'), proj('b'), proj('z')], conductorSpawns: { A: [{ project: 'b', lastSpawnAt: '2026-01-03T00:00:00Z' }, { project: 'z', lastSpawnAt: '2026-01-02T00:00:00Z' }] } };
    seed({ ...base, instances: [conductor('A'), worker('wm', 'A', 'm')] });
    renderSidebar();
    await settle();
    expect(chipsOf('A').chips).toEqual(['m:live', 'b:idle', 'z:idle']);
    act(() => appStore.set({ instances: [conductor('A'), worker('wm', 'A', 'm'), worker('wz', 'A', 'z')] }));
    expect(chipsOf('A').chips).toEqual(['m:live', 'z:live', 'b:idle']);
    act(() => appStore.set({ instances: [conductor('A'), worker('wm', 'A', 'm')] }));
    expect(chipsOf('A').chips).toEqual(['m:live', 'b:idle', 'z:idle']);
  });

  it('the chips follow a spawn-history refresh on its own', async () => {
    // Invariant: a change to the spawn history alone re-renders the chips.
    seed({ projects: [proj('p')], instances: [conductor('A')] });
    renderSidebar();
    await settle();
    expect(chipsOf('A')).toEqual({ chips: [], placeholder: true });
    act(() => appStore.set({ conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z' }] } }));
    expect(chipsOf('A')).toEqual({ chips: ['p:idle'], placeholder: false });
  });

  it('chips are display-only: neither kind is a button or focusable, and a click on either opens, expands and closes nothing', async () => {
    // Invariant: a chip carries no action; clicking it reaches no handler.
    seed({
      projects: [proj('p'), proj('q')],
      instances: [conductor('A'), worker('w', 'A', 'p')],
      conductorSpawns: { A: [{ project: 'q', lastSpawnAt: '2026-01-01T00:00:00Z' }] },
    });
    renderSidebar();
    await settle();
    const chips = [...blockOf('A').querySelectorAll('[data-chip]')] as HTMLElement[];
    expect(chips.map((c) => c.getAttribute('data-chip'))).toEqual(['live', 'idle']);
    for (const c of chips) {
      expect(c.tagName).not.toBe('BUTTON');
      expect(c.hasAttribute('role')).toBe(false);
      expect(c.hasAttribute('tabindex')).toBe(false);
      fireEvent.click(c);
    }
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(persistSession).not.toHaveBeenCalled();
    expect(caretOf('A').getAttribute('aria-expanded')).toBe('false');
    expect(treeOf('A')).toBeNull();
  });
});

/** A worktree project holding A's workers (two in wt-a, one in wt-b, one in the main checkout), B's worker and a hand session. */
const treeFixture = () => ({
  projects: [proj('proj', { isGitRepo: true, worktrees: [wt('wt-b'), wt('wt-a')] })],
  instances: [
    conductor('A'), conductor('B'),
    worker('wb', 'A', 'proj', 'wt-b'),
    worker('wa1', 'A', 'proj', 'wt-a', { createdAt: 10 }),
    worker('wa2', 'A', 'proj', 'wt-a', { createdAt: 20 }),
    worker('wd', 'A', 'proj'),
    worker('other', 'B', 'proj', 'wt-a'),
    hand('h', 'proj', 'wt-a'),
  ],
});

describe('expanded conductor tree', () => {
  it('a conductor is collapsed by default, and the caret expands it into its project row, main-checkout workers, then each worktree by name with its workers newest first', async () => {
    // Invariant: the tree order is project row → main-checkout workers → worktree rows by name, each followed by its workers newest first.
    expect(FRESH.expandedConductors).toEqual([]);
    seed(treeFixture());
    renderSidebar();
    await settle();
    expect(treeOf('A')).toBeNull();
    expect(caretOf('A').getAttribute('aria-expanded')).toBe('false');
    expand('A');
    expect(caretOf('A').getAttribute('aria-expanded')).toBe('true');
    expect(treeRows('A')).toEqual([
      'project:proj', 'worker:wd', 'worktree:wt-a', 'worker:wa2', 'worker:wa1', 'worktree:wt-b', 'worker:wb',
    ]);
  });

  it('tree project and worktree rows fold their workers, open by default, keyed per conductor: the same project under two conductors folds independently', async () => {
    // Invariant: a Conductors-lens project or worktree row's fold is its own, under its holder: closing A's proj or wt-a
    // hides only that row's workers, and B's proj and wt-a stay open.
    seed(treeFixture());
    renderSidebar();
    await settle();
    expand('A');
    expand('B');
    const chev = (sid: string, sel: string) => treeOf(sid)!.querySelector(`${sel} > [data-chevron]`) as HTMLElement;
    const aProj = () => chev('A', '[data-project-row="proj"]');
    const aWt = () => chev('A', '[data-worktree-row="wt-a"]');
    expect(aProj().getAttribute('aria-expanded')).toBe('true');
    expect(aWt().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(aWt());
    expect(treeRows('A')).toEqual(['project:proj', 'worker:wd', 'worktree:wt-a', 'worktree:wt-b', 'worker:wb']);
    expect(sidebarStore.get().collapsedTreeRows).toEqual(['A|proj:wt-a']);
    expect(treeRows('B'), 'B keeps its own wt-a open').toEqual(['project:proj', 'worktree:wt-a', 'worker:other']);
    fireEvent.click(aProj());
    expect(treeRows('A')).toEqual(['project:proj']);
    expect(treeRows('B')).toEqual(['project:proj', 'worktree:wt-a', 'worker:other']);
    fireEvent.click(chev('B', '[data-project-row="proj"]'));
    expect(treeRows('B')).toEqual(['project:proj']);
    expect(sidebarStore.get().collapsedTreeRows).toEqual(['A|proj:wt-a', 'A|proj', 'B|proj']);
  });

  it('a tree worktree row with no live worker has no chevron and is dimmed', async () => {
    // Invariant: only a worktree holding workers folds; a recorded idle one is a plain row.
    seed({
      projects: [proj('proj', { worktrees: [wt('idle-wt'), wt('busy')] })],
      instances: [conductor('A'), worker('w', 'A', 'proj', 'busy')],
      conductorSpawns: { A: [{ project: 'proj', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['idle-wt'] }] },
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    expect(tree.querySelector('[data-worktree-row="busy"] > [data-chevron]'), 'positive control').not.toBeNull();
    expect(tree.querySelector('[data-worktree-row="idle-wt"]')).not.toBeNull();
    expect(tree.querySelector('[data-worktree-row="idle-wt"] > [data-chevron]')).toBeNull();
    expect(worktreeItem(tree, 'idle-wt')!.hasAttribute('data-idle')).toBe(true);
  });

  it('the expanded tree carries the project, worktree and session ⋮ menus and commit history, and no review, loose spawn/remove or inline close button', async () => {
    // Invariant: the tree's rows carry the same ⋮ menus as the Projects lens (a worker's close lives in its session ⋮)
    // and commit history, never the row review, a loose spawn/remove button or an inline close; the Projects lens shows
    // the same menus on the same fleet.
    sidebarStore.set({ expandedWorktrees: ['proj'] });
    seed(treeFixture());
    renderSidebar();
    await settle();
    const tree = labels(expand('A'));
    for (const l of ['Project menu', 'Worktree menu', 'Session menu', 'Commit history']) expect(tree.has(l), l).toBe(true);
    for (const l of NEVER_IN_TREE) expect(tree.has(l), l).toBe(false);
    act(() => uiStore.set({ lens: 'projects' }));
    await settle();
    const projects = labels(el('[data-project-list]'));
    for (const l of ['Project menu', 'Worktree menu', 'Session menu']) expect(projects.has(l), `positive control: ${l}`).toBe(true);
  });

  it("a section lead whose Conductor menu has no item renders no ⋮ and keeps the ⋮ column, and one with an item renders its ⋮", async () => {
    // Invariant: "has a menu" is decided before rendering, so a live persistent lead (nothing to offer: no topic, no
    // park, already persistent, live) keeps the ⋮ column through the spacer, which is what keeps its time on the gutter
    // on touch; a live normal lead (Make persistent applies) renders its ⋮ instead, never both.
    const f = sectionLeadFleet();
    seed({ ...f, instances: f.instances.map((i: any) => (i.sessionId === 'SL' ? { ...i, persistent: true } : i)) });
    renderSidebar();
    await settle();
    expand('L');
    const actOf = () => ({
      menu: conductorRowOf('SL').querySelectorAll(':scope > [data-line] > [data-col="act"]').length,
      spacer: conductorRowOf('SL').querySelectorAll(':scope > [data-line] > [data-act-spacer]').length,
    });
    expect(actOf()).toEqual({ menu: 0, spacer: 1 });
    act(() => appStore.set({ instances: f.instances }));
    await settle();
    expect(actOf(), 'positive control: a live normal lead offers Make persistent').toEqual({ menu: 1, spacer: 0 });
  });

  it('a worker with no session yet gets no row in the tree, beside its sibling that has one', async () => {
    // Invariant: worker rows are session rows; an owned instance still spawning (sessionId null) renders none.
    seed({
      projects: [proj('proj')],
      instances: [conductor('A'), worker('wd', 'A', 'proj'), worker('spawning', 'A', 'proj', null, { sessionId: null, id: 'i-spawning' })],
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    expect(workerRows(tree)).toEqual(['wd']);
    expect(tree.textContent).toContain('wd prompt');
    expect(tree.textContent).not.toContain('spawning prompt');
  });

  it("the tree shows only this conductor's workers", async () => {
    // Invariant: a conductor's tree lists its own workers; another conductor's worker in the same worktree and a hand session are absent.
    seed(treeFixture());
    renderSidebar();
    await settle();
    expect(workerRows(expand('A'))).toEqual(['wd', 'wa2', 'wa1', 'wb']);
    expect(workerRows(expand('B'))).toEqual(['other']);
  });

  it('the tree lists live projects then idle projects in chip order, and an idle project with no surviving recorded worktree is its project row alone', async () => {
    // Invariant: the tree's projects follow the chip order; an idle project without a surviving recorded worktree has no worktree or worker rows.
    seed({
      projects: [proj('idle-b'), proj('live-p'), proj('idle-a', { worktrees: [wt('wt')] })],
      instances: [conductor('A'), worker('w', 'A', 'live-p')],
      conductorSpawns: { A: [{ project: 'idle-b', lastSpawnAt: '2026-01-01T00:00:00Z' }, { project: 'idle-a', lastSpawnAt: '2026-01-02T00:00:00Z' }] },
    });
    renderSidebar();
    await settle();
    expect(chipsOf('A').chips).toEqual(['live-p:live', 'idle-a:idle', 'idle-b:idle']);
    expand('A');
    expect(treeRows('A')).toEqual(['project:live-p', 'worker:w', 'project:idle-a', 'project:idle-b']);
  });

  it('an inactive conductor with only idle chips expands into its registered idle projects, with no worker rows', async () => {
    // Invariant: an inactive conductor's tree is its registered spawned projects, newest spawn first.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      projects: [proj('p'), proj('q')],
      conductSessions: [{ sessionId: 'D', title: 'Done', lastActivity: 1 }],
      conductorSpawns: { D: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z' }, { project: 'removed', lastSpawnAt: '2026-01-03T00:00:00Z' }, { project: 'q', lastSpawnAt: '2026-01-02T00:00:00Z' }] },
    });
    renderSidebar();
    await settle();
    expect(inactiveGroup()!.contains(blockOf('D'))).toBe(true);
    expand('D');
    expect(treeRows('D')).toEqual(['project:q', 'project:p']);
  });

  it('a tree project flipping idle → live gains its worker rows in the same item, and loses them when the worker goes', async () => {
    // Invariant: the project's tree item survives the flip both ways; only its worker rows come and go.
    const base = { projects: [proj('p')], conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z' }] } };
    seed({ ...base, instances: [conductor('A')] });
    renderSidebar();
    await settle();
    const item = projectItem(expand('A'), 'p')!;
    expect(workerRows(item)).toEqual([]);
    act(() => appStore.set({ instances: [conductor('A'), worker('w', 'A', 'p')] }));
    expect(projectItem(treeOf('A')!, 'p') === item).toBe(true);
    expect(workerRows(item)).toEqual(['w']);
    act(() => appStore.set({ instances: [conductor('A')] }));
    expect(projectItem(treeOf('A')!, 'p') === item).toBe(true);
    expect(workerRows(item)).toEqual([]);
  });

  it('an idle project lists its surviving recorded worktrees by name, each marked idle, with commit history and its ⋮ and no worker rows', async () => {
    // Invariant: recorded worktree names still in the project's list show, sorted, marked idle; a deleted or unrecorded worktree does not; each carries commit history and its ⋮, and no row review or loose spawn/remove.
    seed({
      projects: [proj('p', { worktrees: [wt('wt-z'), wt('wt-a'), wt('unrecorded')] })],
      instances: [conductor('A')],
      conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt-z', 'deleted', 'wt-a'] }] },
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    expect(treeRows('A')).toEqual(['project:p', 'worktree:wt-a', 'worktree:wt-z']);
    for (const name of ['wt-a', 'wt-z']) {
      const item = worktreeItem(tree, name)!;
      expect(item.getAttribute('data-idle'), name).toBe('true');
      expect(workerRows(item)).toEqual([]);
      const actions = labels(item);
      expect(actions.has('Commit history') && actions.has('Worktree menu'), name).toBe(true);
      for (const l of ['Review changes', 'New session in this worktree', 'Remove worktree']) expect(actions.has(l), `${name}: ${l}`).toBe(false);
    }
  });

  it('an active project lists its live worktrees with their workers and its recorded-only ones without, all by name, a worktree with a live worker once', async () => {
    // Invariant: live and recorded-only worktrees share one by-name order; one with this conductor's live worker is a single live item with its rows, a recorded-only one is idle with none.
    seed({
      projects: [proj('p', { worktrees: [wt('wt-b'), wt('wt-a')] })],
      instances: [conductor('A'), worker('w', 'A', 'p', 'wt-b')],
      conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt-b', 'wt-a'] }] },
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    expect(treeRows('A')).toEqual(['project:p', 'worktree:wt-a', 'worktree:wt-b', 'worker:w']);
    expect(worktreeItem(tree, 'wt-b')!.hasAttribute('data-idle')).toBe(false);
    expect(worktreeItem(tree, 'wt-a')!.getAttribute('data-idle')).toBe('true');
  });

  it('a recorded worktree going live gains its worker rows in the same item and head, and goes back to idle when the worker goes', async () => {
    // Invariant: the worktree item and its head survive the flip both ways; the idle mark and the worker rows follow the live worker.
    const base = { projects: [proj('p', { worktrees: [wt('wt')] })], conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt'] }] } };
    seed({ ...base, instances: [conductor('A')] });
    renderSidebar();
    await settle();
    const item = worktreeItem(expand('A'), 'wt')!;
    const head = item.querySelector('[data-worktree-row]');
    expect(item.getAttribute('data-idle')).toBe('true');
    act(() => appStore.set({ instances: [conductor('A'), worker('w', 'A', 'p', 'wt')] }));
    expect(worktreeItem(treeOf('A')!, 'wt') === item).toBe(true);
    expect(item.querySelector('[data-worktree-row]') === head).toBe(true);
    expect(item.hasAttribute('data-idle')).toBe(false);
    expect(workerRows(item)).toEqual(['w']);
    act(() => appStore.set({ instances: [conductor('A')] }));
    expect(worktreeItem(treeOf('A')!, 'wt') === item).toBe(true);
    expect(item.getAttribute('data-idle')).toBe('true');
    expect(workerRows(item)).toEqual([]);
  });

  it("a recorded worktree dropped from the project's worktrees leaves the tree, and the project row stays", async () => {
    // Invariant: a recorded worktree shows only while the project lists it.
    seed({ projects: [proj('p', { worktrees: [wt('wt')] })], instances: [conductor('A')], conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt'] }] } });
    renderSidebar();
    await settle();
    expand('A');
    expect(treeRows('A')).toEqual(['project:p', 'worktree:wt']);
    act(() => appStore.set({ projects: [proj('p')] }));
    expect(treeRows('A')).toEqual(['project:p']);
  });

  it("a recorded worktree whose only live worker is another conductor's is idle under this conductor, with no rows", async () => {
    // Invariant: a worktree goes live under a conductor only for that conductor's own worker; the other conductor shows it live.
    seed({
      projects: [proj('p', { worktrees: [wt('wt')] })],
      instances: [conductor('A'), conductor('B'), worker('bw', 'B', 'p', 'wt')],
      conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt'] }] },
    });
    renderSidebar();
    await settle();
    const mine = worktreeItem(expand('A'), 'wt')!;
    expect(mine.getAttribute('data-idle')).toBe('true');
    expect(workerRows(mine)).toEqual([]);
    const theirs = worktreeItem(expand('B'), 'wt')!;
    expect(theirs.hasAttribute('data-idle')).toBe(false);
    expect(workerRows(theirs)).toEqual(['bw']);
  });

  it('commit history on a recorded-only worktree opens that project and worktree', async () => {
    // Invariant: a recorded-only worktree's commit history addresses its (project, worktree) pair.
    seed({ projects: [proj('p', { worktrees: [wt('wt')] })], instances: [conductor('A')], conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['wt'] }] } });
    renderSidebar();
    await settle();
    const item = worktreeItem(expand('A'), 'wt')!;
    fireEvent.click(within(item).getByRole('button', { name: 'Commit history' }));
    expect(viewStore.get().commits).toEqual({ project: 'p', worktree: 'wt' });
  });

  it("a worktree head shows the listed worktree's current meta, recorded-only or live, never the worker instance's copy", async () => {
    // Invariant: a head is built from the project's listed worktree, matched by name, whether or not a live worker sits in it.
    seed({
      projects: [proj('p', { worktrees: [
        wt('rec', { branch: 'cc/recreated' }),
        wt('live', { branch: 'cc/listed', mergeStatus: { ahead: 2, behind: 0 } }),
      ] })],
      instances: [conductor('A'), worker('w', 'A', 'p', 'live', {
        worktree: { worktreeName: 'live', branch: 'cc/instance', baseBranch: 'dev', baseSha: 'instsha00000000', mergeStatus: { ahead: 9, behind: 9 } },
      })],
      conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: ['rec'] }] },
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const branchOf = (name: string) => (tree.querySelector(`[data-worktree-row="${name}"] [title^="cc/"]`) as HTMLElement).title.split('\n')[0];
    expect(branchOf('rec')).toBe('cc/recreated');
    expect(workerRows(worktreeItem(tree, 'live')!)).toEqual(['w']);
    expect(branchOf('live')).toBe('cc/listed');
    const live = tree.querySelector('[data-worktree-row="live"]')!.textContent!;
    expect(live).toContain('main');
    expect(live).not.toContain('dev');
    expect(live).toContain('2');
    expect(live).not.toContain('9');
  });

  it("a worktree's ahead/behind pill title names the divergence: ahead only, behind only, both in ahead-then-behind order, a null count as zero, and no pill when level", async () => {
    // Invariants: ahead-only and behind-only each get their own message with no clause for the other side;
    // both diverged get the combined message with ahead before behind; a null count reads as zero; 0/0 renders no pill.
    const cases = {
      ahead: { ahead: 2, behind: 0 },
      behind: { ahead: 0, behind: 5 },
      both: { ahead: 2, behind: 5 },
      nullAhead: { ahead: null, behind: 3 },
      nullBehind: { ahead: 4, behind: null },
      level: { ahead: 0, behind: 0 },
    };
    const names = Object.keys(cases);
    seed({
      projects: [proj('p', { worktrees: names.map((n) => wt(n, { baseBranch: 'main', mergeStatus: cases[n as keyof typeof cases] })) })],
      instances: [conductor('A')],
      conductorSpawns: { A: [{ project: 'p', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: names }] },
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const pillTitle = (name: string) => tree.querySelector<HTMLElement>(`[data-worktree-row="${name}"] .text-info[title]`)?.title ?? null;
    expect(pillTitle('ahead')).toBe('2 commit(s) ahead of main — fast-forward parent to land them');
    expect(pillTitle('behind')).toBe('5 commit(s) behind main — click Sync to catch up');
    expect(pillTitle('both')).toBe('2 commit(s) ahead of main, 5 behind — rebase, then fast-forward');
    expect(pillTitle('nullAhead')).toBe('3 commit(s) behind main — click Sync to catch up');
    expect(pillTitle('nullBehind')).toBe('4 commit(s) ahead of main — fast-forward parent to land them');
    expect(pillTitle('level')).toBeNull();
  });

  it('expansion survives an instances update, and the tree takes the new worker', async () => {
    // Invariant: the expanded state is the conductor's, not the render's: the same block stays open and lists a worker that arrives.
    seed(treeFixture());
    renderSidebar();
    await settle();
    const block = blockOf('A');
    expand('A');
    act(() => appStore.set({ instances: [...treeFixture().instances, worker('new', 'A', 'proj')] }));
    expect(blockOf('A') === block).toBe(true);
    expect(caretOf('A').getAttribute('aria-expanded')).toBe('true');
    expect(workerRows(treeOf('A')!)).toContain('new');
  });

  it('a bound worker row shows its playbook · stage line verbatim, a playbook alone shows alone, and an unbound worker has none', async () => {
    // Invariant: the stage line is the worker's binding verbatim, present exactly when it is bound.
    seed({
      projects: [proj('proj')],
      instances: [
        conductor('A'),
        worker('free', 'A', 'proj', null, { createdAt: 1 }),
        worker('bound', 'A', 'proj', null, { playbook: 'triage-lab', stage: 'write-it-up ✎', createdAt: 3 }),
        worker('half', 'A', 'proj', null, { playbook: 'forge', createdAt: 2 }),
      ],
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const stageOf = (sid: string) => tree.querySelector(`[data-session-row="${sid}"] [data-stage]`)?.textContent ?? null;
    expect(workerRows(tree)).toEqual(['bound', 'half', 'free']);
    expect(stageOf('bound')).toBe('triage-lab · write-it-up ✎');
    expect(stageOf('half')).toBe('forge');
    expect(stageOf('free')).toBeNull();
  });

  it('a stage change re-renders the same worker row in place', async () => {
    // Invariant: the worker row survives a stage change and shows the new stage.
    seed({ projects: [proj('proj')], instances: [conductor('A'), worker('w', 'A', 'proj', null, { playbook: 'forge', stage: 'plan' })] });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const row = tree.querySelector('[data-session-row="w"]');
    expect(row?.querySelector('[data-stage]')?.textContent).toBe('forge · plan');
    act(() => appStore.set({ instances: [conductor('A'), worker('w', 'A', 'proj', null, { playbook: 'forge', stage: 'implement' })] }));
    expect(treeOf('A')!.querySelector('[data-session-row="w"]') === row).toBe(true);
    expect(row?.querySelector('[data-stage]')?.textContent).toBe('forge · implement');
  });
});

describe('row menus in the conductor tree', () => {
  /** The tree's head row for project `name`: its own actions, never the worktree rows below it. */
  const projectRowIn = (tree: HTMLElement, name: string) => tree.querySelector(`[data-project-row="${name}"]`) as HTMLElement;
  const headIn = (tree: HTMLElement, name: string) => tree.querySelector(`[data-worktree-row="${name}"]`) as HTMLElement;

  it('a tree project shows the ⋮ only when its full record resolves; a stub row has no ⋮, no system pill and no commit history', async () => {
    // Invariant: a tree project shows the ⋮ only when its full record resolves; a stub row has no ⋮, no system pill and no commit history.
    seed({
      projects: [proj('p', { isGitRepo: true, system: 'ssh-box', systemUnreachable: null })],
      instances: [conductor('A'), worker('wp', 'A', 'p'), worker('wg', 'A', 'gone')],
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const full = projectRowIn(tree, 'p');
    expect(labels(full).has('Project menu'), 'the listed project').toBe(true);
    expect(full.querySelector('[data-system-pill]'), 'the listed project\'s pill').not.toBeNull();
    expect(labels(full).has('Commit history'), 'the listed project\'s history').toBe(true);
    const stub = projectRowIn(tree, 'gone');
    expect(stub, 'precondition: the unlisted chip project has a row').not.toBeNull();
    expect(labels(stub).has('Project menu'), 'the stub').toBe(false);
    expect(stub.querySelector('[data-system-pill]'), 'the stub\'s pill').toBeNull();
    expect(labels(stub).has('Commit history'), 'the stub\'s history').toBe(false);
  });

  it('a tree worktree shows the ⋮ only when the project lists it; a worktree synthesized from a live worker\'s instance has none', async () => {
    // Invariant: a tree worktree shows the ⋮ only when the project lists it; a worktree synthesized from a live worker's instance copy has none.
    seed({
      projects: [proj('p', { worktrees: [wt('listed')] })],
      instances: [conductor('A'), worker('wl', 'A', 'p', 'listed'), worker('wg', 'A', 'p', 'ghost')],
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    const listed = labels(headIn(tree, 'listed'));
    const ghost = labels(headIn(tree, 'ghost'));
    expect(listed.has('Commit history') && ghost.has('Commit history'), 'positive control: both heads render').toBe(true);
    expect(listed.has('Worktree menu'), 'listed').toBe(true);
    expect(ghost.has('Worktree menu'), 'synthesized').toBe(false);
  });

  it('Delete… is reachable from the Conductors lens and opens the delete dialog with the full record and the project\'s instance count', async () => {
    // Invariant: Delete… is reachable from the Conductors lens and opens the delete dialog with the full record and the project's instance count.
    const f = treeFixture();
    seed(f);
    renderSidebar();
    await settle();
    await pickProjectMenuItem(projectRowIn(expand('A'), 'proj'), 'Delete…');
    expect(dialogStore.get().deleteProject).toEqual({ project: f.projects[0], instanceCount: f.instances.filter((i: any) => i.project === 'proj').length });
  });

  it('Remove worktree… and New session in this worktree are reachable from the Conductors lens', async () => {
    // Invariant: Remove worktree… and New session in this worktree are reachable from the Conductors lens.
    seed(treeFixture());
    renderSidebar();
    await settle();
    const tree = expand('A');
    await pickWorktreeMenuItem(headIn(tree, 'wt-a'), 'Remove worktree…');
    expect(removeWorktree.mock.calls).toEqual([['proj', 'wt-a']]);
    await pickWorktreeMenuItem(headIn(tree, 'wt-a'), 'New session in this worktree');
    expect(dialogStore.get().spawn).toEqual({ project: 'proj', opts: { worktree: 'wt-a' } });
  });

  it('a registered remote project\'s system pill opens the remote dialog from the Conductors lens', async () => {
    // Invariant: a registered remote project's system pill opens the remote dialog from the Conductors lens.
    const p = proj('p', { isGitRepo: true, system: 'ssh-box', systemUnreachable: null });
    seed({ projects: [p], instances: [conductor('A'), worker('wp', 'A', 'p')] });
    renderSidebar();
    await settle();
    fireEvent.click(projectRowIn(expand('A'), 'p').querySelector('[data-system-pill]') as HTMLElement);
    expect(dialogStore.get().projectRemote).toEqual({ project: p });
  });
});

describe('section leads', () => {
  /** Seeds the section-lead fleet, edited by `edit`, and renders the sidebar. */
  const setup = async (edit: (f: Fleet) => void = () => {}) => {
    const f = sectionLeadFleet();
    edit(f);
    seed(f);
    renderSidebar();
    await settle();
  };
  const patch = (f: Fleet, sid: string, over: Record<string, any>) => {
    f.instances = f.instances.map((i) => (i.sessionId === sid ? { ...i, ...over } : i));
  };
  /** Two live section leads of L (SL2 the newer, so listed first) and a second worker of L in gamma; L's live chips are .conduct, alpha, gamma. */
  const twoLeads = (f: Fleet) => {
    f.projects = [proj('alpha'), proj('beta'), proj('gamma')];
    f.instances.push(
      { ...sectionLead('SL2', 'L', { title: 'Section two' }), lastResponseAt: 2000 },
      { ...worker('LW2', 'L', 'gamma'), lastResponseAt: 1 },
    );
  };
  /** A lead's tree's direct children in order: `lead:<sid>` for a nested section-lead block, else `project:<name>` for a project group. */
  const children = (sid: string) => [...treeOf(sid)!.children].map((li) => {
    const node = li.lastElementChild as HTMLElement;
    const lead = node.getAttribute('data-conductor');
    return lead ? `lead:${lead}` : `project:${node.querySelector('[data-project-row]')!.getAttribute('data-project-row')}`;
  });

  it('the Conductors tab\'s top-level blocks are exactly the non-conducted conductors', async () => {
    // Invariant: a section lead (conducted, in .conduct) gets no top-level block; its block exists only inside its lead's tree, and its disk row makes no Inactive group.
    await setup();
    expand('L');
    const top = [...document.querySelectorAll('[data-conductor-list] > ul > li > [data-conductor]')].map((e) => e.getAttribute('data-conductor'));
    expect(top).toEqual(['L', 'H']);
    expect(treeOf('L')!.contains(blockOf('SL'))).toBe(true);
    expect(inactiveGroup()).toBeNull();
  });

  it('a live section lead is a conductor block in its lead\'s tree: its own colour bar, a collapsed caret, and a click opens it', async () => {
    // Invariant: the nested block carries conductorColor(SL), starts collapsed with no tree, opens the section lead's instance on click, and the section lead has no worker row anywhere.
    await setup();
    expect(blockOf('SL')).toBeNull();
    expand('L');
    expect(barOf(blockOf('SL'))).toEqual({ bar: true, color: conductorColor('SL') });
    expect(caretOf('SL').getAttribute('aria-expanded')).toBe('false');
    expect(treeOf('SL')).toBeNull();
    fireEvent.click(conductorRowOf('SL'));
    expect(selectInstance.mock.calls[0][0]).toBe('i-SL');
    expect(document.querySelector('[data-session-row="SL"]')).toBeNull();
  });

  it('the lead\'s tree has no .conduct row and no Section leads heading, and the section lead\'s block precedes the lead\'s project groups', async () => {
    // Invariant: the conductor project draws no project group in a lead's tree; the nested section-lead blocks come before every project group.
    await setup();
    const tree = expand('L');
    expect(tree.querySelector('[data-project-row=".conduct"]')).toBeNull();
    expect(tree.textContent).not.toContain('Section leads');
    expect(tree.firstElementChild!.lastElementChild).toBe(blockOf('SL'));
    const alpha = projectItem(tree, 'alpha')!;
    expect(alpha.compareDocumentPosition(blockOf('SL')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('a lead\'s tree lists its section-lead blocks first, newest first, then its project groups in chip order', async () => {
    // Invariant: a lead's tree is conductor → section leads → direct workers: its nested section-lead blocks, most recently active first, come before its project groups, which keep chip order.
    await setup(twoLeads);
    expect(chipsOf('L').chips).toEqual(['.conduct:live', 'alpha:live', 'gamma:live']);
    expand('L');
    expect(children('L')).toEqual(['lead:SL2', 'lead:SL', 'project:alpha', 'project:gamma']);
  });

  it('section-lead blocks start collapsed, the caret toggles one without the other, and the expansion survives an update and the lead collapsing', async () => {
    // Invariant: a nested section-lead block starts collapsed with its worker hidden; expanding one leaves its sibling collapsed; an open one stays open through a store update and through its lead collapsing and reopening, and closing it hides its worker again.
    await setup(twoLeads);
    expand('L');
    for (const x of ['SL', 'SL2']) {
      expect(caretOf(x).getAttribute('aria-expanded')).toBe('false');
      expect(treeOf(x)).toBeNull();
    }
    expect(document.querySelector('[data-session-row="SW"]')).toBeNull();

    fireEvent.click(caretOf('SL'));
    expect(caretOf('SL').getAttribute('aria-expanded')).toBe('true');
    expect(treeRows('SL')).toEqual(['project:beta', 'worker:SW']);
    expect(caretOf('SL2').getAttribute('aria-expanded')).toBe('false');
    expect(treeOf('SL2')).toBeNull();

    act(() => appStore.set({ instances: [...appStore.get().instances] }));
    expect(caretOf('SL').getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(caretOf('L'));
    fireEvent.click(caretOf('L'));
    expect(caretOf('SL').getAttribute('aria-expanded')).toBe('true');
    expect(treeRows('SL')).toEqual(['project:beta', 'worker:SW']);

    fireEvent.click(caretOf('SL'));
    expect(caretOf('SL').getAttribute('aria-expanded')).toBe('false');
    expect(treeOf('SL')).toBeNull();
    expect(document.querySelector('[data-session-row="SW"]')).toBeNull();
  });

  it('a collapsed lead shows its own chips and an expanded one none; the lead keeps .conduct and drops its section lead\'s project', async () => {
    // Invariant: pills only while collapsed (rules 8 and 10), for a root conductor and a section lead alike: a nested
    // block's chips are its own workers' projects; the lead's live chips are the projects of its live direct workers (its
    // section lead's .conduct, not the section lead's worker's project).
    await setup();
    expect(chipsOf('L').chips).toEqual(['.conduct:live', 'alpha:live']);
    expand('L');
    expect(blockOf('L').querySelector(':scope > [data-row] [data-chips]')).toBeNull();
    expect(chipsOf('SL').chips).toEqual(['beta:live']);
    expand('SL');
    expect(blockOf('SL').querySelector(':scope > [data-row] [data-chips]')).toBeNull();
  });

  it('the lead shows its section lead\'s project as idle once its spawn history records it', async () => {
    // Invariant: a project only the section lead's worker is live in is an idle chip on the lead, from root-keyed spawn history.
    await setup((f) => { f.conductorSpawns = { L: [{ project: 'beta', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }] }; });
    expect(chipsOf('L').chips).toEqual(['.conduct:live', 'alpha:live', 'beta:idle']);
  });

  it('a section lead\'s worker nests under the section lead\'s block, never under the lead\'s projects', async () => {
    // Invariant: a worker whose spawner is the live section lead belongs to the section lead's tree; the lead's tree lists only its direct workers.
    await setup();
    const tree = expand('L');
    expect(workerRows(projectItem(tree, 'alpha')!)).toEqual(['LW']);
    expect(document.querySelector('[data-session-row="SW"]')).toBeNull();
    expand('SL');
    expect(treeRows('SL')).toEqual(['project:beta', 'worker:SW']);
  });

  it('the nested tree groups by project, main checkout, then worktree', async () => {
    // Invariant: a section lead's tree is the same project → main-checkout workers → worktree → workers tree a top-level conductor's is.
    await setup((f) => {
      f.projects = [proj('alpha'), proj('beta', { isGitRepo: true, worktrees: [wt('wt-b')] })];
      f.instances.push({ ...worker('SW2', 'L', 'beta', 'wt-b', { callerInstanceId: 'i-SL' }), lastResponseAt: 10 });
    });
    expand('L');
    expand('SL');
    expect(treeRows('SL')).toEqual(['project:beta', 'worker:SW', 'worktree:wt-b', 'worker:SW2']);
  });

  it('the subtitle shows an equal playbook and stage once, in the block\'s row and its accessible name', async () => {
    // Invariant: the nested block shows its stageText (`section-lead` once) under its title and once in its open button's aria-label; a top-level block has no stage line.
    await setup();
    expand('L');
    expect(conductorRowOf('SL').querySelector('[data-stage]')?.textContent).toBe('section-lead');
    expect(conductorOpenOf('SL').getAttribute('aria-label')!.split('section-lead').length).toBe(2);
    expect(conductorRowOf('L').querySelector('[data-stage]')).toBeNull();
  });

  it('the section lead\'s block takes its dot from its instance', async () => {
    // Invariant: the nested block is overlaid from the section lead's instance, so an ask it raises shows as needs-you on its dot.
    await setup((f) => patch(f, 'SL', { awaitingUser: 'question' }));
    expand('L');
    expect(conductorDotOf('SL').getAttribute('data-needs-you')).toBe('true');
  });

  it('with its section lead exited, the section lead\'s block goes and its worker sits back under the lead\'s projects', async () => {
    // Invariant: only a live section lead is a direct owner; once it exits, its worker falls back to the root owner's tree.
    await setup((f) => patch(f, 'SL', { status: 'exited', rootSessionId: null }));
    const tree = expand('L');
    expect(blockOf('SL')).toBeNull();
    expect(workerRows(projectItem(tree, 'beta')!)).toContain('SW');
  });

  it('a worker whose caller is an ordinary conducted worker stays under the lead', async () => {
    // Invariant: a spawner outside .conduct is no direct owner, so its worker stays in the root owner's tree.
    await setup((f) => patch(f, 'SW', { callerInstanceId: 'i-LW' }));
    const tree = expand('L');
    expect(workerRows(projectItem(tree, 'beta')!)).toEqual(['SW']);
    expand('SL');
    expect(treeRows('SL')).toEqual([]);
  });

  it('a worker whose caller is a top-level conductor stays under the lead', async () => {
    // Invariant: a non-conducted .conduct spawner is no direct owner, so its worker stays in the root owner's tree.
    await setup((f) => patch(f, 'SW', { callerInstanceId: 'i-H' }));
    const tree = expand('L');
    expect(workerRows(projectItem(tree, 'beta')!)).toEqual(['SW']);
    expand('SL');
    expect(treeRows('SL')).toEqual([]);
  });

  it('a dead section-lead worker is in no tree', async () => {
    // Invariant: direct ownership is live-only — a dead worker of a live section lead is in neither the section lead's tree nor the lead's.
    await setup((f) => patch(f, 'SW', { status: 'exited', rootSessionId: null }));
    expand('L');
    expand('SL');
    expect(treeRows('SL')).toEqual([]);
    expect(document.querySelector('[data-session-row="SW"]')).toBeNull();
  });
});
