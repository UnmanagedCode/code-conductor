// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A8 (a framed focus page reports the session it shows — `sessionShown {sessionId, rootSessionId}` — once at first
// show and again on each change: owner chip, Workers panel, popstate; never repeated for the same session), A9
// (`showSession` switches the page in place and keeps focus mode: live → selected with a history entry; not live →
// read-only, never resumed; already shown → re-announced; unknown → nothing) and A10 (an unframed page posts nothing).
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/conversation/ConversationView', () => ({ ConversationView: () => <div data-conversation-stub /> }));

import { App } from '@/App';
import { appStore } from '@/state/app';
import { syncRoute } from '@/state/route';
import { startController, stopController } from '@/app/controller';
import { startFocusHost } from '@/app/focusHost';
import { frameAs, unframe, type HostStub } from '@/test/embedHost';
import { routeFetch, type Route } from '@/test/routeFetch';
import { conductor, worker } from '@/test/sidebarFleet';
import { setFocus } from '@shared/focus';
import { settle } from '@/test/settle';

let stopHost: (() => void) | null = null;

const L = conductor('L', { title: 'Lead' });
const LW = worker('LW', 'L', 'alpha', null, { callerInstanceId: 'i-L', title: 'Worker one' });
const LW2 = worker('LW2', 'L', 'alpha', null, { callerInstanceId: 'i-L', title: 'Worker two' });
const OTHER = conductor('O', { title: 'Other' });

/** A framed `?focus=` page over the real controller and the host publisher; the focused session is `show`. */
async function mount({ search = '?focus=LW', show = 'i-LW', routes = {}, framed = true }: { search?: string; show?: string | null; routes?: Record<string, Route>; framed?: boolean } = {}) {
  // A route matches on its prefix in key order, so a test's specific routes come before the catch-all.
  const calls = routeFetch({
    ...routes,
    'GET /api/plugins': () => ({ json: { rows: [] } }),
    'GET /api/health': () => ({ json: { capabilities: {}, uiMode: 'full' } }),
    'GET /api/sessions/': (_b, url) => (url.endsWith('/workers') ? { json: { workers: [] } } : { status: 404, json: {} }),
  });
  appStore.set({
    connection: 'open', everDropped: false, activeId: null, ended: null, pristine: null, sidebarStatus: null,
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [L, LW, LW2, OTHER].map((i) => ({ ...i, lastResponseAt: 1 })),
  });
  let host: HostStub;
  if (framed) host = frameAs(search);
  else { history.replaceState(null, '', `/${search}`); host = { posted: [], of: () => [], deliver() {}, stop() {} }; }
  syncRoute();
  startController();
  stopHost = startFocusHost();
  render(<App />);
  await settle();
  if (show) await act(async () => { appStore.set({ activeId: show }); });
  await settle();
  return { host, calls };
}
const shown = (host: HostStub) => host.of('sessionShown').map((m) => `${m.sessionId}<${m.rootSessionId}`);

beforeEach(() => { history.replaceState(null, '', '/'); });
afterEach(() => {
  cleanup();
  stopHost?.();
  stopHost = null;
  stopController();
  unframe();
  vi.restoreAllMocks();
  appStore.set({ activeId: null, ended: null });
});

