// The text filter on the rendered Projects tab: what shows, what the filter opens without touching the
// user's own open/closed state, the filtered counts, highlighting, scope AND, the empty state, and reveal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { chooseOption } from '@/test/radixSelect';
import { routeFetch } from '@/test/routeFetch';
import { A, ALPHA, conductor, el, hand, openOf, proj, sectionLeadFleet, seed, worker, wt } from '@/test/sidebarFleet';
import {
  bandOf, filterInput, isOpen, marksIn, rowIds, rowsRoute, projectToggleOf, advanceSearch, shownProjects, typeFilter,
  worktreeToggleOf,
} from '@/test/textFilter';
import { settle } from '@/test/settle';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore, invalidateSessions } = await import('./state');
const { resetTextFilter } = await import('./textFilterState');
const { resetSessionSearch, SESSION_SEARCH_DEBOUNCE_MS } = await import('./sessionSearch');
const { dotTitle } = await import('./rows');

const disk = (sessionId: string, firstPrompt: string, lastActivity = 1) => ({ sessionId, firstPrompt, lastActivity });
const summary = (count: number, lastActivity = 1) => ({ count, archivedCount: 0, handCount: count, lastActivity });

/**
 * Acme (user-open) holds `shop`. Ops (user-closed) holds `api` (project row closed; rows `fix login bug`,
 * `docs pass`), `web` (project row closed; a main row `web readme`; worktree rows `feat-x`, holding `login page`,
 * and `feat-y` holding `tidy imports`, both closed) and `billing`, which has no sessions.
 * `Empty` is a workspace with no project. `tools` is unassigned with one live hand session.
 * Every row on a session hit's path starts closed.
 */
function world(extraInstances: any[] = []) {
  seed({
    projects: [
      proj('shop', { workspace: 'Acme', sessions: summary(1, 3) }),
      proj('api', { workspace: 'Ops', sessions: summary(2, 5) }),
      proj('web', { workspace: 'Ops', isGitRepo: true, sessions: summary(1, 2), worktrees: [wt('feat-x', { sessions: summary(1, 4) }), wt('feat-y', { sessions: summary(1, 1) })] }),
      proj('billing', { workspace: 'Ops' }),
      proj('tools'),
    ],
    workspaces: ['Acme', 'Empty', 'Ops'],
    instances: [hand('h-lint', 'tools', null, { firstPrompt: 'lint sweep' }), ...extraInstances],
  });
  sidebarStore.set({
    collapsedProjects: ['api', 'web'], collapsedTreeRows: [], expandedWorktrees: [], expandedWorkspaces: ['Acme'], otherProjectsCollapsed: false,
    expandedConductors: [], inactiveOpen: false, filter: '',
  });
}
const calls = () => routeFetch({
  'GET /api/projects/shop/sessions': rowsRoute([disk('d-ship', 'ship cart', 3)]),
  'GET /api/projects/api/sessions': rowsRoute([disk('d-fix', 'fix login bug', 2), disk('d-docs', 'docs pass', 1)]),
  'GET /api/projects/web/sessions': rowsRoute([disk('d-web', 'web readme', 2)]),
  'GET /api/projects/web/worktrees/feat-x/sessions': rowsRoute([disk('d-login', 'login page', 4)]),
  'GET /api/projects/web/worktrees/feat-y/sessions': rowsRoute([disk('d-tidy', 'tidy imports', 1)]),
});

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);
/** Types a query and lets the search load every list it needs. */
const search = async (q: string) => { await typeFilter(q); await advanceSearch(SESSION_SEARCH_DEBOUNCE_MS); };
const trigger = () => screen.getByRole('combobox', { name: 'Filter by conductor' });
/** A Projects-lens project row's roll-up text, or null when it shows none. */
const rollupOf = (project: string) => el(`[data-project-list] [data-project-row="${project}"]`).querySelector('[data-rollup]')?.textContent ?? null;
/** The worktree rows a project lists. */
const worktreeNames = (project: string) =>
  [...document.querySelectorAll(`[data-project="${project}"] [data-worktree-row]`)].map((e) => e.getAttribute('data-worktree-row'));
const clearFromEmptyState = () => act(async () => { fireEvent.click(within(el('[data-filter-empty]')).getByRole('button', { name: 'Clear filter' })); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  invalidateSessions();
  resetTextFilter();
  resetSessionSearch();
  uiStore.set({ lens: 'projects' });
});
afterEach(() => { vi.useRealTimers(); });

