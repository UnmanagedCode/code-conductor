// Every module that keeps something in browser storage, loaded as a cc forwarded at
// /servers/a/ on an address where the cc at the root already stored its own value.
// The storage rules themselves are in pageScope.test.ts.
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { hand } from '@/test/sidebarFleet';
import { SESSION_WIDTH_DEFAULT } from '@/app/sessionWidthScale';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));

const A = '/servers/a/';
const own = (name: string) => `cc@${A}:${name}`;

/** Runs the modules imported after it as a page at `pathname`. */
function goTo(pathname: string) {
  cleanup();
  vi.resetModules();
  (window as any).happyDOM.setURL(`http://h${pathname}`);
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => {
  vi.restoreAllMocks();
  goTo('/');
  (window as any).happyDOM.setURL('http://localhost:3000/');
  localStorage.clear();
  sessionStorage.clear();
});

type Loaded = { read: () => unknown; write: () => void };
type Row = { name: string; main: string; initial: unknown; tab?: true; load: () => Promise<Loaded> };

/** A width handle over one stored width, moved by the key that grows it. */
async function widthHandle(storageKey: string): Promise<Loaded> {
  const { useResizableWidth } = await import('@/lib/useResizableWidth');
  let shown = 0;
  const Handle = () => {
    const r = useResizableWidth({ storageKey, min: 100, max: 900, defaultWidth: 300, edge: 'right', label: 'Resize' });
    shown = r.width;
    return createElement('div', r.handleProps);
  };
  const { container } = render(createElement(Handle));
  return { read: () => shown, write: () => { fireEvent.keyDown(container.firstElementChild!, { key: 'ArrowRight' }); } };
}

const key = (n: string) => `code-conductor:${n}`;
const DRAFT = (text: string, savedAt = Date.now()) => JSON.stringify({ text, transcribed: false, savedAt });

const ROWS: Row[] = [
  { name: key('muted-sessions'), main: '["s1"]', initial: false, load: async () => {
    const m = await import('@/features/notifications/mutes');
    return { read: () => m.isSessionMuted('s1'), write: () => m.muteSession('s2', true) };
  } },
  { name: key('app-pins'), main: '["x"]', initial: [], load: async () => {
    const m = await import('@/features/views/appPrefs');
    return { read: () => m.appPrefsStore.get().pins, write: () => m.togglePin('y') };
  } },
  { name: key('app-recents'), main: '["x"]', initial: [], load: async () => {
    const m = await import('@/features/views/appPrefs');
    return { read: () => m.appPrefsStore.get().recents, write: () => m.recordRecentApp('y') };
  } },
  { name: key('topic-scope'), main: 'other', initial: 'all', load: async () => {
    const m = await import('@/features/topics/store');
    return { read: () => m.scopeStore.get().scope, write: () => m.setScope('other') };
  } },
  { name: key('topics-collapsed'), main: '["other"]', initial: [], load: async () => {
    const m = await import('@/features/sidebar/state');
    return { read: () => m.sidebarStore.get().collapsedTopics, write: () => m.setTopicOpen('t', false) };
  } },
  { name: key('workspaces-expanded'), main: '["w"]', initial: [], load: async () => {
    const m = await import('@/features/sidebar/state');
    return { read: () => m.sidebarStore.get().expandedWorkspaces, write: () => m.setWorkspaceOpen('v', true) };
  } },
  { name: key('other-projects-collapsed'), main: '1', initial: false, load: async () => {
    const m = await import('@/features/sidebar/state');
    return { read: () => m.sidebarStore.get().otherProjectsCollapsed, write: () => m.setOtherProjectsOpen(false) };
  } },
  { name: key('strip-folded'), main: '["finished"]', initial: 'true', load: async () => {
    const { Strip } = await import('@/features/sidebar/Strip');
    const { TooltipProvider } = await import('@/components/ui/tooltip');
    const m = { conductors: { live: [] }, instances: [hand('h', 'p')], topics: { topics: [], members: {} }, scope: 'all', unread: new Map() };
    const { container } = render(createElement(TooltipProvider, null, createElement(Strip, { m: m as never })));
    const head = () => container.querySelector('[data-strip-group="finished"] > button')!;
    return { read: () => head().getAttribute('aria-expanded'), write: () => { fireEvent.click(head()); } };
  } },
  { name: key('sidebar-lens'), main: 'projects', initial: 'conductors', load: async () => {
    const m = await import('@/app/ui');
    return { read: () => m.uiStore.get().lens, write: () => m.setLens('projects') };
  } },
  { name: key('sidebar-width'), main: '500', initial: 300, load: async () =>
    widthHandle((await import('@/features/sidebar/derive')).SIDEBAR_WIDTH_STORAGE_KEY) },
  { name: key('plugin-dock-width'), main: '500', initial: 300, load: async () =>
    widthHandle((await import('@/features/views/dock')).DOCK_WIDTH_STORAGE_KEY) },
  { name: key('plugin-dock'), main: '{"id":"x","subpath":"/","mode":"split"}', initial: { id: null, subpath: '/', mode: 'full' }, load: async () => {
    const m = await import('@/features/views/dock');
    return { read: () => m.dockStore.get(), write: () => m.dockStore.set({ mode: 'split' }) };
  } },
  { name: key('plugin-dock-collapsed'), main: 'true', initial: false, load: async () => {
    const m = await import('@/features/views/dock');
    return { read: () => m.dockCollapsedStore.get().collapsed, write: () => m.setDockCollapsed(true) };
  } },
  { name: key('session-column'), main: '{"width":1200,"full":false}', initial: SESSION_WIDTH_DEFAULT, load: async () => {
    const m = await import('@/app/sessionWidth');
    return { read: () => m.sessionWidthStore.get().width, write: () => m.setSessionWidth(700) };
  } },
  { name: key('diff-mode'), main: 'split', initial: 'unified', load: async () => {
    const m = await import('@/features/views/diffMode');
    return { read: () => m.diffModeStore.get().mode, write: () => m.setDiffMode('split') };
  } },
  { name: key('workers-show-ended'), main: '1', initial: false, load: async () => {
    const m = await import('@/features/session/endedWorkers');
    return { read: () => m.showEndedWorkersStore.get().show, write: () => m.setShowEndedWorkers(true) };
  } },
  { name: key('worker-send-ack'), main: '["s1"]', initial: false, load: async () => {
    const m = await import('@/features/composer/workerSendAck');
    return { read: () => m.isWorkerSendAcked('s1'), write: () => m.ackWorkerSend('s2') };
  } },
  { name: key('draft:s1'), main: DRAFT('main'), initial: null, load: async () => {
    const { draftStore } = await import('@/features/composer/drafts');
    return { read: () => draftStore.load('s1'), write: () => draftStore.save('s1', { text: 'a', transcribed: false }) };
  } },
  { name: 'cc:session-stash', main: 's1', initial: null, load: async () => {
    const m = await import('@shared/anchor');
    // Reading consumes the stash, so the read is the last thing a page does with it.
    return { read: () => m.consumeStashedAnchor(), write: () => { location.hash = '#session=s2'; m.stashCurrentAnchorForRelaunch(); } };
  } },
  { name: key('view-params'), main: '{"review":null,"commits":{"project":"x","worktree":null}}', initial: null, tab: true, load: async () => {
    const m = await import('@/features/views/api');
    return { read: () => m.viewStore.get().commits, write: () => m.viewStore.set({ commits: { project: 'y', worktree: null } }) };
  } },
];

