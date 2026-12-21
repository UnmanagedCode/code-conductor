// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins the Projects-lens host scope (docs/embedding.md): the `projectsScope` option and message list only the matching
// projects (whole, with their worktrees and sessions) in the Projects lens; the typed and owner filters apply on top; the
// Conductors lens and a typed query's session loads are untouched or confined to the scope.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { fleet as baseFleet, proj, wt, disk, type Fleet } from '@/test/sidebarFleet';
import { held } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { setQuery } from './textFilterState';
import { resetSessionSearch } from './sessionSearch';
import { endPage, mountPage } from './test/sidebarPage';

afterEach(endPage);

const scoped = (s: unknown) => `?view=sidebar&projectsScope=${encodeURIComponent(JSON.stringify(s))}`;
const local = (...paths: string[]) => ({ system: 'local', remoteId: null, paths });
const listed = () => [...document.querySelectorAll('[data-project-row]')].map((e) => e.getAttribute('data-project-row')).sort();
const bands = () => [...document.querySelectorAll('[data-workspace-band]')].map((e) => e.getAttribute('data-workspace-band')).filter(Boolean);

const mine = (): Fleet => ({
  projects: [
    proj('alpha', { path: '/w/alpha', workspace: 'Acme' }),
    proj('alphabet', { path: '/w/alphabet' }),
    proj('boxDefault', { path: '/w/alpha', system: 'box', remoteId: null }),
    proj('boxR1', { path: '/w/alpha', system: 'box', remoteId: 'r1' }),
    proj('wtp', {
      path: '/w/wtp', isGitRepo: true, sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 },
      worktrees: [wt('feat', { worktreePath: '/w/.worktrees/wtp/feat', sessions: { count: 1, lastActivity: 1 } })],
    }),
    proj('other', { path: '/x/other', workspace: 'Beta', sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } }),
  ],
  workspaces: ['Acme', 'Beta', 'Empty'], instances: [], conductSessions: [], conductorSpawns: {},
});
const open = { expandedWorkspaces: ['Acme', 'Beta'], expandedWorktrees: ['wtp:feat'], openedProjects: ['wtp'] };
const mount = (search: string, extra: Record<string, unknown> = {}) => mountPage(search, { f: mine(), lens: 'projects', ui: open, ...extra });