describe('what a query shows and opens', () => {
  it('a session hit under collapsed ancestors opens them, lists only the matching rows, and writes none of the user state', async () => {
    // Pins: auto-expansion is transient (no sidebarStore or localStorage write) and the tree narrows to matching rows and their ancestors.
    world(); calls();
    renderSidebar();
    const before = sidebarStore.get();
    const setItem = vi.spyOn(localStorage, 'setItem');
    await search('login');
    expect(shownProjects()).toEqual(['api', 'web']);
    expect(isOpen(bandOf('Ops'))).toBe(true);
    expect(isOpen(projectToggleOf('web'))).toBe(true);
    expect(isOpen(worktreeToggleOf('web:feat-x'))).toBe(true);
    expect(isOpen(projectToggleOf('api'))).toBe(true);
    expect(rowIds('api')).toEqual(['d-fix']);
    expect(rowIds('web:feat-x')).toEqual(['d-login']);
    expect(document.querySelector('[data-workspace="Acme"]')).toBeNull();
    expect(sidebarStore.get()).toBe(before);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('tokens match across fields: a workspace token plus a session token narrows, and a missing token empties', async () => {
    // Pins: AND across tokens over the path (workspace, project, label), not per-field.
    world(); calls();
    renderSidebar();
    await search('ops docs');
    expect(shownProjects()).toEqual(['api']);
    expect(rowIds('api')).toEqual(['d-docs']);
    await search('acme docs');
    expect(el('[data-filter-empty]')).toBeTruthy();
  });

  it('a project-name hit shows its normal contents in the user collapse state and opens only its workspace', async () => {
    // Pins: a name hit is not a session hit: it opens its workspace but never force-opens the rows under it.
    world(); calls();
    renderSidebar();
    await search('api');
    expect(shownProjects()).toEqual(['api']);
    expect(isOpen(bandOf('Ops'))).toBe(true);
    expect(isOpen(projectToggleOf('api'))).toBe(false);
  });

  it('a workspace-name hit is not forced open: it keeps the user state, and its members keep theirs', async () => {
    // Pins: a workspace hit leaves the workspace's open state to the user (closed hides members; opened shows them whole).
    world(); calls();
    renderSidebar();
    await search('ops');
    expect(isOpen(bandOf('Ops'))).toBe(false);
    expect(shownProjects()).toEqual([]);
    await act(async () => { fireEvent.click(bandOf('Ops')!); });
    expect(shownProjects()).toEqual(['api', 'web', 'billing']);
    expect(isOpen(projectToggleOf('api'))).toBe(false);
    expect(isOpen(projectToggleOf('web'))).toBe(false);
  });

  it('a filter hit under a collapsed Other band forces it open transiently, without writing the saved state', async () => {
    // Pins: the filter opens the Other projects band like a workspace holding a hit; folding it then is transient and clearing the query returns the saved collapse.
    world(); calls();
    renderSidebar();
    await act(async () => { fireEvent.click(bandOf('')!); });
    expect(isOpen(bandOf(''))).toBe(false);
    expect(localStorage.getItem('code-conductor:other-projects-collapsed')).toBe('1');
    await search('o');
    expect(shownProjects()).toContain('tools');
    expect(isOpen(bandOf(''))).toBe(true);
    await act(async () => { fireEvent.click(bandOf('')!); });
    expect(isOpen(bandOf(''))).toBe(false);
    expect(shownProjects()).not.toContain('tools');
    expect(localStorage.getItem('code-conductor:other-projects-collapsed')).toBe('1');
    await search('');
    expect(isOpen(bandOf(''))).toBe(false);
    expect(localStorage.getItem('code-conductor:other-projects-collapsed')).toBe('1');
  });

  it("the workspace count and a project's roll-up follow the filter, counting only what is listed", async () => {
    // Pins: while filtering, (N) and a roll-up's N count what is listed (a project's sums its listed places); unfiltered they count everything.
    world(); calls();
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'], collapsedProjects: [] });
    renderSidebar();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(rollupOf('api')).toBe('2');
    expect(bandOf('Ops')!.textContent).toContain('(3)');
    expect(rollupOf('web')).toBe('3');
    await search('login');
    expect(bandOf('Ops')!.textContent).toContain('(2)');
    expect(rollupOf('web')).toBe('1');
    await search('fix');
    expect(rollupOf('api')).toBe('1');
  });

  it('every token occurrence in a row label is marked while the accessible name stays the row name', async () => {
    // Pins: highlighting is presentation only: marks cover each token hit, the button's accessible name is untouched.
    world(); calls();
    renderSidebar();
    await search('LOG');
    expect(marksIn(el('[data-session-row="d-fix"]'))).toEqual(['log']);
    expect(openOf('d-fix').getAttribute('aria-label')).toBe(`fix login bug, ${dotTitle({ status: 'offline' })}`);
  });
});

describe('what a narrowed project lists', () => {
  it('a project narrowed only by worktree hits lists no main-checkout rows, and one narrowed by a main hit lists them and no worktree', async () => {
    // Pins: the main checkout's rows follow the main-checkout hits, not the project's worktree hits; either hit opens the project.
    world(); calls();
    renderSidebar();
    await search('login');
    expect(isOpen(projectToggleOf('web'))).toBe(true);
    expect(document.querySelector('[data-place="web"], [data-sessions-note="web"]')).toBeNull();
    expect(rowIds('web:feat-x')).toEqual(['d-login']);
    await search('readme');
    expect(isOpen(projectToggleOf('web'))).toBe(true);
    expect(rowIds('web')).toEqual(['d-web']);
    expect(worktreeNames('web')).toEqual([]);
  });

  it('lists only the worktrees that match, whichever one that is', async () => {
    // Pins: a narrowed project's worktree rows are cut to its hits (two worktrees, one hit each time).
    world(); calls();
    renderSidebar();
    await search('login');
    expect(worktreeNames('web')).toEqual(['feat-x']);
    await search('tidy');
    expect(worktreeNames('web')).toEqual(['feat-y']);
  });
});

describe('a scope without a query', () => {
  const opsMembers = () => [...document.querySelectorAll('[data-workspace="Ops"] [data-project-row]')].map((e) => e.getAttribute('data-project-row'));

  it('Hand lists only the Ops members with hand sessions, and the band still counts all three', async () => {
    // Pins: the band count is unfiltered by a scope; only the text filter changes it.
    world(); calls();
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'] });
    renderSidebar();
    chooseOption(trigger(), 'Hand-spawned only');
    await settle();
    expect(opsMembers()).toEqual(['api', 'web']);
    expect(bandOf('Ops')!.textContent).toContain('(3)');
  });

  it('a conductor scope lists only the Ops member it holds, and the band still counts all three', async () => {
    // Pins: the same for an owner scope.
    world([conductor(A, { title: ALPHA }), worker('wa-w', A, 'api')]); calls();
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'] });
    renderSidebar();
    chooseOption(trigger(), ALPHA);
    await settle();
    expect(opsMembers()).toEqual(['api']);
    expect(bandOf('Ops')!.textContent).toContain('(3)');
  });
});

describe('a project the scope hides', () => {
  it('is never matched, by its own name or through its workspace', async () => {
    // Pins: the scope decides which projects can match at all; a name or workspace hit does not bring a hidden one back.
    world(); calls();
    sidebarStore.set({ expandedWorkspaces: ['Acme', 'Ops'] });
    renderSidebar();
    chooseOption(trigger(), 'Hand-spawned only');
    await search('billing');
    expect(el('[data-filter-empty]')).toBeTruthy();
    await search('ops');
    expect(shownProjects()).toEqual(['api', 'web']);
    chooseOption(trigger(), 'All sessions');
    await search('billing');
    expect(shownProjects()).toEqual(['billing']);
  });
});

describe('a narrowed place', () => {
  it("counts its roll-up over the matching rows only: N and the running count leave out a non-matching row", async () => {
    // Pins: with a hit, the roll-up's N and running count describe the listed rows (a non-matching running row is not counted).
    seed({
      projects: [proj('api', { sessions: { count: 3, archivedCount: 0, handCount: 3, lastActivity: 3 } })],
      workspaces: [],
      instances: [hand('d-docs', 'api', null, { firstPrompt: 'docs pass', persistent: false, status: 'running' })],
    });
    sidebarStore.set({ collapsedProjects: [], expandedWorktrees: [], expandedWorkspaces: [], filter: '' });
    routeFetch({ 'GET /api/projects/api/sessions': rowsRoute([disk('d-fix', 'fix login bug', 1), disk('d-audit', 'login audit', 2), disk('d-docs', 'docs pass', 3)]) });
    renderSidebar();
    await settle(); // the open project loads its list, so the live row counts once
    expect(rollupOf('api'), 'unfiltered: every session, and the one running').toBe('3 · 1 running');
    await search('login'); // two hits, neither running
    expect(rowIds('api')).toEqual(['d-audit', 'd-fix']);
    expect(rollupOf('api')).toBe('2');
    await search('docs'); // the one hit is the running row
    expect(rollupOf('api')).toBe('1 · 1 running');
  });

  it('lists only the matching rows of a worktree narrowed by session hits', async () => {
    // Pins: a worktree narrowed by session hits shows its matching rows alone, not every row it holds.
    seed({
      projects: [proj('web', { isGitRepo: true, worktrees: [wt('feat', { sessions: summary(2, 4) })] })],
      workspaces: [],
      instances: [],
    });
    sidebarStore.set({ collapsedProjects: ['web'], expandedWorktrees: [], expandedWorkspaces: [], filter: '' });
    routeFetch({ 'GET /api/projects/web/worktrees/feat/sessions': rowsRoute([disk('d-hit', 'login page', 4), disk('d-miss', 'unrelated work', 3)]) });
    renderSidebar();
    await search('login');
    expect(rowIds('web:feat')).toEqual(['d-hit']);
  });
});

describe('an empty workspace', () => {
  it('stays listed when its name matches, and is not listed for another query or under a scope', async () => {
    // Pins: a workspace-name hit keeps an empty band without a scope, and only then.
    world(); calls();
    renderSidebar();
    await search('empty');
    expect(bandOf('Empty')).toBeTruthy();
    expect(shownProjects()).toEqual([]);
    expect(document.querySelector('[data-filter-empty]')).toBeNull();
    await search('zzz');
    expect(bandOf('Empty')).toBeNull();
    chooseOption(trigger(), 'Hand-spawned only');
    await search('empty');
    expect(bandOf('Empty')).toBeNull();
  });
});

describe('transient collapses of filter-opened rows', () => {
  const clearWithX = () => act(async () => { fireEvent.click(within(filterInput().parentElement!).getByRole('button', { name: 'Clear filter' })); });

  it('toggling a filter-opened row collapses it and the same toggle opens it again, for a band, a project and a worktree', async () => {
    // Pins: the transient toggle works both ways (collapse, then expand).
    world(); calls();
    renderSidebar();
    await search('login');
    expect(isOpen(bandOf('Ops'))).toBe(true);
    await act(async () => { fireEvent.click(bandOf('Ops')!); });
    expect(isOpen(bandOf('Ops'))).toBe(false);
    await act(async () => { fireEvent.click(bandOf('Ops')!); });
    expect(isOpen(bandOf('Ops'))).toBe(true);
    const before = sidebarStore.get();
    for (const toggle of [() => projectToggleOf('api'), () => worktreeToggleOf('web:feat-x')]) {
      expect(isOpen(toggle())).toBe(true);
      await act(async () => { fireEvent.click(toggle()!); });
      expect(isOpen(toggle())).toBe(false);
      await act(async () => { fireEvent.click(toggle()!); });
      expect(isOpen(toggle())).toBe(true);
    }
    expect(sidebarStore.get(), 'the transient toggles write nothing').toBe(before);
  });

  it('clearing the query forgets the collapse: the next search opens the band again', async () => {
    // Pins: transient collapses reset when the query empties.
    world(); calls();
    renderSidebar();
    await search('login');
    await act(async () => { fireEvent.click(bandOf('Ops')!); });
    expect(isOpen(bandOf('Ops'))).toBe(false);
    await clearWithX();
    await search('login');
    expect(isOpen(bandOf('Ops'))).toBe(true);
  });

  it('an all-whitespace query counts as empty: it forgets the collapse as clearing does', async () => {
    // Pins: whitespace alone is "no query", so retyping after it finds the transient collapses reset.
    world(); calls();
    renderSidebar();
    await search('login');
    await act(async () => { fireEvent.click(bandOf('Ops')!); });
    expect(isOpen(bandOf('Ops'))).toBe(false);
    await typeFilter('   ');
    expect(shownProjects()).toEqual(['shop', 'tools']);
    await search('login');
    expect(isOpen(bandOf('Ops'))).toBe(true);
  });
});

describe('clearing restores the user state', () => {
  it('collapsing a filter-opened row is transient, an explicit toggle of an unforced row persists, and Clear filter restores the rest', async () => {
    // Pins: only an explicit toggle of a non-forced row writes sidebarStore; filter-opened rows and their collapses leave no trace.
    world(); calls();
    renderSidebar();
    const snapshot = sidebarStore.get();
    await search('acme');
    await act(async () => { fireEvent.click(projectToggleOf('shop')!); }); // not forced: an explicit user toggle
    await search('login');
    expect(isOpen(bandOf('Ops'))).toBe(true);
    await act(async () => { fireEvent.click(bandOf('Ops')!); }); // forced: transient
    expect(isOpen(bandOf('Ops'))).toBe(false);
    expect(sidebarStore.get().expandedWorkspaces).toEqual(snapshot.expandedWorkspaces);
    await act(async () => { fireEvent.click(within(screen.getByRole('textbox', { name: 'Filter projects' }).parentElement!).getByRole('button', { name: 'Clear filter' })); });
    expect(filterInput().value).toBe('');
    expect(sidebarStore.get()).toEqual({ ...snapshot, collapsedProjects: [...snapshot.collapsedProjects, 'shop'] });
    expect(isOpen(bandOf('Ops'))).toBe(false);
    expect(isOpen(bandOf('Acme'))).toBe(true);
  });
});

describe('the conductor scope', () => {
  it('ANDs with the query: Hand finds a hand row, an owner scope hides it, and Hand drops a conducted row', async () => {
    // Pins: the scope and the text are conjunctive; a row the scope hides never matches.
    world([conductor(A, { title: ALPHA }), worker('wa-w', A, 'shop')]);
    calls();
    renderSidebar();
    await search('lint');
    expect(shownProjects()).toEqual(['tools']);
    chooseOption(trigger(), 'Hand-spawned only');
    await advanceSearch(SESSION_SEARCH_DEBOUNCE_MS);
    expect(shownProjects()).toEqual(['tools']);
    await search('wa-w');
    expect(el('[data-filter-empty]')).toBeTruthy(); // Hand: the conducted row is not listed
    chooseOption(trigger(), 'All sessions');
    await advanceSearch(SESSION_SEARCH_DEBOUNCE_MS);
    expect(shownProjects()).toEqual(['shop']);
    await search('lint');
    chooseOption(trigger(), ALPHA);
    await advanceSearch(SESSION_SEARCH_DEBOUNCE_MS);
    expect(el('[data-filter-empty]')).toBeTruthy(); // A owns nothing named lint
  });
});

describe('the conductor scope and a section lead', () => {
  it("a lead's scope and a query still find a session in a project only its section lead's worker is in", async () => {
    // Invariant: the text search's project scope under a conductor filter is filterProjects — chip projects plus the projects of the owner's root-owned live instances — so a section lead's worker's project matches with no spawn history.
    seed(sectionLeadFleet());
    sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedWorktrees: [], expandedWorkspaces: [], expandedConductors: [], inactiveOpen: false, filter: 'L' });
    routeFetch({ 'GET /api/projects/alpha/sessions': rowsRoute([]), 'GET /api/projects/beta/sessions': rowsRoute([]) });
    renderSidebar();
    await search('sw');
    expect(shownProjects()).toEqual(['beta']);
    expect(rowIds('beta')).toEqual(['SW']);
  });
});

