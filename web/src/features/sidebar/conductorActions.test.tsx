import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { CLOSE_TITLES } from '@shared/closeAction';
import { blockOf, conductor, conductorRowOf, el, inactiveGroup, proj, seed, treeOf, worker, wt } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { conductorMenuTrigger, pickConductorMenuItem, pickRowMenuItem, rowMenuLabels } from '@/test/rowMenu';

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
/** The sidebar state a fresh page starts from, read before any test writes it. */
const FRESH = sidebarStore.get();

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);

/** The Inactive group's disclosure button. */
const inactiveToggle = () => inactiveGroup()?.querySelector(':scope > [data-tree-row] [data-section-toggle]') as HTMLElement | null;
/** The sids of the conductor blocks under the Inactive group, in order. */
const inactiveSids = () => [...inactiveGroup()!.querySelectorAll('[data-conductor]')].map((b) => b.getAttribute('data-conductor'));
const PERSIST = 'Make persistent';
const persistOf = (row: HTMLElement) => within(row).queryAllByRole('button', { name: PERSIST });
const closeOf = (row: HTMLElement) => [CLOSE_TITLES.stop, CLOSE_TITLES.archive].flatMap((name) => within(row).queryAllByRole('button', { name }));
const unreadOf = (row: HTMLElement) => row.querySelector('[data-unread]');
/** A conductor row's menu item names. */
const menuOf = (sid: string) => rowMenuLabels(conductorRowOf(sid), 'Conductor menu');
/** The close items among a menu's names. */
const closeItems = (labels: string[]) => labels.filter((l) => l === CLOSE_TITLES.stop || l === CLOSE_TITLES.archive);
const expand = (sid: string) => { fireEvent.click(within(blockOf(sid)).getByRole('button', { name: 'Show workers' })); return treeOf(sid)!; };
const treeRowOf = (tree: HTMLElement, sid: string) => tree.querySelector(`[data-session-row="${sid}"] > [data-row]`) as HTMLElement | null;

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
  seed();
});

