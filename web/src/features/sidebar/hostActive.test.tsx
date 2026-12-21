// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A7: `activeSession` from the host highlights every row carrying that session id with the active-row style, opens its
// conductor (and section lead, and the Inactive group for an inactive conductor) and scrolls the row into view; a session
// listed later is highlighted once listed; `null` clears; and it selects nothing — activeId stays null, no viewed mark.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { send } from '@shared/ws';
import { appStore } from '@/state/app';
import { fleet as baseFleet, proj, wt, conductor, el, hand, rowOf, sectionLeadFleet, stripEntryOf, worker, type Fleet } from '@/test/sidebarFleet';
import { held } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { endPage, mountPage, type Page } from './test/sidebarPage';
import { sidebarStore } from './state';
import { setQuery, textFilterStore } from './textFilterState';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';

const scrolled = vi.fn();
beforeEach(() => {
  scrolled.mockReset();
  // happy-dom has no layout and no scrollIntoView: record which element the page scrolls.
  (HTMLElement.prototype as any).scrollIntoView = function (this: HTMLElement) { scrolled(this); };
});
afterEach(() => {
  delete (HTMLElement.prototype as any).scrollIntoView;
  endPage();
  setTopicsDoc({ topics: [], members: {} });
  scopeStore.set({ scope: 'all' });
});

const fleet = (): Fleet => {
  const f = sectionLeadFleet();
  f.instances.push(conductor('D', { status: 'exited', title: 'Dead conductor' }), conductor('N', { title: 'Needs you', awaitingUser: 'question', awaitingUserSource: 'tool' }));
  f.conductSessions.push({ sessionId: 'D', firstPrompt: 'dead conductor', lastActivity: 20 });
  return f;
};
const activeSession = async (page: Page, sessionId: string | null) => {
  page.host.deliver({ cc: 1, type: 'activeSession', sessionId });
  await act(async () => {});
  await settle();
};
const isActive = (sid: string) => rowOf(sid)?.getAttribute('data-active') === 'true';
const conductorActive = (sid: string) => document.querySelector(`[data-conductor="${sid}"] > [data-row]`)?.getAttribute('data-active') === 'true';

describe('activeSession (A7)', () => {
  it('highlights a worker, opens its conductor and scrolls its row into view', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    expect(el('[data-conductor="L"] [data-conductor-tree]'), 'precondition: the conductor is collapsed').toBeNull();
    await activeSession(page, 'LW');
    expect(isActive('LW')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toContain('L');
    expect(scrolled.mock.calls.map(([e]) => e)).toContain(rowOf('LW'));
  });

  it('opens a section lead\'s block for a worker it owns', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'SW');
    expect(isActive('SW')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toEqual(expect.arrayContaining(['L', 'SL']));
  });

  it('highlights a conductor row, and a Strip entry that carries the session', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'N');
    expect(conductorActive('N')).toBe(true);
    expect(stripEntryOf('N').getAttribute('data-active')).toBe('true');
    expect(conductorActive('L')).toBe(false);
  });

  it('opens the Inactive group for an inactive conductor', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    expect(sidebarStore.get().openInactive).toEqual([]);
    await activeSession(page, 'D');
    expect(sidebarStore.get().openInactive).toEqual(['other']);
    expect(conductorActive('D')).toBe(true);
  });

  it('switches a topic scope that hides the session, then highlights its row', async () => {
    // Invariant: the host's activeSession is never hidden by the page's topic scope — it switches to the conductor's topic.
    const T = { id: 't_host', name: 'Hosted', color: 'blue' };
    setTopicsDoc({ topics: [T], members: { N: { topic: T.id, parked: false } } });
    const page = await mountPage('?view=sidebar', { f: fleet() });
    act(() => setScope('other'));
    expect(document.querySelector('[data-conductor="N"]'), 'precondition: the scope hides the conductor').toBeNull();
    await activeSession(page, 'N');
    expect(scopeStore.get().scope).toBe(T.id);
    expect(conductorActive('N')).toBe(true);
    expect(appStore.get().activeId).toBeNull();
  });

  it('highlights the row in the Projects lens too', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet(), lens: 'projects' });
    await activeSession(page, 'HS');
    expect(isActive('HS')).toBe(true);
  });

  it('a session listed later is highlighted and revealed once listed', async () => {
    const f = fleet();
    const late = worker('LATE', 'L', 'alpha');
    const page = await mountPage('?view=sidebar', { f });
    await activeSession(page, 'LATE');
    expect(rowOf('LATE'), 'not listed yet').toBeNull();
    await act(async () => { appStore.set({ instances: [...appStore.get().instances, { ...late, lastResponseAt: 1 }] }); });
    await settle();
    expect(isActive('LATE')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toContain('L');
  });

  it('null clears the highlight', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'LW');
    expect(isActive('LW')).toBe(true);
    await activeSession(page, null);
    expect(document.querySelector('[data-active="true"]')).toBeNull();
  });

  it('selects nothing and, with the viewed marker running over an unviewed turn, subscribes to nothing and marks nothing viewed', async () => {
    // LW has a turn end nobody has seen: had the message selected it, the visible session pane would mark it viewed.
    const f = fleet();
    f.instances = f.instances.map((i) => (i.sessionId === 'LW' ? { ...i, turnEndSeq: 1, viewedSeq: 0 } : i));
    expect(document.visibilityState, 'precondition: the tab is visible').toBe('visible');
    const page = await mountPage('?view=sidebar', { f });
    await activeSession(page, 'LW');
    expect(appStore.get().activeId).toBeNull();
    expect(send).not.toHaveBeenCalledWith('subscribe', expect.anything());
    expect(page.calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(location.hash).toBe('');
  });

  it('ignores a message that is not the parent\'s', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    page.host.deliver({ cc: 1, type: 'activeSession', sessionId: 'LW' }, { origin: 'https://evil.example' });
    await settle();
    expect(document.querySelector('[data-active="true"]')).toBeNull();
  });
});