describe('sessionShown (A8)', () => {
  it('is posted once for the first shown session, with its tree\'s root, to the parent\'s origin', async () => {
    const { host } = await mount();
    expect(shown(host)).toEqual(['LW<L']);
    expect(host.posted[0]?.origin).toBe('https://host.example');
  });

  it('a top-level session is its own root', async () => {
    const { host } = await mount({ search: '?focus=L', show: 'i-L' });
    expect(shown(host)).toEqual(['L<L']);
  });

  it('is posted again after the owner chip, the Workers panel and a popstate move the page', async () => {
    const { host } = await mount();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back to Lead' })); });
    await settle();
    expect(shown(host)).toEqual(['LW<L', 'L<L']);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Worker two/ })); });
    await settle();
    expect(shown(host)).toEqual(['LW<L', 'L<L', 'LW2<L']);
    expect(location.search, 'the page stays in focus mode').toBe('?focus=LW');
    await act(async () => { history.back(); });
    await settle();
    expect(shown(host)).toEqual(['LW<L', 'L<L', 'LW2<L', 'L<L']);
  });

  it('is not repeated when the same session appears under another instance id', async () => {
    const { host } = await mount();
    await act(async () => { appStore.set({ instances: [...appStore.get().instances, { ...LW, id: 'i-LW-again' }], activeId: 'i-LW-again' }); });
    await settle();
    expect(shown(host)).toEqual(['LW<L']);
  });

  it('an ended pane\'s root comes from the server\'s recorded lineage', async () => {
    const { host } = await mount({
      show: null,
      routes: { 'GET /api/sessions/GONE/spawner': () => ({ json: { conducted: true, parentSessionId: 'L', rootSessionId: 'L' } }) },
    });
    await act(async () => { appStore.set({ activeId: 'ended:GONE', ended: { id: 'ended:GONE', project: 'alpha', sessionId: 'GONE', status: 'exited', mode: 'plan', ended: { source: 'session', worktreeName: null } } as any }); });
    await settle();
    expect(shown(host)).toEqual(['GONE<L']);
  });

  it('a failed root lookup posts nothing', async () => {
    const { host } = await mount({ show: null, routes: { 'GET /api/sessions/GONE/spawner': () => ({ status: 500, json: { error: 'boom' } }) } });
    const toast = await import('@/ui/feedback');
    const error = vi.spyOn(toast.toast, 'error').mockImplementation(() => '' as never);
    await act(async () => { appStore.set({ activeId: 'ended:GONE', ended: { id: 'ended:GONE', project: 'alpha', sessionId: 'GONE', status: 'exited', mode: 'plan', ended: { source: 'session', worktreeName: null } } as any }); });
    await settle();
    expect(shown(host)).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('showSession (A9)', () => {
  const show = async (host: HostStub, sessionId: unknown) => { host.deliver({ cc: 1, type: 'showSession', sessionId }); await act(async () => {}); await settle(); };

  it('a live session is selected with a history entry, focus mode stays, then sessionShown follows', async () => {
    const { host } = await mount();
    const push = vi.spyOn(history, 'pushState');
    await show(host, 'LW2');
    expect(appStore.get().activeId).toBe('i-LW2');
    expect(push).toHaveBeenCalled();
    expect(location.search).toBe('?focus=LW');
    expect(location.hash).toBe('#session=LW2');
    expect(shown(host)).toEqual(['LW<L', 'LW2<L']);
  });

  it('a session that is not live opens read-only and is never resumed', async () => {
    const { host, calls } = await mount({
      routes: {
        'GET /api/sessions/OLD/pristine': () => ({ status: 404, json: {} }),
        'GET /api/sessions/OLD/locate': () => ({ json: { project: 'alpha', worktreeName: null, archived: false } }),
        'GET /api/sessions/OLD/spawner': () => ({ json: { conducted: true, parentSessionId: 'L', rootSessionId: 'L' } }),
      },
    });
    await show(host, 'OLD');
    expect(appStore.get().ended?.sessionId).toBe('OLD');
    expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/instances')).toEqual([]);
    expect(location.search).toBe('?focus=LW');
    expect(shown(host)).toEqual(['LW<L', 'OLD<L']);
  });

  it('the session already shown is announced again', async () => {
    const { host } = await mount();
    await show(host, 'LW');
    expect(shown(host)).toEqual(['LW<L', 'LW<L']);
  });

  it('an unknown session changes nothing and announces nothing', async () => {
    const { host } = await mount();
    await show(host, 'NOPE');
    expect(appStore.get().activeId).toBe('i-LW');
    expect(shown(host)).toEqual(['LW<L']);
  });

  it('a malformed or foreign message does nothing', async () => {
    const { host } = await mount();
    await show(host, '../x');
    host.deliver({ cc: 1, type: 'showSession', sessionId: 'LW2' }, { origin: 'https://evil.example' });
    await settle();
    expect(appStore.get().activeId).toBe('i-LW');
  });
});

describe('a server page', () => {
  // Invariant: a server page whose cc names a focus is not a focus page: no session is reported, and no root looked up for a report nobody gets.
  it('reports no session and looks none up when its cc names a focus', async () => {
    const { host, calls } = await mount({ search: '?view=server', show: null, routes: { 'GET /api/sessions/GONE/spawner': () => ({ status: 500, json: { error: 'boom' } }) } });
    await act(async () => { setFocus({ sessionId: 'GONE' }); });
    await act(async () => { appStore.set({ activeId: 'ended:GONE', ended: { id: 'ended:GONE', project: 'alpha', sessionId: 'GONE', status: 'exited', mode: 'plan', ended: { source: 'session', worktreeName: null } } as any }); });
    await settle();
    expect(host.posted).toEqual([]);
    expect(calls.filter((c: any) => JSON.stringify(c).includes('/spawner'))).toEqual([]);
  });
});

describe('an unframed page (A10)', () => {
  it('posts nothing and listens for nothing', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const post = vi.spyOn(window, 'postMessage');
    const { host } = await mount({ framed: false });
    await act(async () => { appStore.set({ activeId: 'i-LW2' }); });
    await settle();
    expect(host.posted).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    expect(add.mock.calls.filter(([t]) => t === 'message')).toEqual([]);
  });
});