describe('Projects-lens host scope', () => {
  it('without projectsScope every project and workspace band is listed', async () => {
    await mount('?view=sidebar');
    expect(listed()).toEqual(['alpha', 'alphabet', 'boxDefault', 'boxR1', 'other', 'wtp']);
    expect(bands()).toEqual(expect.arrayContaining(['Acme', 'Beta', 'Empty']));
  });

  it('the URL scope lists only projects on its System and target, null remoteId matched exactly', async () => {
    await mount(scoped(local()));
    expect(listed()).toEqual(['alpha', 'alphabet', 'other', 'wtp']);
    document.body.innerHTML = '';
    endPage();
    await mount(scoped({ system: 'box', remoteId: null, paths: [] }));
    expect(listed()).toEqual(['boxDefault']);
    endPage();
    await mount(scoped({ system: 'box', remoteId: 'r1', paths: [] }));
    expect(listed()).toEqual(['boxR1']);
  });

  it('paths list a project at, under or above a scope path, by whole segments', async () => {
    await mount(scoped(local('/w/alpha')));
    expect(listed(), '/w/alphabet is a different segment').toEqual(['alpha']);
    endPage();
    await mount(scoped(local('/w/alpha/sub')));
    expect(listed(), 'a scope path under the project').toEqual(['alpha']);
    endPage();
    await mount(scoped(local('/w')));
    expect(listed(), 'above').toEqual(['alpha', 'alphabet', 'wtp']);
  });

  it('a project matched through a worktree path is listed with its worktrees and sessions', async () => {
    await mount(scoped(local('/w/.worktrees/wtp/feat/sub')), { routes: { 'GET /api/projects/wtp/worktrees/feat/sessions': () => ({ json: [disk('S1', 'feature work')] }) } });
    expect(listed()).toEqual(['wtp']);
    expect(document.querySelector('[data-worktree-row="feat"]'), 'the worktree row shows').not.toBeNull();
  });

  it('a project matched by its own path keeps its worktrees outside that path', async () => {
    await mount(scoped(local('/w/wtp')));
    expect(listed()).toEqual(['wtp']);
    expect(document.querySelector('[data-worktree-row="feat"]')).not.toBeNull();
  });

  it('workspace bands with no project in the scope are hidden', async () => {
    await mount(scoped(local('/w/alpha')));
    expect(bands()).toEqual(['Acme']);
  });

  it('a scope that matches no project shows the empty note', async () => {
    await mount(scoped(local('/nowhere')));
    expect(listed()).toEqual([]);
    expect(document.querySelector('[data-host-scope-empty]')).not.toBeNull();
    expect(document.querySelector('[data-workspace-band]')).toBeNull();
  });

  it('a projectsScope message narrows in place, a later one replaces it, and null restores the full list', async () => {
    const page = await mount('?view=sidebar');
    const send = async (scope: unknown) => { page.host.deliver({ cc: 1, type: 'projectsScope', scope }); await act(async () => {}); await settle(); };
    await send(local('/x'));
    expect(listed()).toEqual(['other']);
    await send(local('/w/wtp'));
    expect(listed()).toEqual(['wtp']);
    await send(null);
    expect(listed()).toEqual(['alpha', 'alphabet', 'boxDefault', 'boxR1', 'other', 'wtp']);
  });

  it('a malformed projectsScope message changes nothing', async () => {
    const page = await mount(scoped(local('/x')));
    for (const scope of [{ system: 'local', paths: [] }, 'x', { system: '', remoteId: null, paths: [] }]) {
      page.host.deliver({ cc: 1, type: 'projectsScope', scope });
      await act(async () => {});
    }
    await settle();
    expect(listed()).toEqual(['other']);
  });

  it('an invalid projectsScope option lists every project', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mount('?view=sidebar&projectsScope=%7Bnope');
    expect(listed()).toEqual(['alpha', 'alphabet', 'boxDefault', 'boxR1', 'other', 'wtp']);
  });

  it('a typed query filters within the scope, and Clear filter keeps the scope', async () => {
    await mount(scoped(local('/w')));
    act(() => { setQuery('zzznomatch'); });
    await settle();
    expect(listed()).toEqual([]);
    fireEvent.click(document.querySelector('[data-filter-empty] button')!);
    await settle();
    expect(listed(), 'the scope still applies; /x/other stays hidden').toEqual(['alpha', 'alphabet', 'wtp']);
    act(() => { setQuery('other'); });
    await settle();
    expect(listed(), 'a query never widens the scope').toEqual([]);
  });

  it('a workspace-name query keeps a member-less band only without a scope', async () => {
    await mount('?view=sidebar');
    act(() => { setQuery('empty'); });
    await settle();
    expect(bands(), 'control: unscoped, the name hit keeps the empty workspace').toContain('Empty');
    endPage();
    await mount(scoped(local('/w')));
    for (const q of ['beta', 'empty']) {
      act(() => { setQuery(q); });
      await settle();
      expect(bands(), `${q}: no in-scope project, no band`).toEqual([]);
    }
  });

  it('an owner filter applies on top of the scope', async () => {
    const f = baseFleet();
    f.projects[0] = { ...f.projects[0], path: '/in/solo' };
    f.projects[1] = { ...f.projects[1], path: '/in/mixed' };
    await mountPage(scoped(local('/in/solo')), { f, lens: 'projects', ui: { expandedWorkspaces: ['Acme'], filter: 'cond-a' } });
    expect(listed(), 'cond-a owns solo, mixed and main; only solo is in scope').toEqual(['solo']);
  });

  it('the Conductors lens lists the same rows with a scope that hides every project', async () => {
    const rows = () => [...document.querySelectorAll('[data-conductor], [data-session-row]')].map((e) => e.getAttribute('data-conductor') ?? e.getAttribute('data-session-row'));
    await mountPage('?view=sidebar', { f: baseFleet(), lens: 'conductors' });
    const unscoped = rows();
    endPage();
    await mountPage(scoped(local('/nowhere')), { f: baseFleet(), lens: 'conductors' });
    expect(unscoped.length).toBeGreaterThan(0);
    expect(rows()).toEqual(unscoped);
  });

  it('a typed query loads no session list of a project outside the scope', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const page = await mount(scoped(local('/w')), {
        routes: {
          'GET /api/projects/wtp/sessions': () => ({ json: [disk('S0', 'main work')] }),
          'GET /api/projects/wtp/worktrees/feat/sessions': () => ({ json: [disk('S1', 'feature work')] }),
          'GET /api/projects/other/sessions': () => ({ json: [disk('S2', 'elsewhere')] }),
        },
      });
      act(() => { setQuery('work'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await settle();
      expect(page.calls.some((c) => c.url.startsWith('/api/projects/wtp/')), 'precondition: the loader runs for in-scope places').toBe(true);
      expect(page.calls.filter((c) => c.url.startsWith('/api/projects/other/'))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  describe('a host scope change during a typed query', () => {
    beforeEach(resetSessionSearch); // the loader's attempted-places memory is module state
    const N = 6;
    const names = Array.from({ length: N }, (_, i) => `q${i + 1}`);
    const fleetOf = (): Fleet => ({
      projects: names.map((n) => proj(n, { path: `/w/${n}`, sessions: { count: 1, archivedCount: 0, handCount: 1, lastActivity: 1 } })),
      workspaces: [], instances: [], conductSessions: [], conductorSpawns: {},
    });
    const sessionCalls = (page: { calls: { url: string }[] }) => page.calls.map((c) => c.url).filter((u) => /^\/api\/projects\/q\d\/sessions/.test(u));
    const sendScope = async (page: { host: { deliver(d: unknown): void } }, scope: unknown) => {
      page.host.deliver({ cc: 1, type: 'projectsScope', scope });
      await act(async () => {});
      await settle();
    };
    const mountClosed = (search: string, routes: Record<string, () => any>) => mountPage(search, { f: fleetOf(), lens: 'projects', routes, ui: { collapsedProjects: names } });

    it('a narrowing message drops loads still queued for projects it hides', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const gate = held<{ json: unknown }>();
        const page = await mountClosed(scoped(local('/w')), { 'GET /api/projects/q': () => gate.answer });
        act(() => { setQuery('work'); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(sessionCalls(page), 'precondition: the loader is capped, so the last projects wait in the queue').toHaveLength(4);
        await sendScope(page, local('/w/q1'));
        gate.release({ json: [] });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        await settle();
        expect(sessionCalls(page).filter((u) => /q[56]/.test(u)), 'queued loads for hidden projects never start').toEqual([]);
      } finally { vi.useRealTimers(); }
    });

    it('a widening or null message plans loads for the projects it newly lists', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const page = await mountClosed(scoped(local('/w/q1')), { 'GET /api/projects/q': () => ({ json: [] }) });
        act(() => { setQuery('work'); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        await settle();
        expect(sessionCalls(page).every((u) => u.includes('/q1/')), 'precondition: only q1 is loaded').toBe(true);
        await sendScope(page, local('/w/q2'));
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(sessionCalls(page).some((u) => u.includes('/q2/')), 'a replacing scope loads the newly listed project').toBe(true);
        await sendScope(page, null);
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(sessionCalls(page).some((u) => u.includes('/q6/')), 'null lists everything, so everything loads').toBe(true);
      } finally { vi.useRealTimers(); }
    });
  });
});
