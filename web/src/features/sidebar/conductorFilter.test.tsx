// The Projects lens's conductor filter on the seeded fleet: selecting an owner,
// Hand-spawned only, clearing it, falling back to All, and the idle-chip and
// spawn-history owners it offers.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { chooseOption, selectOptions } from '@/test/radixSelect';
import {
  A, ALPHA, B, BRAVO, C, COLOUR, FLEET_UI, NO_BAR, barOf, el, fleet, hand, headOf, proj, rowOf, seed, seedFleet, worker, wt,
  type Fleet,
} from '@/test/sidebarFleet';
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
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore, invalidateSessions } = await import('./state');

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);

/** C's label: its first prompt on disk. */
const CHARLIE = 'charlie: an old run';
const trigger = () => screen.getByRole('combobox', { name: 'Filter by conductor' });
/** Picks a filter option by its label and lets the lists it shows load. */
async function pick(label: string) {
  chooseOption(trigger(), label);
  await settle();
}
/** The option labels the filter offers, in order; leaves the menu closed. */
function offered(): string[] {
  const labels = selectOptions(trigger());
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  return labels;
}
const filterRoot = () => el('[data-filter]');
const projectNames = () => [...document.querySelectorAll('[data-project-list] [data-project-row]')].map((e) => e.getAttribute('data-project-row'));
const workspaceNames = () => [...document.querySelectorAll('section[data-workspace]')].map((e) => e.getAttribute('data-workspace')).filter((w) => w);
const worktreeNames = (project: string) =>
  [...document.querySelectorAll(`[data-project="${project}"] [data-worktree-row]`)].map((e) => e.getAttribute('data-worktree-row'));
/** A worktree row's chevron, by place key. */
const toggleOf = (key: string) => el(`[data-worktree="${key}"] > [data-worktree-row] > [data-chevron]`);
/** A place's session rows, in order. */
const rowIds = (key: string) =>
  [...document.querySelectorAll(`[data-session-row][data-place="${key}"]`)].map((e) => e.getAttribute('data-session-row'));
/** A place's roll-up text, from its project or worktree row. */
const rollupText = (key: string) =>
  (key.includes(':') ? el(`[data-worktree="${key}"] > [data-worktree-row]`) : el(`[data-project-list] [data-project-row="${key}"]`))
    .querySelector('[data-rollup]')?.textContent ?? null;
/** What a listed project's entry holds below its row. */
function parts(project: string) {
  const li = el(`li[data-project="${project}"]`);
  return {
    // The main checkout is listed: its rows, or the note saying why it has none.
    sessions: li.querySelector(`[data-place="${project}"], [data-sessions-note="${project}"]`) !== null,
    worktrees: li.querySelector('[data-worktree-row]') !== null,
    rows: li.querySelectorAll('[data-session-row]').length,
    hint: (li.textContent ?? '').includes('No sessions yet'),
  };
}
/** A project row listed alone: no main checkout, no worktree, no rows, no hint. */
const BARE = { sessions: false, worktrees: false, rows: 0, hint: false };
/** The fleet's instances with each of B's workers exited (the server clears a dead instance's owner). */
const withoutB = (f: Fleet) => f.instances.map((i) => (i.rootSessionId === B ? { ...i, status: 'exited', rootSessionId: null } : i));
/** The fleet plus a worktree `solo-b` holding only B's worker, so `solo` lists a worktree A does not hold. */
function splitSolo(): Fleet {
  const f = fleet();
  f.projects = f.projects.map((p) => (p.name === 'solo' ? { ...p, worktrees: [wt('solo-a'), wt('solo-b')] } : p));
  f.instances.push(worker('wb-solo', B, 'solo', 'solo-b'));
  return f;
}
/**
 * The fleet with `main` (all conducted) in workspace Ops, an empty workspace,
 * `wt-disk-hand` (a conducted main checkout; a hand session on disk only in its
 * worktree `w`) and `disk-hand` (a hand session on disk in its main checkout;
 * only conducted sessions in its worktrees, one on disk and one live).
 */