describe('a cc sharing the address with the cc at the root', () => {
  it.each(ROWS)('separation: $name starts from its default, is written under this cc\'s own name, and leaves the root cc\'s value alone', async (row) => {
    const real = row.tab ? sessionStorage : localStorage;
    real.setItem(row.name, row.main);
    goTo('/');
    expect((await row.load()).read(), 'fixture check: the root cc\'s page reads its stored value').not.toEqual(row.initial);

    real.clear();
    real.setItem(row.name, row.main);
    goTo(A);
    // Watched, not only compared: a two-valued entry overwritten with the same value would look untouched.
    const touched = [vi.spyOn(real, 'setItem'), vi.spyOn(real, 'removeItem')];
    const page = await row.load();
    expect(page.read()).toEqual(row.initial);
    page.write();
    expect(real.getItem(own(row.name))).not.toBeNull();
    expect(real.getItem(row.name)).toBe(row.main);
    expect(touched.flatMap((spy) => spy.mock.calls.map(([k]) => k))).not.toContain(row.name);
  });

  it('separation: loading the drafts prunes this cc\'s expired draft and keeps the root cc\'s expired one', async () => {
    const { DRAFT_MAX_AGE_MS } = await import('@/features/composer/drafts');
    const expired = DRAFT('old', Date.now() - DRAFT_MAX_AGE_MS - 60_000);
    localStorage.setItem(key('draft:s1'), expired);
    localStorage.setItem(own(key('draft:s1')), expired);
    goTo(A);
    await import('@/features/composer/drafts');
    expect(localStorage.getItem(own(key('draft:s1')))).toBeNull();
    expect(localStorage.getItem(key('draft:s1'))).toBe(expired);
  });

  it('separation: boot removes this cc\'s legacy unread entry and not the root cc\'s', async () => {
    localStorage.setItem(key('unread'), 'main');
    localStorage.setItem(own(key('unread')), 'a');
    goTo(A);
    (await import('@/app/viewedMarker')).startViewedMarker();
    expect(localStorage.getItem(own(key('unread')))).toBeNull();
    expect(localStorage.getItem(key('unread'))).toBe('main');
  });
});
