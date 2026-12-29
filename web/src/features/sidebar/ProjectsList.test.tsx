import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { formatAutoResumeTime } from '@shared/usage';
import { settle } from '@/test/settle';
import { pickRowMenuItem, rowMenuLabels } from '@/test/rowMenu';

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
const { sidebarStore, invalidateSessions, agoTick } = await import('./state');
const { closeDialog, dialogStore } = await import('@/features/dialogs/api');
const { viewStore } = await import('@/features/views/api');

const inst = (o: Record<string, any>): any => ({ id: `i-${o.sessionId}`, status: 'idle', mode: 'plan', ...o });

function seed(over: Partial<ReturnType<typeof appStore.get>> = {}) {
  appStore.set({
    connection: 'open', everDropped: false, activeId: null, sidebarStatus: null,
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [],
    ...over,
  });
}

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);
const proj = (name: string, over: Record<string, any> = {}): any => ({
  name, path: `/p/${name}`, workspace: null, system: 'local', remoteId: null, isGitRepo: false, worktrees: [],
  sessions: { count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 }, ...over,
}) as any;
const wt = (name: string, over: Record<string, any> = {}): any => ({
  worktreeName: name, branch: `cc/${name}`, baseBranch: 'main', baseSha: 'deadbeef0000', sessions: { count: 0, lastActivity: 0 }, ...over,
});
const disk = (sessionId: string, firstPrompt: string, over: Record<string, any> = {}) => ({ sessionId, firstPrompt, lastActivity: 1, ...over });
/** Disk rows per place: `''` is the main checkout, otherwise the worktree name. */
const byPlace = (rows: Record<string, any[]>) =>
  loadSessions.mockImplementation(async (_project: string, worktree: string | null) => rows[worktree ?? ''] ?? []);

const el = (sel: string) => document.querySelector(sel) as HTMLElement;
const rowOf = (sid: string) => el(`[data-session-row="${sid}"] > [data-row]`);
const labelOf = (sid: string) => rowOf(sid).querySelector('span.truncate') as HTMLElement;
const dotOf = (sid: string) => rowOf(sid).querySelector('[data-dot]') as HTMLElement;
/** The place (`placeKeyOf`) a session row lists under. */
const placeOf = (sid: string) => el(`[data-session-row="${sid}"]`).getAttribute('data-place');
/** A project row's chevron, and a worktree row's (by place key). */
const projectChev = (name: string) => el(`[data-project-list] [data-project-row="${name}"] > [data-chevron]`);
const worktreeChev = (key: string) => el(`[data-worktree="${key}"] > [data-worktree-row] > [data-chevron]`);
/** A project or worktree row's roll-up. */
const rollupOf = (row: HTMLElement) => row.querySelector('[data-rollup]') as HTMLElement | null;
const otherToggle = () => el('section[data-workspace=""] > [data-workspace-band] > button[aria-expanded]');
const OTHER_KEY = 'code-conductor:other-projects-collapsed';
const wsHeader = (name: string) => el(`section[data-workspace="${name}"] button[aria-expanded]`);
/** A session row's ⋮ item names. */
const sessionMenuOf = (sid: string) => rowMenuLabels(rowOf(sid), 'Session menu');
const PERSIST = 'Make persistent';
const STOP = 'Stop session';
const ARCHIVE = 'Archive session';
/** A place's session rows, in order. */
const items = (key: string) => [...document.querySelectorAll(`[data-session-row][data-place="${key}"]`)].map((r) => r.getAttribute('data-session-row'));
/** A project's children in order: session rows by id, worktree rows by name, notes by text. */
const kidsOf = (name: string) => [...el(`[data-project="${name}"] > ul`).children].map((li) => {
  const c = li.lastElementChild as HTMLElement;
  return c.getAttribute('data-session-row') ?? c.querySelector('[data-worktree-row]')?.getAttribute('data-worktree-row') ?? c.textContent;
});

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  closeSession.mockReset();
  resumeSession.mockReset();
  removeWorktree.mockReset();
  persistSession.mockReset();
  loadSessions.mockReset().mockResolvedValue([]);
  invalidateSessions();
  sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedWorktrees: [], expandedWorkspaces: [], otherProjectsCollapsed: false, expandedConductors: [], openInactive: [], filter: '' });
  uiStore.set({ lens: 'projects' });
  seed();
  closeDialog('workspace');
  viewStore.set({ review: null, commits: null });
  location.hash = '';
});

describe('known facts that could not be refreshed', () => {
  it('says so on the row, with the reason, beside the facts it still shows', () => {
    // Invariant: a row whose git facts are older than the last attempt says so and why; no other row does.
    const facts = { isGitRepo: true, mergeStatus: { ahead: 0, behind: 2, upstream: 'origin/main' } };
    seed({ projects: [proj('stale', { ...facts, notRefreshed: 'box did not answer' }), proj('current', { ...facts, notRefreshed: null })] });
    renderSidebar();
    const row = (name: string) => within(el(`[data-project-list] [data-project-row="${name}"]`));
    expect(row('stale').getByTitle('box did not answer').textContent).toBe('not refreshed');
    expect(row('stale').getByText('↓2')).toBeTruthy();
    expect(row('current').queryByText('not refreshed')).toBeNull();
  });
});

describe('an empty project list', () => {
  it('says it is loading until a first list has landed, and "No projects yet" only once one landed empty', () => {
    // Invariant: the sidebar never claims there are no projects before the server said so.
    seed({ projectsLoaded: false });
    renderSidebar();
    expect(screen.queryByText('No projects yet')).toBeNull();
    expect(screen.getByRole('status', { name: 'Loading projects' })).toBeTruthy();
    act(() => appStore.set({ projectsLoaded: true }));
    expect(screen.getByText('No projects yet')).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading projects' })).toBeNull();
  });
});