describe('Inactive group', () => {
  it('Inactive (n) is a collapsed group after the live conductors, listing them newest first once opened', async () => {
    // Invariant: every non-live conductor, disk-only or dead instance, sits in one group after the live ones, collapsed until opened (a fresh page starts collapsed), newest activity first.
    expect(FRESH.openInactive).toEqual([]);
    seed({
      conductSessions: [{ sessionId: 'old', title: 'Old', lastActivity: 100 }, { sessionId: 'mid', title: 'Mid', lastActivity: 500 }],
      instances: [conductor('X', { title: 'Exited', status: 'exited', createdAt: 300 }), conductor('L', { title: 'Live' })],
    });
    renderSidebar();
    await settle();
    const toggle = inactiveToggle()!;
    expect(toggle.textContent).toMatch(/\(3\)/);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(inactiveSids()).toEqual([]);
    expect(inactiveGroup()!.contains(blockOf('L'))).toBe(false);
    expect(blockOf('L').compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(inactiveSids()).toEqual(['mid', 'X', 'old']);
  });

  it('an archived conductor is in no group, and only archived conductors leave no group and the empty state', async () => {
    // Invariant: archived .conduct rows never render; with nothing else, the lens shows its empty state.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      conductSessions: [{ sessionId: 'T', title: 'Archived one', archived: true, lastActivity: 5 }, { sessionId: 'D', title: 'Kept', lastActivity: 1 }],
      instances: [conductor('L', { title: 'Live' })],
    });
    renderSidebar();
    await settle();
    expect(inactiveToggle()!.textContent).toMatch(/\(1\)/);
    expect(inactiveSids()).toEqual(['D']);
    expect(blockOf('T')).toBeNull();
    expect(el('[data-conductors-empty]')).toBeNull();
    act(() => seed({ conductSessions: [{ sessionId: 'T', archived: true, lastActivity: 5 }] }));
    expect(inactiveGroup()).toBeNull();
    expect(blockOf('T')).toBeNull();
    expect(el('[data-conductors-empty]')).not.toBeNull();
  });

  it("the Inactive group keeps the user's open or closed choice across its removal and re-creation, and across a remount", async () => {
    // Invariant: the open state is the user's, held outside the group: it survives the group dropping out while every conductor is live, and the list remounting.
    seed({ conductSessions: [{ sessionId: 'D', lastActivity: 1 }], instances: [conductor('L')] });
    const view = renderSidebar();
    await settle();
    const rebuild = () => {
      act(() => appStore.set({ instances: [conductor('L'), conductor('D')] }));
      expect(inactiveGroup()).toBeNull();
      act(() => appStore.set({ instances: [conductor('L')] }));
      expect(inactiveGroup()).not.toBeNull();
    };
    fireEvent.click(inactiveToggle()!);
    rebuild();
    expect(inactiveToggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(inactiveSids()).toEqual(['D']);
    view.unmount();
    renderSidebar();
    expect(inactiveToggle()!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(inactiveToggle()!);
    rebuild();
    expect(inactiveToggle()!.getAttribute('aria-expanded')).toBe('false');
    expect(inactiveSids()).toEqual([]);
  });

  it('no Inactive group when every conductor is live', async () => {
    // Invariant: the group exists only while some conductor is not live.
    seed({ instances: [conductor('A'), conductor('B')] });
    renderSidebar();
    await settle();
    expect(blockOf('A')).not.toBeNull();
    expect(inactiveGroup()).toBeNull();
  });
});

describe('archive on an inactive conductor, in its menu', () => {
  it('a live conductor row has no close item, an inactive one has the archive item and keeps its unread pill, and the worker tree has none', async () => {
    // Invariant: only a not-live conductor's menu offers a close, and it is the archive; no conductor row carries an inline close; the unread pill stays either way; the tree offers none.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      projects: [proj('proj')],
      conductSessions: [{ sessionId: 'D', lastActivity: 1, turnEndSeq: 2 }],
      instances: [conductor('A', { turnEndSeq: 2 }), worker('w', 'A', 'proj', null, { persistent: true }), conductor('X', { status: 'exited' })],
    });
    renderSidebar();
    await settle();
    expect(closeItems(await menuOf('A'))).toEqual([]);
    expect(unreadOf(conductorRowOf('A'))).not.toBeNull();
    for (const sid of ['D', 'X']) {
      expect(closeItems(await menuOf(sid)), sid).toEqual([CLOSE_TITLES.archive]);
      expect(closeOf(conductorRowOf(sid)), sid).toEqual([]);
    }
    expect(unreadOf(conductorRowOf('D'))).not.toBeNull();
    const tree = expand('A');
    expect(treeRowOf(tree, 'w')).not.toBeNull();
    expect(closeOf(tree)).toEqual([]);
  });

  it("the archive item closes an inactive conductor through closeSession with the conductor's facts, and never selects or resumes", async () => {
    // Invariant: each archive hands closeSession its own conductor's place, instance, status, persistent flag, shown label and whether a transcript is listed.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      conductSessions: [{ sessionId: 'D', title: 'Disk', lastActivity: 3 }, { sessionId: 'B', lastActivity: 1 }],
      instances: [
        conductor('A', { title: 'Alpha', status: 'exited', lastResponseAt: 2 }),
        conductor('B', { firstPrompt: 'plan the work', status: 'crashed', persistent: true }),
      ],
    });
    renderSidebar();
    await settle();
    for (const sid of ['D', 'A', 'B']) await pickConductorMenuItem(conductorRowOf(sid), CLOSE_TITLES.archive);
    expect(closeSession.mock.calls).toEqual([
      [{ projectName: '.conduct', worktreeName: null, sessionId: 'D', instanceId: null, status: null, persistent: false, preview: 'Disk', synthetic: false }],
      [{ projectName: '.conduct', worktreeName: null, sessionId: 'A', instanceId: 'i-A', status: 'exited', persistent: false, preview: 'Alpha', synthetic: true }],
      [{ projectName: '.conduct', worktreeName: null, sessionId: 'B', instanceId: 'i-B', status: 'crashed', persistent: true, preview: 'plan the work', synthetic: false }],
    ]);
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it('the archive item reads the freshest conductor after a re-render, on the same menu trigger', async () => {
    // Invariant: the menu trigger survives a re-render and the archive closes with the conductor as it is at pick time.
    sidebarStore.set({ openInactive: ['other'] });
    seed({ conductSessions: [{ sessionId: 'A', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    const before = conductorMenuTrigger(conductorRowOf('A'));
    act(() => appStore.set({ conductSessions: [{ sessionId: 'A', title: 'Renamed', lastActivity: 1 }] }));
    expect(conductorMenuTrigger(conductorRowOf('A')) === before).toBe(true);
    await pickConductorMenuItem(conductorRowOf('A'), CLOSE_TITLES.archive);
    expect(closeSession.mock.calls.map(([a]) => [a.sessionId, a.preview])).toEqual([['A', 'Renamed']]);
  });

  it('a conductor that dies gains the archive item under Inactive, and the archive refresh leaves the empty state', async () => {
    // Invariant: death moves the conductor under Inactive with an archive item; once the archive's refresh lands, nothing is left.
    sidebarStore.set({ openInactive: ['other'] });
    seed({ instances: [conductor('A', { title: 'Alpha' })] });
    renderSidebar();
    await settle();
    expect(closeItems(await menuOf('A'))).toEqual([]);
    act(() => appStore.set({ instances: [conductor('A', { title: 'Alpha', status: 'exited' })] }));
    expect(inactiveSids()).toEqual(['A']);
    await pickConductorMenuItem(conductorRowOf('A'), CLOSE_TITLES.archive);
    expect(closeSession.mock.calls.map(([a]) => a.sessionId)).toEqual(['A']);
    act(() => appStore.set({ instances: [], conductSessions: [] }));
    expect(el('[data-conductor]')).toBeNull();
    expect(el('[data-conductors-empty]')).not.toBeNull();
  });
});

describe('the session ⋮ on a worker row', () => {
  /** A's tree: live normal workers in the main checkout and a worktree, and a persistent one. */
  const workers = () => ({
    projects: [proj('proj', { worktrees: [wt('wt1')] })],
    instances: [
      conductor('A', { persistent: true }),
      worker('t', 'A', 'proj', null, { firstPrompt: 'do the work', createdAt: 3 }),
      worker('tw', 'A', 'proj', 'wt1', { firstPrompt: 'do more', createdAt: 2 }),
      worker('n', 'A', 'proj', null, { persistent: true, createdAt: 1 }),
    ],
  });
  const sessionMenuOf = (row: HTMLElement) => rowMenuLabels(row, 'Session menu');

  it('a live normal worker row\'s ⋮ holds Make persistent then its archive, a persistent worker\'s only Stop, and no row has an inline ↑ or ×', async () => {
    // Invariant: every worker row action lives in its one ⋮, the same menu as the Projects lens: Make persistent for a
    // live normal worker wherever it runs, then the close action closeActionOf names.
    seed(workers());
    renderSidebar();
    await settle();
    const tree = expand('A');
    for (const sid of ['t', 'tw']) {
      expect(await sessionMenuOf(treeRowOf(tree, sid)!), sid).toEqual([PERSIST, CLOSE_TITLES.archive]);
      expect(persistOf(treeRowOf(tree, sid)!), sid).toEqual([]);
      expect(closeOf(treeRowOf(tree, sid)!), sid).toEqual([]);
    }
    expect(await sessionMenuOf(treeRowOf(tree, 'n')!)).toEqual([CLOSE_TITLES.stop]);
  });

  it('an exited or crashed normal worker keeps its tree row, its ⋮ holding only the archive', async () => {
    // Invariant: only a live normal worker can be made persistent; a dead one still lists, and archives.
    seed({
      projects: [proj('proj')],
      instances: [
        conductor('A', { persistent: true }),
        worker('t', 'A', 'proj', null, {}),
        worker('xe', 'A', 'proj', null, { status: 'exited' }),
        worker('xc', 'A', 'proj', null, { status: 'crashed' }),
      ],
    });
    renderSidebar();
    await settle();
    const tree = expand('A');
    expect(await sessionMenuOf(treeRowOf(tree, 't')!)).toContain(PERSIST);
    for (const sid of ['xe', 'xc']) {
      expect(treeRowOf(tree, sid), sid).not.toBeNull();
      expect(await sessionMenuOf(treeRowOf(tree, sid)!), sid).toEqual([CLOSE_TITLES.archive]);
    }
  });

  it("a worker's Make persistent persists it through persistSession with its project, instance id and label, in the main checkout and in a worktree, and never selects or resumes", async () => {
    // Invariant: each item sends its own worker's project, instance and shown label, and the pick stops at the menu.
    seed(workers());
    renderSidebar();
    await settle();
    const tree = expand('A');
    await pickRowMenuItem(treeRowOf(tree, 'tw')!, 'Session menu', PERSIST);
    await pickRowMenuItem(treeRowOf(treeOf('A')!, 't')!, 'Session menu', PERSIST);
    expect(persistSession.mock.calls).toEqual([
      [{ projectName: 'proj', instanceId: 'i-tw', preview: 'do more' }],
      [{ projectName: 'proj', instanceId: 'i-t', preview: 'do the work' }],
    ]);
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it("a worker's close item closes it with its row facts, and never selects or resumes", async () => {
    // Invariant: the worker ⋮'s close routes through closeSession with the worker's own place and instance.
    seed(workers());
    renderSidebar();
    await settle();
    await pickRowMenuItem(treeRowOf(expand('A'), 'tw')!, 'Session menu', CLOSE_TITLES.archive);
    expect(closeSession.mock.calls.map(([a]) => [a.projectName, a.worktreeName, a.sessionId, a.instanceId])).toEqual([['proj', 'wt1', 'tw', 'i-tw']]);
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it("a worker's Make persistent reads the freshest instance after a re-render", async () => {
    // Invariant: the menu persists the instance the worker has at pick time.
    seed({ projects: [proj('proj')], instances: [conductor('A', { persistent: true }), worker('t', 'A', 'proj')] });
    renderSidebar();
    await settle();
    expand('A');
    act(() => appStore.set({ instances: [conductor('A', { persistent: true }), worker('t', 'A', 'proj', null, { id: 'i-t2' })] }));
    await pickRowMenuItem(treeRowOf(treeOf('A')!, 't')!, 'Session menu', PERSIST);
    expect(persistSession.mock.calls.map(([a]) => a.instanceId)).toEqual(['i-t2']);
  });

  it('making a worker persistent or its dying drops Make persistent in place, and the worker stays in the tree', async () => {
    // Invariant: the live persistent flag and liveness alone decide the item; the row survives either flip.
    seed({ projects: [proj('proj')], instances: [conductor('A', { persistent: true }), worker('t', 'A', 'proj')] });
    renderSidebar();
    await settle();
    const row = treeRowOf(expand('A'), 't')!;
    expect(await sessionMenuOf(row)).toContain(PERSIST);
    act(() => appStore.set({ instances: [conductor('A', { persistent: true }), worker('t', 'A', 'proj', null, { persistent: true })] }));
    expect(treeRowOf(treeOf('A')!, 't') === row).toBe(true);
    expect(await sessionMenuOf(row)).toEqual([CLOSE_TITLES.stop]);
    act(() => appStore.set({ instances: [conductor('A', { persistent: true }), worker('t', 'A', 'proj', null, { status: 'exited' })] }));
    expect(treeRowOf(treeOf('A')!, 't') === row).toBe(true);
    expect(await sessionMenuOf(row)).toEqual([CLOSE_TITLES.archive]);
  });
});

describe('Make persistent on a conductor row, in its menu', () => {
  it('a live normal conductor menu has one Make persistent and no close item, no inline ↑, and the row keeps its unread pill', async () => {
    // Invariant: a live normal conductor's menu offers exactly one Make persistent and no close, with or without unread turns; the row has no inline ↑.
    seed({ instances: [conductor('A'), conductor('U', { turnEndSeq: 3 })] });
    renderSidebar();
    await settle();
    for (const sid of ['A', 'U']) {
      const items = await menuOf(sid);
      expect(items.filter((l) => l === PERSIST), sid).toEqual([PERSIST]);
      expect(closeItems(items), sid).toEqual([]);
      expect(persistOf(conductorRowOf(sid)), sid).toEqual([]);
    }
    expect(unreadOf(conductorRowOf('A'))).toBeNull();
    expect(unreadOf(conductorRowOf('U'))?.textContent).toBe('3');
  });

  it('no Make persistent for a live persistent, exited, crashed or disk-only conductor, and only the not-live ones offer the archive', async () => {
    // Invariant: Make persistent needs live and normal together; a close item appears exactly for the conductors that are not live.
    sidebarStore.set({ openInactive: ['other'] });
    seed({
      conductSessions: [{ sessionId: 'D', lastActivity: 1 }],
      instances: [conductor('T'), conductor('P', { persistent: true }), conductor('E', { status: 'exited' }), conductor('C', { status: 'crashed' })],
    });
    renderSidebar();
    await settle();
    expect((await menuOf('T')).includes(PERSIST)).toBe(true);
    for (const sid of ['P', 'E', 'C', 'D']) expect((await menuOf(sid)).includes(PERSIST), sid).toBe(false);
    expect(closeItems(await menuOf('P'))).toEqual([]);
    for (const sid of ['E', 'C', 'D']) expect(closeItems(await menuOf(sid)), sid).toEqual([CLOSE_TITLES.archive]);
  });

  it('Make persistent follows liveness, not kind: of two normal conductors only the live one offers it, and the dead one archives instead', async () => {
    // Invariant: a normal conductor whose instance exited is not live, so its menu has no Make persistent and its close is the archive.
    sidebarStore.set({ openInactive: ['other'] });
    seed({ instances: [conductor('L', {}), conductor('X', { status: 'exited' })] });
    renderSidebar();
    await settle();
    expect((await menuOf('L')).includes(PERSIST)).toBe(true);
    const dead = await menuOf('X');
    expect(dead.includes(PERSIST)).toBe(false);
    expect(closeItems(dead)).toEqual([CLOSE_TITLES.archive]);
  });

  it("Make persistent persists a conductor through persistSession with its instance id and shown label, titled or untitled, and never selects or resumes", async () => {
    // Invariant: the item sends .conduct, the conductor's instance and the label the row renders: its title, else its normalised first prompt.
    seed({ instances: [conductor('A', { title: 'Alpha' }), conductor('B', { firstPrompt: 'plan   the\nwork' })] });
    renderSidebar();
    await settle();
    expect(conductorRowOf('B').textContent).toContain('plan the work');
    await pickConductorMenuItem(conductorRowOf('B'), PERSIST);
    await pickConductorMenuItem(conductorRowOf('A'), PERSIST);
    expect(persistSession.mock.calls).toEqual([
      [{ projectName: '.conduct', instanceId: 'i-B', preview: 'plan the work' }],
      [{ projectName: '.conduct', instanceId: 'i-A', preview: 'Alpha' }],
    ]);
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it('Make persistent reads the freshest instance after a re-render, on the same menu trigger', async () => {
    // Invariant: the menu trigger survives a re-render and persists the conductor's instance and label at pick time.
    seed({ instances: [conductor('A')] });
    renderSidebar();
    await settle();
    const before = conductorMenuTrigger(conductorRowOf('A'));
    act(() => appStore.set({ instances: [conductor('A', { id: 'i-A2', title: 'Renamed' })] }));
    expect(conductorMenuTrigger(conductorRowOf('A')) === before).toBe(true);
    await pickConductorMenuItem(conductorRowOf('A'), PERSIST);
    expect(persistSession.mock.calls).toEqual([[{ projectName: '.conduct', instanceId: 'i-A2', preview: 'Renamed' }]]);
  });

  it('making a conductor persistent drops Make persistent in place, and a later disk row for it adds no second row', async () => {
    // Invariant: the conductor row survives the persist and the disk row's arrival, stays live, and never gains a close item.
    seed({ instances: [conductor('A', { title: 'Alpha' })] });
    renderSidebar();
    await settle();
    const row = conductorRowOf('A');
    expect((await menuOf('A')).includes(PERSIST)).toBe(true);
    act(() => appStore.set({ instances: [conductor('A', { title: 'Alpha', persistent: true })] }));
    expect(conductorRowOf('A') === row).toBe(true);
    expect((await menuOf('A')).includes(PERSIST)).toBe(false);
    act(() => appStore.set({ conductSessions: [{ sessionId: 'A', lastActivity: 1 }] }));
    expect(document.querySelectorAll('[data-conductor="A"]').length).toBe(1);
    expect(conductorRowOf('A') === row).toBe(true);
    expect(inactiveGroup()).toBeNull();
    expect(closeItems(await menuOf('A'))).toEqual([]);
  });

  it('a normal conductor dying loses Make persistent as it moves to Inactive', async () => {
    // Invariant: an exited normal conductor sits under Inactive with the archive item and no Make persistent.
    sidebarStore.set({ openInactive: ['other'] });
    seed({ instances: [conductor('A')] });
    renderSidebar();
    await settle();
    expect((await menuOf('A')).includes(PERSIST)).toBe(true);
    act(() => appStore.set({ instances: [conductor('A', { status: 'exited' })] }));
    expect(inactiveSids()).toEqual(['A']);
    const items = await menuOf('A');
    expect(items.includes(PERSIST)).toBe(false);
    expect(closeItems(items)).toEqual([CLOSE_TITLES.archive]);
  });
});