describe('the host\'s Projects-lens scope hides a project (rule 6)', () => {
  const scoped = (paths: string[]) => `?view=sidebar&projectsScope=${encodeURIComponent(JSON.stringify({ system: 'local', remoteId: null, paths }))}`;

  it('a live session in a project the scope hides opens its conductor but no Projects-lens row', async () => {
    const page = await mountPage(scoped(['/p/main']), { f: baseFleet(), lens: 'projects', ui: { filter: 'hand' } });
    await activeSession(page, 'wa-solo1');
    expect(sidebarStore.get().expandedConductors).toContain('cond-a');
    expect(sidebarStore.get().expandedWorkspaces).toEqual([]);
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    expect(sidebarStore.get().filter, 'the owner filter stays').toBe('hand');
  });

  const diskFleet = (): Fleet => ({
    projects: [proj('solo', { workspace: 'Acme', isGitRepo: true, worktrees: [wt('solo-a', { sessions: { count: 1, lastActivity: 1 } })] })],
    workspaces: ['Acme'], instances: [conductor('cond-a'), worker('wa-other', 'cond-a', 'other')], conductSessions: [], conductorSpawns: {},
  });
  const routes = {
    'GET /api/sessions/DISK1/locate': () => ({ json: { project: 'solo', worktreeName: 'solo-a', archived: false } }),
    'GET /api/projects/solo/worktrees/solo-a/sessions': () => ({ json: [{ sessionId: 'DISK1', firstPrompt: 'exited worker', lastActivity: 1 }] }),
    'GET /api/projects/solo/sessions': () => ({ json: [] }),
    'GET /api/projects': () => ({ json: diskFleet().projects }),
  };

  it.each(['hand', 'cond-a'])('a disk session in a project the scope hides is not revealed: no group opens, and neither a typed query nor the %s filter is cleared', async (filter) => {
    const page = await mountPage(scoped(['/elsewhere']), { f: { ...diskFleet(), projects: [proj('solo', { workspace: 'Acme', isGitRepo: true, worktrees: [wt('solo-a')] }), proj('other', { path: '/elsewhere/other' })] }, lens: 'projects', routes, ui: { filter } });
    act(() => { setQuery('exited'); });
    await activeSession(page, 'DISK1');
    await settle();
    expect(sidebarStore.get().expandedWorkspaces).toEqual([]);
    expect(sidebarStore.get().expandedWorktrees).toEqual([]);
    expect(sidebarStore.get().filter).toBe(filter);
    expect(textFilterStore.get().query).toBe('exited');
  });

  const narrow = async (page: Page, paths: string[]) => {
    page.host.deliver({ cc: 1, type: 'projectsScope', scope: { system: 'local', remoteId: null, paths } });
    await act(async () => {});
    await settle();
  };

  it('a scope that narrows while the session list loads stops the reveal: the typed query is not cleared', async () => {
    const list = held<{ json: unknown }>();
    const page = await mountPage(scoped(['/p/solo']), {
      f: diskFleet(), lens: 'projects',
      routes: { ...routes, 'GET /api/projects/solo/worktrees/solo-a/sessions': () => list.answer },
    });
    act(() => { setQuery('zzznomatch'); });
    await activeSession(page, 'DISK1');
    await narrow(page, ['/elsewhere']);
    list.release({ json: [{ sessionId: 'DISK1', firstPrompt: 'exited worker', lastActivity: 1 }] });
    await settle();
    expect(textFilterStore.get().query).toBe('zzznomatch');
  });

  it('a scope that narrows while the project list is re-read loads no session list for the hidden project', async () => {
    const reread = held<{ json: unknown }>();
    const stale = (): Fleet => ({ ...diskFleet(), projects: [proj('late', { isGitRepo: false })] });
    const page = await mountPage(scoped(['/p/late']), {
      f: stale(), lens: 'projects',
      routes: {
        'GET /api/sessions/LATE1/locate': () => ({ json: { project: 'late', worktreeName: null, archived: false } }),
        'GET /api/projects/late/sessions': () => ({ json: [{ sessionId: 'LATE1', firstPrompt: 'host-named', lastActivity: 1 }] }),
        'GET /api/projects': () => reread.answer,
      },
    });
    act(() => { setQuery('zzznomatch'); });
    await activeSession(page, 'LATE1');
    await narrow(page, ['/elsewhere']);
    reread.release({ json: [proj('late', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })] });
    await settle();
    expect(page.calls.filter((c) => c.url.startsWith('/api/projects/late/sessions'))).toEqual([]);
    expect(textFilterStore.get().query).toBe('zzznomatch');
  });

  it('a project inside the scope is still revealed, and a hiding typed query still gives way', async () => {
    const page = await mountPage(scoped(['/p/solo']), { f: diskFleet(), lens: 'projects', routes });
    act(() => { setQuery('zzznomatch'); });
    await activeSession(page, 'DISK1');
    await settle();
    expect(sidebarStore.get().expandedWorkspaces).toContain('Acme');
    expect(sidebarStore.get().expandedWorktrees).toContain('solo:solo-a');
    expect(textFilterStore.get().query).toBe('');
  });
});