function handWorld(): Fleet {
  const f = fleet();
  f.projects = f.projects.map((p) => (p.name === 'main' ? { ...p, workspace: 'Ops' } : p));
  f.workspaces = ['Acme', 'Empty', 'Ops'];
  f.projects.push(
    proj('wt-disk-hand', {
      isGitRepo: true,
      sessions: { count: 1, archivedCount: 0, handCount: 0, lastActivity: 5 },
      worktrees: [wt('w', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 5 } })],
    }),
    proj('disk-hand', {
      isGitRepo: true,
      sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 5 },
      worktrees: [wt('disk-conducted', { sessions: { count: 1, archivedCount: 0, handCount: 0, lastActivity: 5 } }), wt('live-conducted')],
    }),
  );
  f.instances.push(worker('wa-live', A, 'disk-hand', 'live-conducted'));
  return f;
}
const HP_UI = {
  expandedWorkspaces: ['Acme', 'Empty', 'Ops'],
  expandedWorktrees: ['solo:solo-a', 'mixed:mix', 'wt-disk-hand:w', 'disk-hand:disk-conducted', 'disk-hand:live-conducted'],
};
const ALL_HP = ['solo', 'mixed', 'main', 'hand', 'idle', 'wt-disk-hand', 'disk-hand'];
const HAND_HP = ['solo', 'mixed', 'hand', 'wt-disk-hand', 'disk-hand'];

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  closeSession.mockReset();
  resumeSession.mockReset();
  removeWorktree.mockReset();
  persistSession.mockReset();
  loadSessions.mockReset().mockResolvedValue([]);
  invalidateSessions();
  sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedConductors: [], inactiveOpen: false, filter: '', ...FLEET_UI });
  uiStore.set({ lens: 'projects' });
  seed();
});