describe('Projects tree', () => {
  it('a live session row opens its instance with a gesture; a disk-only row resumes in its own place, main checkout or worktree', async () => {
    // Invariant: a live row selects its instance as a user gesture; a disk-only row resumes with its own place's project and worktree.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    byPlace({ '': [disk('sid-live', 'live'), disk('sid-old', 'old')], wt: [disk('wt-old', 'in worktree')] });
    seed({
      projects: [proj('demo', { sessions: { count: 2, archivedCount: 0, handCount: 2, lastActivity: 1 }, worktrees: [wt('wt', { sessions: { count: 1, lastActivity: 1 } })] })],
      instances: [inst({ sessionId: 'sid-live', project: 'demo' })],
    });
    renderSidebar();
    await screen.findByText('in worktree');
    await screen.findByText('old');
    fireEvent.click(rowOf('sid-live'));
    expect(selectInstance).toHaveBeenCalledTimes(1);
    expect(selectInstance).toHaveBeenCalledWith('i-sid-live', { userGesture: true });
    expect(resumeSession).not.toHaveBeenCalled();
    fireEvent.click(rowOf('sid-old'));
    expect(resumeSession).toHaveBeenCalledWith({ projectName: 'demo', worktreeName: null, sessionId: 'sid-old' });
    fireEvent.click(rowOf('wt-old'));
    expect(resumeSession).toHaveBeenCalledWith({ projectName: 'demo', worktreeName: 'wt', sessionId: 'wt-old' });
    expect(selectInstance).toHaveBeenCalledTimes(1);
  });

  it('a worktree has its own Sessions list, and the main checkout list never shows the worktree sessions', async () => {
    // Invariant: each place lists only its own sessions, live and on disk.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    byPlace({ '': [disk('root-sid', 'at root')], wt: [disk('wt-sid', 'in worktree')] });
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 }, worktrees: [wt('wt', { sessions: { count: 1, lastActivity: 1 } })] })],
      instances: [
        inst({ sessionId: 'root-sid', project: 'demo' }),
        inst({ sessionId: 'wt-sid', project: 'demo', status: 'turn', worktree: { worktreeName: 'wt' } }),
      ],
    });
    renderSidebar();
    await screen.findByText('in worktree');
    await screen.findByText('at root');
    expect(items('demo')).toEqual(['root-sid']);
    expect(placeOf('wt-sid')).toBe('demo:wt');
    expect(items('demo:wt')).toEqual(['wt-sid']);
    expect(loadSessions).toHaveBeenCalledWith('demo', null);
    expect(loadSessions).toHaveBeenCalledWith('demo', 'wt');
  });

  it('the dot names an idle wait: a held wake reads waiting on a worker and beats a background job, a job alone names the job, and both clear when consumed', async () => {
    // Invariant: the dot's name follows the wait flags both ways (the wake wins) while its run-state stays idle, and a wait never sticks.
    const four = (wake: boolean) => [
      inst({ sessionId: 'sid-wait', project: 'demo', awaitingWake: wake, waitingOnJob: false }),
      inst({ sessionId: 'sid-job', project: 'demo', awaitingWake: false, waitingOnJob: wake }),
      inst({ sessionId: 'sid-both', project: 'demo', awaitingWake: wake, waitingOnJob: wake }),
      inst({ sessionId: 'sid-done', project: 'demo', awaitingWake: false, waitingOnJob: false }),
    ];
    seed({ projects: [proj('demo')], instances: four(true) });
    renderSidebar();
    await settle();
    expect(dotOf('sid-wait').title).toBe('idle — waiting on a worker');
    expect(dotOf('sid-both').title).toBe('idle — waiting on a worker');
    expect(dotOf('sid-job').title).toBe('idle — waiting on a background job');
    expect(dotOf('sid-done').title).toBe('idle');
    for (const sid of ['sid-wait', 'sid-job', 'sid-both', 'sid-done']) expect(dotOf(sid).getAttribute('data-dot')).toBe('idle');
    act(() => appStore.set({ instances: four(false) }));
    await settle();
    for (const sid of ['sid-wait', 'sid-job', 'sid-both', 'sid-done']) {
      expect(dotOf(sid).title).toBe('idle');
    }
  });

  it('a live instance waiting on a job merges onto its disk row, which shows the awaiting dot', async () => {
    // Invariant: the merge copies waitingOnJob onto the disk row.
    loadSessions.mockResolvedValue([{ sessionId: 'sid-job', firstPrompt: 'ran a turn', lastActivity: Date.now() - 60_000 }]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [inst({ sessionId: 'sid-job', project: 'demo', waitingOnJob: true })],
    });
    renderSidebar();
    await screen.findByText('ran a turn');
    expect(items('demo')).toEqual(['sid-job']);
    expect(labelOf('sid-job').textContent).toBe('ran a turn');
    expect(dotOf('sid-job').title).toBe('idle — waiting on a background job');
  });

  it('a live instance waiting on a background program merges onto its disk row, which names the program', async () => {
    // Invariant: the merge copies the program wait onto the disk row.
    loadSessions.mockResolvedValue([{ sessionId: 'sid-run', firstPrompt: 'ran a turn', lastActivity: Date.now() - 60_000 }]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [inst({ sessionId: 'sid-run', project: 'demo', awaitingWake: true, backgroundRuns: [{ runId: 'run-1', title: 'Nightly digest', startedAt: 1, timeoutMs: 60_000, state: 'running' }] })],
    });
    renderSidebar();
    await screen.findByText('ran a turn');
    expect(dotOf('sid-run').title).toBe('idle — waiting on a program');
  });

  it('a synthetic (new session) row takes the real first prompt once its turn ends; a turn starting refetches nothing', async () => {
    // Invariant: leaving a non-idle status for idle refetches the place's list; entering a turn does not.
    let calls = 0;
    loadSessions.mockImplementation(async () => (calls++ === 0 ? [] : [{ sessionId: 'sid-fresh', firstPrompt: 'hello world', lastActivity: Date.now() }]));
    const at = (status: string) => [inst({ sessionId: 'sid-fresh', project: 'demo', status })];
    seed({ projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })], instances: at('spawning') });
    renderSidebar();
    await settle();
    expect(labelOf('sid-fresh').textContent).toBe('(new session)');
    expect(loadSessions).toHaveBeenCalledTimes(1);
    act(() => appStore.set({ instances: at('idle') }));
    await waitFor(() => expect(labelOf('sid-fresh').textContent).toBe('hello world'));
    expect(loadSessions).toHaveBeenCalledTimes(2);
    act(() => appStore.set({ instances: at('turn') }));
    await settle();
    expect(loadSessions).toHaveBeenCalledTimes(2);
    act(() => appStore.set({ instances: at('idle') }));
    await settle();
    expect(loadSessions).toHaveBeenCalledTimes(3);
  });

  it('a worktree session ending its turn refetches only the worktree list, never the main checkout list', async () => {
    // Invariant: the turn-end refetch is keyed to the instance's own place.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    let wtCalls = 0;
    loadSessions.mockImplementation(async (_project: string, worktree: string | null) => {
      if (worktree === null) return [disk('root-sid', 'root-prompt')];
      return wtCalls++ === 0 ? [] : [{ sessionId: 'wt-sid', firstPrompt: 'fresh-prompt', lastActivity: Date.now() }];
    });
    const callsFor = (w: string | null) => loadSessions.mock.calls.filter((c) => c[1] === w).length;
    const at = (status: string) => [inst({ sessionId: 'wt-sid', project: 'demo', status, worktree: { worktreeName: 'wt' } })];
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 }, worktrees: [wt('wt', { sessions: { count: 1, lastActivity: 1 } })] })],
      instances: at('turn'),
    });
    renderSidebar();
    await screen.findByText('root-prompt');
    await settle();
    const main = callsFor(null);
    const inWt = callsFor('wt');
    act(() => appStore.set({ instances: at('idle') }));
    await waitFor(() => expect(labelOf('wt-sid').textContent).toBe('fresh-prompt'));
    expect(callsFor(null)).toBe(main);
    expect(callsFor('wt')).toBe(inWt + 1);
  });

  it('a session row pills turnEndSeq minus viewedSeq, a live instance beats its disk row, and viewing clears the pill', async () => {
    // Invariant: unread = turnEndSeq − viewedSeq, a live instance's marks win over its disk row's, and viewing clears the pill.
    loadSessions.mockResolvedValue([
      disk('sid-a', 'a', { turnEndSeq: 3, viewedSeq: 1 }),
      disk('sid-b', 'b', { turnEndSeq: 1, viewedSeq: 1 }),
      disk('sid-c', 'c', { turnEndSeq: 5, viewedSeq: 3 }),
    ]);
    const live = (bViewed: number) => [
      inst({ sessionId: 'sid-a', project: 'demo', turnEndSeq: 1, viewedSeq: 1 }),
      inst({ sessionId: 'sid-b', project: 'demo', turnEndSeq: 4, viewedSeq: bViewed }),
    ];
    seed({ projects: [proj('demo', { sessions: { count: 3, archivedCount: 0, handCount: 3, lastActivity: 1 } })], instances: live(1) });
    renderSidebar();
    await screen.findByText('c');
    expect(rowOf('sid-b').querySelector('[data-unread]')?.textContent).toBe('3');
    expect(rowOf('sid-a').querySelector('[data-unread]')).toBeNull();
    expect(rowOf('sid-c').querySelector('[data-unread]')?.textContent).toBe('2');
    act(() => appStore.set({ instances: live(4) }));
    expect(rowOf('sid-b').querySelector('[data-unread]')).toBeNull();
  });

  it('a paused live session row in the Projects lens carries no auto-resume badge', async () => {
    // Invariant: the paused instance's auto-resume badge is shown by the strip and never by its Projects-lens session row.
    const T = 1_900_000_000;
    loadSessions.mockResolvedValue([disk('sid-p', 'paused')]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [inst({ sessionId: 'sid-p', project: 'demo', autoResumeAt: T, queuedCount: 1 })],
    });
    renderSidebar();
    await settle();
    expect(dotOf('sid-p').getAttribute('data-dot')).toBe('idle');
    const clock = formatAutoResumeTime(T)!.replace(/^resumes at /, '');
    // Invariant: the badge is found by its tooltip, which leads with the full resume time; the strip has one and the project list none.
    const badge = `[title^="${formatAutoResumeTime(T)}"]`;
    const inStrip = el('[data-strip]').querySelector(badge) as HTMLElement;
    expect(inStrip.textContent).toMatch(/^1 ·/);
    expect(inStrip.textContent).toContain(clock);
    expect(el('[data-project-list]').querySelector(badge)).toBeNull();
  });

  it('a project row starts open and a worktree row closed: no worktree session row renders and no worktree list loads until it is opened', async () => {
    // Invariant: the fold defaults the user chose (project open, worktree closed), and a worktree's list loads lazily.
    byPlace({ '': [disk('root', 'at root')], wt: [disk('w1', 'in worktree')] });
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 }, worktrees: [wt('wt', { sessions: { count: 1, lastActivity: 1 } })] })],
    });
    renderSidebar();
    await screen.findByText('at root');
    expect(projectChev('demo').getAttribute('aria-expanded')).toBe('true');
    expect(worktreeChev('demo:wt').getAttribute('aria-expanded')).toBe('false');
    expect(el('[data-worktree-row="wt"]'), 'positive control: the worktree row itself shows').not.toBeNull();
    expect(items('demo:wt')).toEqual([]);
    expect(loadSessions.mock.calls.filter(([, w]) => w === 'wt')).toEqual([]);
    fireEvent.click(worktreeChev('demo:wt'));
    await screen.findByText('in worktree');
    expect(worktreeChev('demo:wt').getAttribute('aria-expanded')).toBe('true');
    expect(items('demo:wt')).toEqual(['w1']);
    expect(sidebarStore.get().expandedWorktrees).toEqual(['demo:wt']);
  });

  it('closing a project hides its direct sessions and its worktrees, in place and across re-renders, and records it', async () => {
    // Invariant: a project row's chevron folds every child, its own row stays, and the user's close survives re-renders.
    const sessions = { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 };
    loadSessions.mockResolvedValue([disk('s', 'one row')]);
    seed({ projects: [proj('p', { sessions, worktrees: [wt('x')] })] });
    renderSidebar();
    await screen.findByText('one row');
    const chev = projectChev('p');
    expect(chev.getAttribute('aria-label')).toBe('Sessions and worktrees');
    expect(kidsOf('p')).toEqual(['s', 'x']);
    fireEvent.click(chev);
    expect(chev.getAttribute('aria-expanded')).toBe('false');
    expect(projectChev('p') === chev).toBe(true);
    expect(el('[data-session-row="s"]')).toBeNull();
    expect(el('[data-worktree-row="x"]')).toBeNull();
    expect(sidebarStore.get().collapsedProjects).toEqual(['p']);
    act(() => appStore.set({ projects: [proj('p', { sessions, worktrees: [wt('x')] })] }));
    expect(projectChev('p').getAttribute('aria-expanded')).toBe('false');
    expect(el('[data-session-row="s"]')).toBeNull();
  });

  it('a closed project requests no list', async () => {
    // Invariant: a project closed from the start never loads its main-checkout sessions.
    sidebarStore.set({ collapsedProjects: ['p'] });
    seed({ projects: [proj('p', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })] });
    renderSidebar();
    await settle();
    expect(loadSessions.mock.calls.filter(([p]) => p === 'p')).toEqual([]);
    expect(el('[data-project-row="p"]'), 'positive control: the row itself shows').not.toBeNull();
  });

  it('every project row carries a chevron and a slot: commit history for a git repo, a static folder otherwise', () => {
    // Invariant: one row grammar: each project row folds, and its slot holds the commit-history button or a plain folder.
    const sessions = { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 };
    sidebarStore.set({ expandedWorkspaces: ['W'], openedProjects: ['none'] });
    seed({
      workspaces: ['W'],
      projects: [
        proj('with', { workspace: 'W', sessions, isGitRepo: true }),
        proj('none', { workspace: 'W' }),
        proj('wtonly', { workspace: 'W', worktrees: [wt('x')] }),
        proj('loose', { sessions }),
      ],
    });
    renderSidebar();
    const rows = [...document.querySelectorAll('[data-project-row]')] as HTMLElement[];
    expect(rows.length).toBe(4);
    for (const r of rows) {
      const name = r.getAttribute('data-project-row')!;
      expect(projectChev(name)?.getAttribute('aria-expanded'), name).toBe('true');
      const slot = r.querySelector('[data-lead]') as HTMLElement;
      if (name === 'with') expect(within(slot).getByRole('button', { name: 'Commit history' })).toBeTruthy();
      else expect(slot.querySelector('button') === null && slot.querySelector('svg') !== null, name).toBe(true);
    }
  });

  it("a project row's roll-up counts its places' sessions and only their running dots, and a worktree row its own place's", async () => {
    // Invariant: the roll-up reads `N · R running · W waiting` with zero parts left out, R counting running dots, never
    // live ones; a project's sums its main checkout and its listed worktrees, a worktree's is its own place's.
    seed({
      projects: [proj('demo', {
        sessions: { count: 3, archivedCount: 0, handCount: 3, lastActivity: 1 },
        // One on disk, plus the live asking session its unloaded list does not know yet.
        worktrees: [wt('wt', { sessions: { count: 1, lastActivity: 1 } })],
      })],
      instances: [
        inst({ sessionId: 'run', project: 'demo', status: 'turn' }),
        inst({ sessionId: 'idle', project: 'demo' }),
        inst({ sessionId: 'ask', project: 'demo', worktree: { worktreeName: 'wt' }, awaitingUser: 'plan' }),
      ],
    });
    loadSessions.mockResolvedValue([disk('run', 'r'), disk('idle', 'i'), disk('old', 'o')]);
    renderSidebar();
    await settle();
    expect(rollupOf(el('[data-project-row="demo"]'))!.textContent).toBe('5 · 1 running · 1 waiting');
    expect(rollupOf(el('[data-project-row="demo"]'))!.title).toBe('5 sessions: 1 running, 1 waiting, 3 idle');
    expect(rollupOf(el('[data-worktree-row="wt"]'))!.textContent).toBe('2 · 1 waiting');
  });

  it('a project with no session and no running dot has no roll-up', () => {
    // Invariant: a roll-up whose parts are all zero renders nothing.
    seed({ projects: [proj('p')] });
    renderSidebar();
    expect(el('[data-project-row="p"]'), 'positive control: the row shows').not.toBeNull();
    expect(rollupOf(el('[data-project-row="p"]'))).toBeNull();
  });

  it("a failed main-checkout load is one note inside its own project's item, its full message on hover", async () => {
    // Invariant: an error hangs under its own project, as one truncated row, never under the next project.
    loadSessions.mockImplementation(async (project: string) => {
      if (project === 'broken') throw new Error('ssh cannot reach host');
      return [disk('fine', 'a fine row')];
    });
    const sessions = { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 };
    seed({ projects: [proj('broken', { sessions }), proj('next', { sessions })] });
    renderSidebar();
    await screen.findByText('a fine row');
    const notes = [...document.querySelectorAll('[data-note="error"]')] as HTMLElement[];
    expect(notes.length).toBe(1);
    expect(notes[0].closest('[data-project]')!.getAttribute('data-project')).toBe('broken');
    expect(notes[0].querySelector('[data-text]')!.getAttribute('title')).toBe("Couldn't load sessions: ssh cannot reach host");
    expect(el('[data-project="next"]').querySelector('[data-note]')).toBeNull();
  });

  it('an opened project with no sessions and no worktrees shows the empty hint', () => {
    // Invariant: the empty hint renders without the caret slot.
    sidebarStore.set({ openedProjects: ['p'] });
    seed({ projects: [proj('p')] });
    renderSidebar();
    expect(el('[data-project="p"]').textContent).toContain('No sessions yet');
  });

  it('an empty registered workspace shows (0) and, opened, its empty hint', () => {
    // Invariant: a registered workspace with no members renders, with a zero count and its hint.
    seed({ workspaces: ['Lonely'], projects: [proj('alpha')] });
    renderSidebar();
    expect(wsHeader('Lonely').textContent).toBe('Lonely(0)');
    expect(wsHeader('Lonely').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(wsHeader('Lonely'));
    expect(within(el('section[data-workspace="Lonely"]')).getByText('No projects in this workspace · use the pencil to add some')).toBeTruthy();
  });

  it('the workspace pencil opens that workspace editor without toggling the workspace', () => {
    // Invariant: the pencil opens that workspace's editor and never expands it.
    seed({ projects: [proj('a', { workspace: 'Stuff' })] });
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Edit workspace Stuff' }));
    expect(dialogStore.get().workspace).toEqual({ name: 'Stuff' });
    expect(wsHeader('Stuff').getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().expandedWorkspaces).toEqual([]);
  });

  it('the open workspaces are read from storage when the sidebar state loads, and exactly those render open', async () => {
    // Invariant: the initial expansion comes from code-conductor:workspaces-expanded, and only those workspaces render open.
    vi.resetModules();
    localStorage.setItem('code-conductor:workspaces-expanded', JSON.stringify(['Visible']));
    const fresh = await import('./state');
    expect(fresh.sidebarStore.get().expandedWorkspaces).toEqual(['Visible']);
    sidebarStore.set({ expandedWorkspaces: fresh.sidebarStore.get().expandedWorkspaces });
    seed({ projects: [proj('a', { workspace: 'Hidden' }), proj('b', { workspace: 'Visible' })] });
    renderSidebar();
    expect(wsHeader('Visible').getAttribute('aria-expanded')).toBe('true');
    expect(wsHeader('Hidden').getAttribute('aria-expanded')).toBe('false');
  });

  it('one list per place, newest first: normal, persistent and conducted rows interleave by activity, and no group label or divider shows', async () => {
    // Invariant: one list per place, newest first; no `Sessions (`, `Worktrees (`, `Conducted sessions` or `Persistent ·`
    // text and no group label anywhere (rule 7). The title tints still tell the kinds apart.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    seed({
      projects: [proj('demo', { worktrees: [wt('wt')] })],
      instances: [
        inst({ sessionId: 'sid-cond', project: 'demo', conducted: true, persistent: true, firstPrompt: 'Cond one', lastResponseAt: 4000 }),
        inst({ sessionId: 'sid-normal', project: 'demo', firstPrompt: 'Normal', lastResponseAt: 3000 }),
        inst({ sessionId: 'sid-pers', project: 'demo', persistent: true, firstPrompt: 'Kept one', lastResponseAt: 2000 }),
        inst({ sessionId: 'sid-cn', project: 'demo', conducted: true, firstPrompt: 'Cond normal', lastResponseAt: 1000 }),
        inst({ sessionId: 'wt-1', project: 'demo', worktree: { worktreeName: 'wt' }, lastResponseAt: 500 }),
      ],
    });
    renderSidebar();
    await settle();
    expect(items('demo')).toEqual(['sid-cond', 'sid-normal', 'sid-pers', 'sid-cn']);
    expect(kidsOf('demo')).toEqual(['sid-cond', 'sid-normal', 'sid-pers', 'sid-cn', 'wt']);
    expect(items('demo:wt'), 'positive control: the worktree list renders').toEqual(['wt-1']);
    const list = el('[data-project-list]');
    for (const t of ['Sessions (', 'Worktrees (', 'Conducted sessions', 'Persistent ·', 'Conducted ·']) expect(list.textContent, t).not.toContain(t);
    expect(list.querySelector('[data-session-group]')).toBeNull();
    expect(labelOf('sid-normal').className).toContain('text-primary');
    expect(labelOf('sid-cond').className).toContain('text-info');
  });

  it("a conducted worker's row shows its playbook · stage line and names it, whether it lists from disk or only live, running or exited", async () => {
    // Invariant: the stage subline shows in the Projects tab as in the Conductors tab, only where there is a stage: the
    // row's instance's binding, running or exited, overlays a cached disk row (which carries none), and a bare live row
    // keeps its own.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    byPlace({ '': [disk('sid-disk', 'on disk'), disk('sid-plain', 'plain'), disk('sid-gone', 'gone')], wt: [] });
    seed({
      projects: [proj('demo', { worktrees: [wt('wt')], sessions: { count: 3, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [
        inst({ sessionId: 'sid-disk', project: 'demo', conducted: true, playbook: 'freeform', stage: 'freeform', firstPrompt: 'on disk' }),
        inst({ sessionId: 'sid-live', project: 'demo', worktree: { worktreeName: 'wt' }, conducted: true, playbook: 'review', stage: 'checking', firstPrompt: 'live only' }),
        inst({ sessionId: 'sid-plain', project: 'demo', firstPrompt: 'plain' }),
        inst({ sessionId: 'sid-gone', project: 'demo', status: 'exited', conducted: true, playbook: 'review', stage: 'done', firstPrompt: 'gone' }),
      ],
    });
    renderSidebar();
    await settle();
    const stageOf = (sid: string) => rowOf(sid).parentElement!.querySelector('[data-stage]')?.textContent ?? null;
    const nameOf = (sid: string) => rowOf(sid).querySelector('[data-row-open]')!.getAttribute('aria-label') ?? '';
    expect(stageOf('sid-disk')).toBe('freeform');
    expect(nameOf('sid-disk')).toContain(', freeform');
    expect(stageOf('sid-live')).toBe('review · checking');
    expect(nameOf('sid-live')).toContain(', review · checking');
    expect(stageOf('sid-gone'), 'an exited worker keeps its binding').toBe('review · done');
    expect(stageOf('sid-plain'), 'no binding, no line').toBeNull();
  });

  it('a row has no inline ↑ or ×: its ⋮ holds Make persistent (a live normal session only), then the close closeActionOf names', async () => {
    // Invariant: every row action lives in exactly one ⋮: Make persistent exactly on live, not-exited normal rows, first,
    // then Stop for a live persistent session and Archive otherwise.
    loadSessions.mockResolvedValue([disk('sid-disk', 'on disk', {})]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [
        inst({ sessionId: 'sid-normal', project: 'demo', firstPrompt: 'Normal one' }),
        inst({ sessionId: 'sid-dead', project: 'demo', status: 'exited' }),
        inst({ sessionId: 'sid-pers', project: 'demo', persistent: true }),
      ],
    });
    renderSidebar();
    await screen.findByText('on disk');
    for (const sid of ['sid-normal', 'sid-dead', 'sid-pers', 'sid-disk']) {
      for (const name of [PERSIST, STOP, ARCHIVE]) expect(within(rowOf(sid)).queryByRole('button', { name }), `${sid} ${name}`).toBeNull();
    }
    expect(await sessionMenuOf('sid-normal')).toEqual([PERSIST, ARCHIVE]);
    expect(await sessionMenuOf('sid-dead')).toEqual([ARCHIVE]);
    expect(await sessionMenuOf('sid-pers')).toEqual([STOP]);
    expect(await sessionMenuOf('sid-disk')).toEqual([ARCHIVE]);
  });

  it('Make persistent persists that instance, and the close item closes with the row facts, neither selecting', async () => {
    // Invariant: the ⋮'s items act on their own row's instance and place, and a pick never opens the row.
    loadSessions.mockResolvedValue([disk('sid-disk', 'on disk')]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [
        inst({ sessionId: 'sid-p', project: 'demo', persistent: true }),
        inst({ sessionId: 'sid-n', project: 'demo', firstPrompt: 'Normal one' }),
      ],
    });
    renderSidebar();
    await screen.findByText('on disk');
    await pickRowMenuItem(rowOf('sid-n'), 'Session menu', PERSIST);
    expect(persistSession).toHaveBeenCalledWith({ projectName: 'demo', instanceId: 'i-sid-n', preview: 'Normal one' });
    await pickRowMenuItem(rowOf('sid-p'), 'Session menu', STOP);
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenLastCalledWith(expect.objectContaining({
      projectName: 'demo', worktreeName: null, sessionId: 'sid-p', instanceId: 'i-sid-p', status: 'idle', persistent: true,
    }));
    await pickRowMenuItem(rowOf('sid-disk'), 'Session menu', ARCHIVE);
    expect(closeSession).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'sid-disk', instanceId: null, status: null, persistent: false }));
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it('a just-persisted live session overrides its stale on-disk flag', async () => {
    // Invariant: the live persistent flag wins over the disk row's.
    loadSessions.mockResolvedValue([disk('sid-persisted', 'persisted', {})]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [inst({ sessionId: 'sid-persisted', project: 'demo', persistent: true })],
    });
    renderSidebar();
    await screen.findByText('persisted');
    expect(items('demo')).toEqual(['sid-persisted']);
    expect(await sessionMenuOf('sid-persisted')).toEqual([STOP]);
  });

  it('the 15s tick re-renders a row\'s ago label without new data', async () => {
    // Invariant: the ago tick alone recomputes the label, from its stored timestamp, in place.
    let now = 1_000_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      loadSessions.mockResolvedValue([disk('sid-x', 'ticking', { lastActivity: now - 2_000 })]);
      seed({ projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: now - 2_000 } })] });
      renderSidebar();
      await settle();
      const ago = rowOf('sid-x').querySelector('[data-ago]') as HTMLElement;
      expect(ago.textContent).toBe('2s ago');
      now += 63_000;
      act(() => agoTick.bump());
      expect(ago.textContent).toBe('1m ago');
      expect(rowOf('sid-x').querySelector('[data-ago]') === ago).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a live session whose disk row carries its public id renders one merged row, titled by that id', async () => {
    // Invariant: a live instance merges onto the disk row with the same public id, never adding a synthetic second row.
    loadSessions.mockResolvedValue([{ sessionId: 'a1b2c3d4', firstPrompt: 'do the thing', title: null, conducted: false, persistent: true, archived: false, lastActivity: 1_000 }]);
    seed({
      projects: [proj('demo', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })],
      instances: [inst({ sessionId: 'a1b2c3d4', project: 'demo', lastResponseAt: 2_000 })],
    });
    renderSidebar();
    await screen.findByText('do the thing');
    expect(items('demo')).toEqual(['a1b2c3d4']);
    expect(rowOf('a1b2c3d4').querySelector<HTMLElement>('[data-row-open]')!.title).toBe('a1b2c3d4');
    expect(labelOf('a1b2c3d4').textContent).toBe('do the thing');
    expect(dotOf('a1b2c3d4').getAttribute('data-dot')).toBe('idle');
  });

  it('a synthetic row dates from the instance lastResponseAt, else its createdAt, and keeps counting across re-renders', async () => {
    // Invariant: a synthetic row's activity is the instance's lastResponseAt ?? createdAt (lastResponseAt wins when both are set), stable across renders, never a per-render now.
    let now = 1_000_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const instances = [
        inst({ sessionId: 'sid-r', project: 'demo', lastResponseAt: now - 5_000 }),
        inst({ sessionId: 'sid-a', project: 'demo', lastResponseAt: null, createdAt: now - 10_000 }),
        inst({ sessionId: 'sid-b', project: 'demo', lastResponseAt: null, createdAt: now - 300_000 }),
        inst({ sessionId: 'sid-both', project: 'demo', lastResponseAt: now - 7_000, createdAt: now - 600_000 }),
      ];
      seed({ projects: [proj('demo')], instances });
      renderSidebar();
      await settle();
      const ago = (sid: string) => (rowOf(sid).querySelector('[data-ago]') as HTMLElement).textContent;
      expect(ago('sid-r')).toBe('5s ago');
      expect(ago('sid-a')).toBe('10s ago');
      expect(ago('sid-b')).toBe('5m ago');
      expect(ago('sid-both')).toBe('7s ago');
      now += 30_000;
      act(() => appStore.set({ instances: instances.map((i) => ({ ...i })) }));
      act(() => appStore.set({ instances: instances.map((i) => ({ ...i })) }));
      expect(ago('sid-r')).toBe('35s ago');
      expect(ago('sid-a')).toBe('40s ago');
      expect(ago('sid-b')).toBe('5m ago');
      expect(ago('sid-both')).toBe('37s ago');
    } finally {
      spy.mockRestore();
    }
  });

  it('an unborn-HEAD project shows the no commits pill beside its ahead/behind pill, and loses it in place on the first commit', () => {
    // Invariant: the pill tracks unbornHead on the same row element, and the ahead/behind pill is independent of it.
    const demo = { isGitRepo: true, mergeStatus: { ahead: 2, behind: 0, upstream: 'origin/main' } };
    seed({ projects: [proj('demo', { ...demo, unbornHead: true })] });
    renderSidebar();
    const row = el('[data-project-row="demo"]');
    expect(within(row).getByText('no commits').getAttribute('title')).toBe('No commits yet — make a first commit to enable worktrees');
    expect(within(row).getByText('↑2')).toBeTruthy();
    act(() => appStore.set({ projects: [proj('demo', { ...demo, unbornHead: false })] }));
    expect(within(row).queryByText('no commits')).toBeNull();
    expect(within(row).getByText('↑2')).toBeTruthy();
    expect(document.querySelector('[data-project-row="demo"]') === row).toBe(true);
  });

  it('a normal repo and a plain directory show no no commits pill', () => {
    // Invariant: only unbornHead shows the pill.
    seed({ projects: [proj('normal', { isGitRepo: true }), proj('plain')] });
    renderSidebar();
    expect(within(el('[data-project-list]')).queryByText('no commits')).toBeNull();
  });

  it('commit history names the project on a project row and the pair on a worktree row', () => {
    // Invariant: a worktree's commit history addresses the (project, worktree) pair; a project's addresses the project alone; the worktree row has no review of its own.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    seed({ projects: [proj('demo', { isGitRepo: true, worktrees: [wt('demo_wt')] })] });
    renderSidebar();
    const wtRow = el('[data-worktree-row="demo_wt"]');
    fireEvent.click(within(wtRow).getByRole('button', { name: 'Commit history' }));
    expect(viewStore.get().commits).toEqual({ project: 'demo', worktree: 'demo_wt' });
    expect(within(wtRow).queryByRole('button', { name: 'Review changes' })).toBeNull();
    fireEvent.click(within(el('[data-project-row="demo"]')).getByRole('button', { name: 'Commit history' }));
    expect(viewStore.get().commits).toEqual({ project: 'demo', worktree: null });
  });

  it('a locked worktree shows the lock marker, which follows the lock across renders', () => {
    // Invariant: the marker follows wt.locked on every render.
    sidebarStore.set({ expandedWorktrees: ['demo:wt'] });
    const at = (over: Record<string, any>) => [proj('demo', { worktrees: [wt('wt-a', over)] })];
    seed({ projects: at({ locked: true }) });
    renderSidebar();
    const row = () => el('[data-worktree-row="wt-a"]');
    expect(within(row()).getByTitle(/^Locked against merging/)).toBeTruthy();
    act(() => appStore.set({ projects: at({}) }));
    expect(within(row()).queryByTitle(/^Locked against merging/)).toBeNull();
    act(() => appStore.set({ projects: at({ locked: true }) }));
    expect(within(row()).getByTitle(/^Locked against merging/)).toBeTruthy();
  });
});