describe('a disk-only project session (C1)', () => {
  const diskFleet = (): Fleet => ({
    projects: [proj('solo', { workspace: 'Acme', isGitRepo: true, worktrees: [wt('solo-a', { sessions: { count: 1, lastActivity: 1 } })] })],
    workspaces: ['Acme'], instances: [], conductSessions: [], conductorSpawns: {},
  });
  const routes = {
    'GET /api/sessions/DISK1/locate': () => ({ json: { project: 'solo', worktreeName: 'solo-a', archived: false } }),
    'GET /api/projects/solo/worktrees/solo-a/sessions': () => ({ json: [{ sessionId: 'DISK1', firstPrompt: 'exited worker', lastActivity: 1 }] }),
    'GET /api/projects/solo/sessions': () => ({ json: [] }),
    // Last: routes match by prefix, first hit.
    'GET /api/projects': () => ({ json: diskFleet().projects }),
  };

  it('is revealed in the Projects lens: its workspace, worktrees and sessions groups open, and the row is highlighted and scrolled to', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes });
    expect(rowOf('DISK1'), 'precondition: the row sits in a collapsed group').toBeNull();
    await activeSession(page, 'DISK1');
    await settle();
    expect(isActive('DISK1')).toBe(true);
    expect(scrolled.mock.calls.map(([e]) => e)).toContain(rowOf('DISK1'));
  });

  it('a stale project summary does not hide it: the reveal re-reads the list, the row shows, and no open is recorded', async () => {
    // Invariant: a disk reveal into a project whose summary still reads 0 reads the list again, so the default opens the row; the reveal records no open.
    const stale = (): Fleet => ({ ...diskFleet(), projects: [proj('late', { isGitRepo: false })] });
    const fresh = proj('late', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } });
    const page = await mountPage('?view=sidebar', {
      f: stale(),
      lens: 'projects',
      routes: {
        'GET /api/sessions/LATE1/locate': () => ({ json: { project: 'late', worktreeName: null, archived: false } }),
        'GET /api/projects/late/sessions': () => ({ json: [{ sessionId: 'LATE1', firstPrompt: 'host-named', lastActivity: 1 }] }),
        'GET /api/projects': () => ({ json: [fresh] }),
      },
    });
    await act(async () => { appStore.set({ projects: stale().projects }); });
    expect(document.querySelector('[data-project-row="late"] > [data-chevron]')?.getAttribute('aria-expanded'), 'precondition: the stale summary leaves the row closed').toBe('false');
    const reads = () => page.calls.filter((c) => c.url === '/api/projects').length;
    const before = reads();
    await activeSession(page, 'LATE1');
    await settle();
    expect(reads(), 'the summary does not count the session, so the list is read again').toBe(before + 1);
    expect(isActive('LATE1')).toBe(true);
    expect(sidebarStore.get().openedProjects).toEqual([]);
  });

  it('a project whose main summary counts the session is not re-read', async () => {
    // Invariant: with no worktree, a main-checkout summary that counts the session needs no re-read; the row shows from the list as it is.
    const f: Fleet = { ...diskFleet(), projects: [proj('main', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })] };
    const page = await mountPage('?view=sidebar', {
      f,
      lens: 'projects',
      routes: {
        'GET /api/sessions/MAIN1/locate': () => ({ json: { project: 'main', worktreeName: null, archived: false } }),
        'GET /api/projects/main/sessions': () => ({ json: [{ sessionId: 'MAIN1', firstPrompt: 'disk only', lastActivity: 1 }] }),
        'GET /api/projects': () => ({ json: f.projects }),
      },
    });
    await act(async () => { sidebarStore.set({ collapsedProjects: ['main'] }); });
    const reads = () => page.calls.filter((c) => c.url === '/api/projects').length;
    const before = reads();
    await activeSession(page, 'MAIN1');
    await settle();
    expect(isActive('MAIN1')).toBe(true);
    expect(reads()).toBe(before);
  });

  it('a project with a worktree is not re-read either', async () => {
    // Invariant: a worktree alone gives the project content, so the reveal needs no re-read.
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes });
    const reads = () => page.calls.filter((c) => c.url === '/api/projects').length;
    const before = reads();
    await activeSession(page, 'DISK1');
    await settle();
    expect(isActive('DISK1')).toBe(true);
    expect(reads()).toBe(before);
  });

  it('a lookup overtaken by a live reveal applies none of the disk session\'s opens', async () => {
    // Invariant: a /locate that resolves after a newer reveal landed is dropped: it opens no workspace or worktree, clears no filter, and the session is not revealed later.
    const gate = held<{ json: unknown }>();
    let hold = false;
    const f: Fleet = { ...diskFleet(), projects: [...diskFleet().projects, proj('plain')], instances: [hand('LB', 'plain')] };
    const page = await mountPage('?view=sidebar', {
      f,
      lens: 'projects',
      routes: { ...routes, 'GET /api/sessions/DISK1/locate': () => (hold ? gate.answer : { json: {} }), 'GET /api/projects': () => ({ json: f.projects }) },
    });
    hold = true;
    await activeSession(page, 'DISK1');
    await settle();
    await activeSession(page, 'LB');
    await settle();
    await act(async () => { sidebarStore.set({ filter: 'hand' }); setQuery('plain'); });
    gate.release({ json: { project: 'solo', worktreeName: 'solo-a', archived: false } });
    await settle();
    expect(sidebarStore.get().filter).toBe('hand');
    expect(textFilterStore.get().query).toBe('plain');
    expect(sidebarStore.get().expandedWorkspaces).not.toContain('Acme');
    expect(sidebarStore.get().expandedWorktrees).not.toContain('solo:solo-a');
    await act(async () => { appStore.set({ projects: f.projects.map((p) => ({ ...p })) }); });
    await settle();
    expect(sidebarStore.get().expandedWorkspaces, 'a later list change does not reveal it late').not.toContain('Acme');
  });

  it('a disk reveal overtaken by a newer reveal during its refresh applies nothing late', async () => {
    // Invariant: a superseded disk reveal's late completion does not clear a text query set after the newer reveal.
    const staleLate = proj('late');
    const fresh = proj('late', { sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } });
    const gate = held<{ json: unknown }>();
    let hold = false;
    const f: Fleet = { ...diskFleet(), projects: [staleLate, proj('solo')], instances: [hand('LB', 'solo')] };
    const page = await mountPage('?view=sidebar', {
      f,
      lens: 'projects',
      routes: {
        'GET /api/sessions/LATE1/locate': () => ({ json: { project: 'late', worktreeName: null, archived: false } }),
        'GET /api/projects/late/sessions': () => ({ json: [{ sessionId: 'LATE1', firstPrompt: 'host-named', lastActivity: 1 }] }),
        'GET /api/projects': () => (hold ? gate.answer : { json: f.projects }),
      },
    });
    hold = true;
    await activeSession(page, 'LATE1');
    await settle();
    await activeSession(page, 'LB');
    await settle();
    await act(async () => { sidebarStore.set({ filter: 'hand' }); setQuery('solo'); });
    gate.release({ json: [fresh, proj('solo')] });
    await settle();
    // A's row does not match the query, so a late finish of A would have cleared it.
    expect(textFilterStore.get().query, "A's late completion leaves the query set after B").toBe('solo');
  });

  it('a Conductors-only page has no row for it: nothing is highlighted, nothing is fetched, nothing throws', async () => {
    // A sid no other test used, so only the lens gate can keep the lookup away.
    const page = await mountPage('?view=sidebar&lenses=conductors', { f: diskFleet(), routes: { ...routes, 'GET /api/sessions/DISK2/locate': () => ({ json: { project: 'solo', worktreeName: 'solo-a', archived: false } }) } });
    await activeSession(page, 'DISK2');
    await settle();
    expect(document.querySelector('[data-active="true"]')).toBeNull();
    expect(page.calls.filter((c) => c.url.endsWith('/locate'))).toEqual([]);
  });

  it('an unknown session leaves the page as it was', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes: { 'GET /api/sessions/NOPE/locate': () => ({ status: 404, json: {} }) } });
    await activeSession(page, 'NOPE');
    await settle();
    expect(document.querySelector('[data-active="true"]')).toBeNull();
  });

  it('a failed lookup is retried by the next message for the same session (CR3)', async () => {
    let calls = 0;
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes: { ...routes, 'GET /api/sessions/DISK1/locate': () => (++calls === 1 ? { status: 500, json: { error: 'boom' } } : { json: { project: 'solo', worktreeName: 'solo-a', archived: false } }) } });
    await activeSession(page, 'DISK1');
    await settle();
    expect(rowOf('DISK1'), 'the first lookup failed').toBeNull();
    await activeSession(page, 'DISK1');
    await settle();
    expect(isActive('DISK1')).toBe(true);
  });

  it('a repeat for the same session re-opens the groups the user collapsed (CR3)', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes });
    await activeSession(page, 'DISK1');
    await settle();
    expect(isActive('DISK1')).toBe(true);
    await act(async () => { sidebarStore.set({ expandedWorktrees: [], collapsedProjects: ['solo'] }); });
    await settle();
    expect(rowOf('DISK1'), 'precondition: collapsed').toBeNull();
    await activeSession(page, 'DISK1');
    await settle();
    expect(isActive('DISK1')).toBe(true);
  });

  it('clears a filter that hides the session\'s project (CR4)', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', ui: { filter: 'hand' }, routes });
    await activeSession(page, 'DISK1');
    await settle();
    expect(sidebarStore.get().filter).toBe('');
    expect(isActive('DISK1')).toBe(true);
  });

  it('keeps a text query that does not hide the session (CR4)', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes });
    await act(async () => { setQuery('exited'); });
    await activeSession(page, 'DISK1');
    await settle();
    expect(textFilterStore.get().query).toBe('exited');
    expect(isActive('DISK1')).toBe(true);
  });

  it('clears a text query that hides the session (CR4)', async () => {
    const page = await mountPage('?view=sidebar', { f: diskFleet(), lens: 'projects', routes });
    await act(async () => { setQuery('zzz-no-match'); });
    await activeSession(page, 'DISK1');
    await settle();
    expect(textFilterStore.get().query).toBe('');
    expect(isActive('DISK1')).toBe(true);
  });

  it('a message that arrives before the projects land reveals and scrolls once they do (CR5)', async () => {
    const f = diskFleet();
    const page = await mountPage('?view=sidebar', { f: { ...f, projects: [] }, lens: 'projects', routes });
    await activeSession(page, 'DISK1');
    await settle();
    expect(scrolled).not.toHaveBeenCalled();
    await act(async () => { appStore.set({ projects: f.projects }); });
    await settle();
    expect(isActive('DISK1')).toBe(true);
    expect(scrolled.mock.calls.map(([e]) => e)).toContain(rowOf('DISK1'));
  });
});