describe('selecting an owner', () => {
  it('filtering to a conductor lists only the projects and workspaces holding its chips, force-opens their worktree rows without recording it, and lists only its worktrees and rows', async () => {
    // Invariant: an owner filter narrows projects, workspaces, worktrees and rows to that owner's, and forces the worktree
    // rows it shows open transiently, never writing the user's record; it follows the owner chosen.
    const f = splitSolo();
    f.projects = f.projects.map((p) => (p.name === 'hand' ? { ...p, workspace: 'Ops' } : p));
    f.workspaces = ['Acme', 'Ops'];
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'], expandedWorktrees: [] });
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(projectNames()).toEqual(['solo', 'mixed', 'hand', 'main', 'idle']);
    expect(workspaceNames()).toEqual(['Acme', 'Ops']);
    expect(toggleOf('solo:solo-a').getAttribute('aria-expanded')).toBe('false');
    await pick(ALPHA);
    expect(projectNames()).toEqual(['solo', 'mixed', 'main', 'idle']);
    expect(workspaceNames()).toEqual(['Acme']);
    expect(toggleOf('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(toggleOf('mixed:mix').getAttribute('aria-expanded')).toBe('true');
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    expect(worktreeNames('solo')).toEqual(['solo-a']);
    expect(rowIds('solo:solo-a')).toEqual(['wa-solo1', 'wa-solo2']);
    expect(rowIds('mixed:mix')).toEqual(['wa-mix']);
    expect(rowIds('main')).toEqual(['wa-main1', 'wa-main2']);
    await pick(BRAVO);
    expect(projectNames()).toEqual(['solo', 'mixed', 'main']);
    expect(worktreeNames('solo')).toEqual(['solo-b']);
    expect(rowIds('mixed:mix')).toEqual(['wb-mix']);
    expect(rowIds('main')).toEqual(['wb-main']);
  });

  it("under a conductor filter a mixed worktree stays listed with its head plain, and only that conductor's rows carry its bar", async () => {
    // Invariant: ownership is classified from every live instance, never the filtered view: a mixed worktree's head stays plain under either owner's filter.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    await pick(ALPHA);
    expect(headOf('mix')).not.toBeNull();
    expect(barOf(headOf('mix'))).toEqual(NO_BAR);
    expect(headOf('mix').hasAttribute('title')).toBe(false);
    expect(barOf(rowOf('wa-mix'))).toEqual({ bar: true, color: COLOUR.A });
    expect(rowOf('wb-mix')).toBeNull();
    expect(rowOf('h-mix')).toBeNull();
    expect(barOf(headOf('solo-a'))).toEqual({ bar: true, color: COLOUR.A });
    await pick(BRAVO);
    expect(barOf(headOf('mix'))).toEqual(NO_BAR);
    expect(barOf(rowOf('wb-mix'))).toEqual({ bar: true, color: COLOUR.B });
    expect(rowOf('wa-mix')).toBeNull();
  });

  it("the filter root carries the selected conductor's colour, and none for All or Hand-spawned", async () => {
    // Invariant: the root's bar and colour follow the selected owner, and only an owner draws one.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(filterRoot().getAttribute('data-filter')).toBe('all');
    expect(barOf(filterRoot())).toEqual(NO_BAR);
    await pick(BRAVO);
    expect(filterRoot().getAttribute('data-filter')).toBe(B);
    expect(barOf(filterRoot())).toEqual({ bar: true, color: COLOUR.B });
    await pick(ALPHA);
    expect(barOf(filterRoot())).toEqual({ bar: true, color: COLOUR.A });
    await pick('Hand-spawned only');
    expect(filterRoot().getAttribute('data-filter')).toBe('hand');
    expect(barOf(filterRoot())).toEqual(NO_BAR);
    await pick('All sessions');
    expect(filterRoot().getAttribute('data-filter')).toBe('all');
    expect(barOf(filterRoot())).toEqual(NO_BAR);
  });

  it("a conductor filter narrows a place's rows and keeps its roll-up's count whole", async () => {
    // Invariant: the roll-up's N is the place's unscoped session count, as the summary's was; the filter narrows rows only.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(rowIds('mixed:mix')).toEqual(['wa-mix', 'wb-mix', 'h-mix']);
    expect(rollupText('mixed:mix')).toBe('3');
    await pick(ALPHA);
    expect(rowIds('mixed:mix')).toEqual(['wa-mix']);
    expect(rollupText('mixed:mix')).toBe('3');
  });

  it('a chosen filter survives the sidebar unmounting and mounting again, as the phone drawer does', async () => {
    // Invariant: the filter is module state, not component state.
    seedFleet(fleet());
    const first = renderSidebar();
    await settle();
    await pick(BRAVO);
    first.unmount();
    renderSidebar();
    await settle();
    expect(filterRoot().getAttribute('data-filter')).toBe(B);
    expect(projectNames()).toEqual(['mixed', 'main']);
  });
});

describe('Hand-spawned only', () => {
  it('Hand-spawned only drops conducted rows, and hides a project whose sessions are all conducted', async () => {
    // Invariant: Hand-spawned only keeps exactly the non-conducted rows, and an all-conducted project leaves the tree.
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(rowIds('mixed:mix')).toEqual(['wa-mix', 'wb-mix', 'h-mix']);
    expect(projectNames()).toEqual(['solo', 'mixed', 'main', 'hand', 'idle']);
    await pick('Hand-spawned only');
    expect(rowIds('mixed:mix')).toEqual(['h-mix']);
    expect(rowIds('solo:solo-a')).toEqual(['h-solo']);
    expect(rowIds('hand')).toEqual(['h-hand']);
    expect(projectNames()).toEqual(['solo', 'mixed', 'hand']);
  });

  it('Hand-spawned only lists only the worktrees and main checkouts holding a hand-spawned session, force-opens nothing, and keeps the counts whole', async () => {
    // Invariant: inside a shown project Hand-spawned only narrows worktrees and main checkouts, never opens a row or writes the record, and leaves the counts unfiltered.
    const f = splitSolo();
    f.instances.push(worker('wa-solo-main', A, 'solo'));
    sidebarStore.set({ expandedWorktrees: [] });
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(rowIds('solo')).toEqual(['wa-solo-main']);
    await pick('Hand-spawned only');
    expect(toggleOf('solo:solo-a').getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    expect(parts('solo').sessions).toBe(false);
    expect(parts('hand').sessions).toBe(true);
    expect(worktreeNames('solo')).toEqual(['solo-a']);
    fireEvent.click(toggleOf('solo:solo-a'));
    await settle();
    expect(rowIds('solo:solo-a')).toEqual(['h-solo']);
    expect(rollupText('solo:solo-a')).toBe('3');
    await pick('All sessions');
    expect(worktreeNames('solo')).toEqual(['solo-a', 'solo-b']);
    expect(rowIds('solo')).toEqual(['wa-solo-main']);
  });
});

describe('Hand-spawned only hides places with no hand-spawned session', () => {
  it('a project with no sessions at all is hidden, beside one shown for its hand session', async () => {
    // Invariant: a zero-session project is hidden under Hand-spawned only while a hand-holding one stays.
    sidebarStore.set(HP_UI);
    seedFleet(handWorld());
    renderSidebar();
    await settle();
    expect(projectNames()).toEqual(ALL_HP);
    await pick('Hand-spawned only');
    expect(projectNames()).not.toContain('idle');
    expect(projectNames()).toContain('hand');
  });

  it('an on-disk hand-spawned session in a worktree shows a project whose main checkout holds only conducted sessions', async () => {
    // Invariant: a worktree's on-disk handCount alone keeps its project, and that worktree, listed.
    sidebarStore.set(HP_UI);
    seedFleet(handWorld());
    renderSidebar();
    await settle();
    await pick('Hand-spawned only');
    expect(projectNames()).toContain('wt-disk-hand');
    expect(projectNames()).not.toContain('main');
    expect(worktreeNames('wt-disk-hand')).toEqual(['w']);
  });

  it('a main checkout holding only conducted sessions is no longer listed', async () => {
    // Invariant: under Hand-spawned only a main checkout lists only with a hand session.
    sidebarStore.set(HP_UI);
    seedFleet(handWorld());
    renderSidebar();
    await settle();
    expect(parts('wt-disk-hand').sessions).toBe(true);
    await pick('Hand-spawned only');
    expect(parts('wt-disk-hand').sessions).toBe(false);
    expect(parts('disk-hand').sessions).toBe(true);
  });

  it('a shown project whose worktrees hold only conducted sessions lists no worktree', async () => {
    // Invariant: a worktree lists only when it holds a hand session, on disk or live.
    sidebarStore.set(HP_UI);
    seedFleet(handWorld());
    renderSidebar();
    await settle();
    expect(parts('disk-hand').worktrees).toBe(true);
    await pick('Hand-spawned only');
    expect(projectNames()).toContain('disk-hand');
    expect(parts('disk-hand').worktrees).toBe(false);
    expect(parts('wt-disk-hand').worktrees).toBe(true);
  });

  it('switching back to All restores every project, workspace, main checkout and worktree', async () => {
    // Invariant: Hand-spawned only lists exactly the hand-holding projects and their workspaces, and All restores the whole tree.
    sidebarStore.set(HP_UI);
    seedFleet(handWorld());
    renderSidebar();
    await settle();
    await pick('Hand-spawned only');
    expect(projectNames()).toEqual(HAND_HP);
    expect(workspaceNames()).toEqual(['Acme']);
    await pick('All sessions');
    expect(projectNames()).toEqual(ALL_HP);
    expect(workspaceNames()).toEqual(['Acme', 'Empty', 'Ops']);
    expect(parts('wt-disk-hand').sessions).toBe(true);
    expect(parts('disk-hand').worktrees).toBe(true);
  });
});

describe('clearing and falling back', () => {
  it("clearing a conductor filter restores the user's own worktree folds on the same rows, and a click on a forced-open row records nothing", async () => {
    // Invariant: the filter forces open transiently: the force-open is never recorded, so clearing returns each worktree
    // row to the user's own state, closed or open.
    sidebarStore.set({ expandedWorktrees: ['mixed:mix'] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    const solo = toggleOf('solo:solo-a');
    expect(solo.getAttribute('aria-expanded')).toBe('false');
    expect(toggleOf('mixed:mix').getAttribute('aria-expanded')).toBe('true');
    await pick(ALPHA);
    expect(toggleOf('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(rowIds('solo:solo-a'), 'positive control: the forced row shows its rows').toEqual(['wa-solo1', 'wa-solo2']);
    fireEvent.click(toggleOf('mixed:mix'));
    expect(sidebarStore.get().expandedWorktrees).toEqual(['mixed:mix']);
    await pick('All sessions');
    expect(toggleOf('solo:solo-a') === solo).toBe(true);
    expect(solo.getAttribute('aria-expanded')).toBe('false');
    expect(toggleOf('mixed:mix').getAttribute('aria-expanded')).toBe('true');
    expect(sidebarStore.get().expandedWorktrees).toEqual(['mixed:mix']);
  });

  it("the filter falls back to All when its conductor's last live worker exits and it has no idle chip", async () => {
    // Invariant: an owner no longer offered drops out of the options and its filter returns to All with the whole tree.
    const f = fleet();
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(offered()).toEqual(['All sessions', 'Hand-spawned only', ALPHA, BRAVO, CHARLIE]);
    await pick(BRAVO);
    expect(projectNames()).toEqual(['mixed', 'main']);
    act(() => appStore.set({ instances: withoutB(f) }));
    await settle();
    expect(sidebarStore.get().filter).toBe('');
    expect(filterRoot().getAttribute('data-filter')).toBe('all');
    expect(projectNames()).toEqual(['solo', 'mixed', 'main', 'hand', 'idle']);
    expect(offered()).toEqual(['All sessions', 'Hand-spawned only', ALPHA, CHARLIE]);
  });

  it('the filter falls back to All while the Conductors lens shows, without waiting for the Projects lens', async () => {
    // Invariant: the fallback follows the data in either lens (docs/features/sessions.md states it unconditionally).
    const f = fleet();
    seedFleet(f);
    renderSidebar();
    await settle();
    await pick(BRAVO);
    expect(sidebarStore.get().filter).toBe(B);
    act(() => uiStore.set({ lens: 'conductors' }));
    expect(document.querySelector('[data-filter]')).toBeNull();
    act(() => appStore.set({ instances: withoutB(f) }));
    await settle();
    expect(sidebarStore.get().filter).toBe('');
    act(() => uiStore.set({ lens: 'projects' }));
    await settle();
    expect(filterRoot().getAttribute('data-filter')).toBe('all');
  });

  it('a conductor keeps its filter entry after its last live worker exits while it has an idle chip, and lists those projects as bare rows', async () => {
    // Invariant: a registered idle chip keeps the owner offered and selected, its projects listed bare.
    const f = fleet();
    f.conductorSpawns[B] = [{ project: 'mixed', lastSpawnAt: '2026-01-03T00:00:00Z', worktrees: ['mix'] }, { project: 'hand', lastSpawnAt: '2026-01-02T00:00:00Z', worktrees: [] }];
    seedFleet(f);
    renderSidebar();
    await settle();
    await pick(BRAVO);
    expect(projectNames()).toEqual(['mixed', 'main', 'hand']);
    act(() => appStore.set({ instances: withoutB(f) }));
    await settle();
    expect(sidebarStore.get().filter).toBe(B);
    expect(filterRoot().getAttribute('data-filter')).toBe(B);
    expect(projectNames()).toEqual(['mixed', 'hand']);
    expect(parts('mixed')).toEqual(BARE);
    expect(parts('hand')).toEqual(BARE);
    expect(offered()).toContain(BRAVO);
  });

  it('a conductor whose recorded projects are all unregistered is not offered, and a filter set to it falls back to All', async () => {
    // Invariant: an unregistered spawn project is no chip; a filter set to an owner nothing offers returns to All.
    const f = fleet();
    f.conductorSpawns[C] = [{ project: 'removed', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }];
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(offered()).toEqual(['All sessions', 'Hand-spawned only', ALPHA, BRAVO]);
    act(() => sidebarStore.set({ filter: C }));
    await settle();
    expect(sidebarStore.get().filter).toBe('');
    expect(filterRoot().getAttribute('data-filter')).toBe('all');
    expect(projectNames()).toEqual(['solo', 'mixed', 'main', 'hand', 'idle']);
  });
});

describe('idle chips and spawn history', () => {
  it('a conductor with only idle chips is offered after the live conductors and before other owners, and selecting it lists its idle projects as bare rows', async () => {
    // Invariant: an inactive conductor with a registered idle chip is offered in the conductor block, and its filter lists those projects bare, even ones holding other owners' sessions.
    const f = fleet();
    f.conductorSpawns[C] = [{ project: 'solo', lastSpawnAt: '2026-01-02T00:00:00Z', worktrees: ['solo-a'] }, { project: 'idle', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }];
    f.instances.push(hand('own-h', 'hand', null, { title: 'hand owner' }), worker('wh', 'own-h', 'hand'));
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(offered()).toEqual(['All sessions', 'Hand-spawned only', ALPHA, BRAVO, CHARLIE, 'hand owner']);
    await pick(CHARLIE);
    expect(projectNames()).toEqual(['solo', 'idle']);
    expect(workspaceNames()).toEqual(['Acme']);
    expect(parts('solo')).toEqual(BARE);
    expect(parts('idle')).toEqual(BARE);
    act(() => appStore.set({ instances: [...f.instances] }));
    await settle();
    expect(sidebarStore.get().filter).toBe(C);
  });

  it("a live conductor's selection adds its idle projects as bare rows beside its live ones", async () => {
    // Invariant: a live owner's filter lists its live places in full and its idle chips bare, with no empty-project hint.
    sidebarStore.set({ expandedWorktrees: [], openedProjects: ['idle'] });
    seedFleet(fleet());
    renderSidebar();
    await settle();
    expect(parts('idle').hint).toBe(true);
    await pick(ALPHA);
    expect(projectNames()).toEqual(['solo', 'mixed', 'main', 'idle']);
    expect(parts('idle')).toEqual(BARE);
    expect(parts('main')).toEqual({ sessions: true, worktrees: false, rows: 2, hint: false });
    expect(rowIds('main')).toEqual(['wa-main1', 'wa-main2']);
    expect(toggleOf('solo:solo-a').getAttribute('aria-expanded')).toBe('true');
    expect(rowIds('mixed:mix')).toEqual(['wa-mix']);
  });

  it('a root with only spawn history that is not a conductor is not offered, while an inactive conductor with the same history is', async () => {
    // Invariant: spawn history offers a conductor, never a root that is neither a conductor nor a live owner.
    const f = fleet();
    f.conductorSpawns['root-x'] = [{ project: 'idle', lastSpawnAt: '2026-01-03T00:00:00Z', worktrees: [] }];
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(offered()).toEqual(['All sessions', 'Hand-spawned only', ALPHA, BRAVO, CHARLIE]);
  });

  it("a live non-conductor owner's selection lists its spawn-history projects as bare rows beside its live ones", async () => {
    // Invariant: any live owner's filter reads its spawn history for idle projects, and lists only its own rows.
    const f = fleet();
    f.instances.push(hand('own-h', 'hand', null, { title: 'hand owner' }), worker('wh', 'own-h', 'hand'));
    f.conductorSpawns['own-h'] = [{ project: 'solo', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }];
    seedFleet(f);
    renderSidebar();
    await settle();
    expect(rowIds('hand')).toContain('h-hand');
    await pick('hand owner');
    expect(projectNames()).toEqual(['solo', 'hand']);
    expect(parts('solo')).toEqual(BARE);
    expect(rowIds('hand')).toEqual(['wh']);
  });
});

describe('scope menu', () => {
  const rect = (left: number, right: number) => ({ left, right, width: right - left, top: 0, bottom: 32, height: 32, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
  const closeMenu = () => {
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  };

  it('every option carries its full label as its title', () => {
    // Invariant: a label the menu cuts short stays readable, because each option's title is its whole label.
    seedFleet(fleet());
    renderSidebar();
    selectOptions(trigger());
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['All sessions', 'Hand-spawned only', ALPHA, BRAVO, CHARLIE]);
    for (const o of options) expect(o.getAttribute('title')).toBe(o.textContent);
    closeMenu();
  });

  it('the menu takes the filter row\'s width, measured at every open', () => {
    // Invariant: the menu's width is the filter row's width at the moment it opens, not a stale or fixed one.
    seedFleet(fleet());
    renderSidebar();
    const bar = vi.spyOn(el('[data-filter-row]'), 'getBoundingClientRect');
    vi.spyOn(trigger(), 'getBoundingClientRect').mockReturnValue(rect(150, 219));
    bar.mockReturnValue(rect(12, 220));
    selectOptions(trigger());
    expect(screen.getByRole('listbox').style.width).toBe('208px');
    closeMenu();
    bar.mockReturnValue(rect(12, 312));
    selectOptions(trigger());
    expect(screen.getByRole('listbox').style.width).toBe('300px');
    closeMenu();
  });
});