describe('Other projects section', () => {
  const mixed = () => {
    sidebarStore.set({ expandedWorkspaces: ['TTD'] });
    seed({
      projects: [
        proj('recon', { workspace: 'TTD', isGitRepo: true }),
        proj('ttd-linux', { workspace: 'TTD', isGitRepo: true }),
        proj('alpha-member', { workspace: 'AI', isGitRepo: true }),
        proj('binary-ninja'),
        proj('zeta'),
      ],
    });
    renderSidebar();
  };

  it('unassigned projects follow the last workspace in a section of their own, outside every workspace', () => {
    // Invariant: unassigned rows are never nested in a workspace.
    mixed();
    expect(el('section[data-workspace="TTD"]').nextElementSibling?.matches('section[data-workspace=""]')).toBe(true);
    expect(el('[data-project-row="binary-ninja"]').closest('section')?.getAttribute('data-workspace')).toBe('');
    expect(el('section[data-workspace="TTD"]').contains(el('[data-project-row="binary-ninja"]'))).toBe(false);
  });

  it('a workspace header is a band holding its toggle, icon, count and pencil', () => {
    // Invariant: a workspace section opens with its band, which holds the toggle (icon and count inside it) and the pencil; the toggle shows and hides the members and the pencil opens that workspace's editor.
    mixed();
    const band = el('section[data-workspace="TTD"]').firstElementChild as HTMLElement;
    expect(band.getAttribute('data-workspace-band')).toBe('TTD');
    const toggle = band.querySelector(':scope > button[aria-expanded]') as HTMLElement;
    expect(toggle).not.toBeNull();
    expect(toggle.querySelector('[data-workspace-icon]')).not.toBeNull();
    expect(toggle.textContent).toContain('(2)');
    expect(within(band).getByRole('button', { name: 'Edit workspace TTD' })).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-project-row="recon"]')).not.toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-project-row="recon"]')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-project-row="recon"]')).not.toBeNull();
    fireEvent.click(within(band).getByRole('button', { name: 'Edit workspace TTD' }));
    expect(dialogStore.get().workspace).toEqual({ name: 'TTD' });
  });

  it('the Other projects band is drawn once, before the first unassigned project, with the last workspace open or closed', () => {
    // Invariant: the section boundary is one band, drawn once at the start of the unassigned run whatever the last workspace's state, with a caret toggle holding the icon and label, no pencil and no dashed rule.
    mixed();
    const boundary = () => {
      const headers = document.querySelectorAll('[data-unassigned-header]');
      expect(headers.length).toBe(1);
      const header = headers[0] as HTMLElement;
      expect(el('section[data-workspace=""]').firstElementChild === header).toBe(true);
      expect(header.getAttribute('data-workspace-band')).toBe('');
      const toggle = header.querySelector(':scope > button[aria-expanded]') as HTMLElement;
      expect(toggle).not.toBeNull();
      expect(toggle.querySelector('[data-workspace-icon]')).not.toBeNull();
      expect(toggle.textContent).toContain('Other projects');
      expect(within(header).queryByRole('button', { name: /^Edit workspace/ })).toBeNull();
      expect(document.querySelector('[data-section-rule]')).toBeNull();
    };
    boundary();
    fireEvent.click(wsHeader('TTD'));
    expect(wsHeader('TTD').getAttribute('aria-expanded')).toBe('false');
    boundary();
  });

  it('the Other projects band collapses and expands its projects, open by default', () => {
    // Invariant: the band's caret shows and hides exactly the unassigned projects, and the band starts open.
    mixed();
    expect(otherToggle().getAttribute('aria-expanded')).toBe('true');
    expect(el('[data-project-row="binary-ninja"]')).not.toBeNull();
    expect(el('[data-project-row="zeta"]')).not.toBeNull();
    fireEvent.click(otherToggle());
    expect(otherToggle().getAttribute('aria-expanded')).toBe('false');
    expect(el('[data-project-row="binary-ninja"]')).toBeNull();
    expect(el('[data-project-row="zeta"]')).toBeNull();
    expect(el('[data-project-row="recon"]'), 'workspace members are unaffected').not.toBeNull();
    fireEvent.click(otherToggle());
    expect(otherToggle().getAttribute('aria-expanded')).toBe('true');
    expect(el('[data-project-row="zeta"]')).not.toBeNull();
  });

  it('the Other projects collapse persists under its own key and is read back on load', async () => {
    // Invariant: the collapse survives a reload under a key separate from the workspace list, and expanding drops the key.
    localStorage.setItem('code-conductor:workspaces-expanded', JSON.stringify(['TTD']));
    mixed();
    fireEvent.click(otherToggle());
    expect(localStorage.getItem(OTHER_KEY)).toBe('1');
    expect(JSON.parse(localStorage.getItem('code-conductor:workspaces-expanded') ?? 'null')).toEqual(['TTD']);
    vi.resetModules();
    const fresh = await import('./state');
    expect(fresh.sidebarStore.get().otherProjectsCollapsed).toBe(true);
    expect(fresh.sidebarStore.get().expandedWorkspaces).toEqual(['TTD']);
    fireEvent.click(otherToggle());
    expect(localStorage.getItem(OTHER_KEY)).toBeNull();
  });

  it('a freshly loaded sidebar store has the Other projects band open when nothing is stored', async () => {
    // Invariant: with no code-conductor:other-projects-collapsed key in storage, the store's own default is open (not collapsed).
    vi.resetModules();
    expect(localStorage.getItem(OTHER_KEY)).toBeNull();
    const fresh = await import('./state');
    expect(fresh.sidebarStore.get().otherProjectsCollapsed).toBe(false);
  });

  it('workspaces named other and Other fold independently of the Other projects band', () => {
    // Invariant: the Other flag never collides with a real workspace's name.
    sidebarStore.set({ expandedWorkspaces: ['other', 'Other'] });
    seed({
      workspaces: ['other', 'Other'],
      projects: [proj('lower', { workspace: 'other' }), proj('upper', { workspace: 'Other' }), proj('loose')],
    });
    renderSidebar();
    fireEvent.click(otherToggle());
    expect(otherToggle().getAttribute('aria-expanded')).toBe('false');
    expect(wsHeader('other').getAttribute('aria-expanded')).toBe('true');
    expect(wsHeader('Other').getAttribute('aria-expanded')).toBe('true');
    expect(sidebarStore.get().expandedWorkspaces).toEqual(['other', 'Other']);
    fireEvent.click(wsHeader('other'));
    expect(wsHeader('other').getAttribute('aria-expanded')).toBe('false');
    expect(otherToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sidebarStore.get().expandedWorkspaces).toEqual(['Other']);
  });

  it('with no workspace a stored Other projects collapse is ignored', async () => {
    // Invariant: a flat list has no band to reopen, so it is never hidden.
    vi.resetModules();
    localStorage.setItem(OTHER_KEY, '1');
    const fresh = await import('./state');
    expect(fresh.sidebarStore.get().otherProjectsCollapsed).toBe(true);
    sidebarStore.set({ otherProjectsCollapsed: fresh.sidebarStore.get().otherProjectsCollapsed });
    seed({ projects: [proj('binary-ninja'), proj('zeta')] });
    renderSidebar();
    expect(document.querySelector('[data-workspace-band]')).toBeNull();
    expect(el('[data-project-row="binary-ninja"]')).not.toBeNull();
    expect(el('[data-project-row="zeta"]')).not.toBeNull();
  });

  it('with only unassigned projects there is no Other projects header', () => {
    // Invariant: no boundary and no band is drawn when nothing precedes it.
    seed({ projects: [proj('binary-ninja'), proj('zeta')] });
    renderSidebar();
    expect(document.querySelector('[data-unassigned-header]')).toBeNull();
    expect(document.querySelector('[data-workspace-band]')).toBeNull();
    expect(document.querySelector('[data-section-rule]')).toBeNull();
    expect(document.querySelector('[data-project-row="binary-ninja"]')).not.toBeNull();
    expect(document.querySelector('[data-project-row="zeta"]')).not.toBeNull();
  });
});