describe('the empty state', () => {
  it('names the query, and Clear filter restores the whole tree and empties the input', async () => {
    // Pins: a query nothing matches shows the empty state with a way out that resets both input and list.
    world(); calls();
    renderSidebar();
    await search('zzz');
    expect(el('[data-filter-empty]').textContent).toContain("'zzz'");
    expect(shownProjects()).toEqual([]);
    await clearFromEmptyState();
    expect(filterInput().value).toBe('');
    expect(shownProjects()).toEqual(['shop', 'tools']);
  });
});

describe('reveal while filtering', () => {
  it('a selection still records the user expand state and survives clearing, and never touches the query', async () => {
    // Pins (a decision): reveal-on-select writes the user's state even while filtering, and the selection never clears or rewrites the query text.
    world([hand('h-login', 'web', 'feat-x', { firstPrompt: 'login page', sessionId: 'd-login' })]);
    calls();
    renderSidebar();
    await search('login');
    await act(async () => { appStore.set({ activeId: 'i-d-login' }); });
    expect(sidebarStore.get().expandedWorkspaces).toEqual(['Acme', 'Ops']);
    expect(filterInput().value).toBe('login');
    await act(async () => { fireEvent.click(within(filterInput().parentElement!).getByRole('button', { name: 'Clear filter' })); });
    expect(isOpen(bandOf('Ops'))).toBe(true);
    expect(sidebarStore.get().expandedWorkspaces).toEqual(['Acme', 'Ops']);
  });
});