describe('Project row default fold', () => {
  const some = { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 };
  const expanded = (name: string) => projectChev(name).getAttribute('aria-expanded');

  it('a project with no worktree and no session is collapsed by default; any worktree or session opens it', async () => {
    // Invariant: an untoggled row is open exactly when the project has a worktree or counts a non-archived session in its main checkout.
    loadSessions.mockResolvedValue([disk('s', 'one row')]);
    seed({ projects: [
      proj('empty'),
      proj('main', { sessions: some }),
      proj('viaWt', { worktrees: [wt('w', { sessions: { count: 1, lastActivity: 1 } })] }),
      proj('bareWt', { worktrees: [wt('w')] }),
      proj('archived', { sessions: { count: 0, archivedCount: 1, handCount: 0, lastActivity: 0 } }),
      proj('archivedWt', { worktrees: [wt('a', { sessions: { count: 0, archivedCount: 1, lastActivity: 0 } })] }),
    ] });
    renderSidebar();
    await settle();
    expect([expanded('empty'), expanded('main'), expanded('viaWt')]).toEqual(['false', 'true', 'true']);
    // A worktree with no session, or only archived ones, still opens its project.
    expect([expanded('bareWt'), expanded('archivedWt')]).toEqual(['true', 'true']);
    // Archived sessions in the main checkout are not in the row's count and there is no worktree: collapsed.
    expect(expanded('archived')).toBe('false');
    expect(el('[data-project-empty]')).toBeNull();
    expect(el('[data-worktree-row="w"]'), 'positive control: the open project lists its worktree').not.toBeNull();
  });

  it('an explicit toggle wins over both defaults and survives the session count changing', async () => {
    // Invariant: a row the user toggled keeps that state whatever the derived default becomes.
    seed({ projects: [proj('empty'), proj('full', { sessions: some })] });
    renderSidebar();
    await settle();
    fireEvent.click(projectChev('empty'));
    fireEvent.click(projectChev('full'));
    expect([expanded('empty'), expanded('full')]).toEqual(['true', 'false']);
    expect(sidebarStore.get().openedProjects).toEqual(['empty']);
    expect(sidebarStore.get().collapsedProjects).toEqual(['full']);
    act(() => appStore.set({ projects: [proj('empty', { sessions: some }), proj('full')] }));
    expect([expanded('empty'), expanded('full')]).toEqual(['true', 'false']);
    fireEvent.click(projectChev('full'));
    expect(sidebarStore.get().openedProjects.sort()).toEqual(['empty', 'full']);
    expect(sidebarStore.get().collapsedProjects).toEqual([]);
  });

  it('removing the last worktree of an otherwise empty, untouched project collapses it, and adding one opens it', async () => {
    // Invariant: the worktree arm of the default is derived live, like the session arm.
    seed({ projects: [proj('p', { worktrees: [wt('w')] })] });
    renderSidebar();
    await settle();
    expect(expanded('p')).toBe('true');
    act(() => appStore.set({ projects: [proj('p')] }));
    expect(expanded('p')).toBe('false');
    act(() => appStore.set({ projects: [proj('p', { worktrees: [wt('w')] })] }));
    expect(expanded('p')).toBe('true');
    expect(sidebarStore.get().openedProjects).toEqual([]);
  });

  it('an untoggled project opens when a session appears and closes when its last one goes', async () => {
    // Invariant: the default is derived on every render, not recorded.
    seed({ projects: [proj('p')] });
    renderSidebar();
    await settle();
    expect(expanded('p')).toBe('false');
    act(() => appStore.set({ instances: [inst({ sessionId: 'live', project: 'p' })] }));
    expect(expanded('p')).toBe('true');
    expect(el('[data-session-row="live"]')).not.toBeNull();
    act(() => appStore.set({ instances: [] }));
    expect(expanded('p')).toBe('false');
    expect(sidebarStore.get().openedProjects).toEqual([]);
    expect(sidebarStore.get().collapsedProjects).toEqual([]);
  });

  it('an owner filter that lists a project through a chip does not collapse it for want of scoped sessions', async () => {
    // Invariant: the default reads the project's own per-place counts, not the rows the owner filter lists: `alpha` is listed as a bare chip, its scoped count is empty and its unscoped count is not.
    seed({
      projects: [proj('alpha', { sessions: some })],
      instances: [inst({ sessionId: 'O', project: '.conduct' })],
      conductorSpawns: { O: [{ project: 'alpha', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }] },
    });
    // After the seed: the filter falls back to All the moment its owner is not offered.
    sidebarStore.set({ filter: 'O' });
    renderSidebar();
    await settle();
    expect(sidebarStore.get().filter, 'fixture: O is an offered owner, so the filter did not fall back to All').toBe('O');
    expect(el('[data-project="alpha"]'), 'fixture: the filter lists alpha').not.toBeNull();
    expect(el('[data-project="alpha"] [data-place], [data-project="alpha"] [data-session-row]'), 'alpha lists no session under this owner').toBeNull();
    expect(expanded('alpha')).toBe('true');
  });
});
