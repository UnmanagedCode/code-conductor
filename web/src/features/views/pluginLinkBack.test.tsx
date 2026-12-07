// Back from a plugin link to the page that linked, on the mounted App. Beside the session the dock keeps an in-memory back stack
// (no history entry); in the full view the link pushes a view entry remembering the plugin it left (`ccFrom`). The bar's
// "Back to <plugin>" control, Escape in the full view and the browser's Back all return to the page the link left.
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import '@/test/browserHash';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/features/session/SessionView', () => ({ SessionView: () => <div data-view="session" /> }));
vi.mock('@/features/dialogs/DialogsHost', () => ({ DialogsHost: () => null }));

import { column, columnButtons, DOCK_CATALOG, dockSplit, endHost, go, keepRow, mountApp, navigate, net, pickApp, plainRow, postFrom, postRoute, pressColumn, residentFrame, resetHost, sessionShown, sharedFrame, standInWindow, viewOpen, type StandIn } from './test/pluginHost';
import { settle } from '@/test/settle';
import { Markdown } from '@/components/Markdown';
import { clickLink } from '@/test/linkClick';
import { dockCollapsedStore, dockStore, readDockState } from './dock';
import { dockBackStore } from './dockBack';
import { refreshCatalog, type PluginRow } from './plugins';

const ANCHOR = '#session=sess-1';
const GAMMA: PluginRow = { id: 'gamma', name: 'Gamma', enabled: true, hasFrontend: true, frontendKeepAlive: false, state: 'ready' };
const OPEN = '#open/file/?path=/r/a.ts&line=3';

const happyDOM = () => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
let viewport = { width: 0, height: 0 };

async function openLink(win: StandIn, href: unknown) {
  postFrom(win, { cc: 1, type: 'openLink', href });
  await settle();
}
async function clickLinkTo(href: string) {
  const { container, unmount } = render(<Markdown text={`[Open](${href})`} />);
  clickLink(container.querySelector('a')!);
  unmount();
  await settle();
}
/** The column's Back controls (their aria-labels). */
const backs = () => columnButtons().filter((l) => l?.startsWith('Back to'));
const escape = async () => { await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); }); await settle(); };
async function reread(rows: PluginRow[]) {
  net.catalog = rows;
  await act(async () => { await refreshCatalog(); });
  await settle();
}
/** Alpha docked, its page at `/a`, then a frame link to beta; returns alpha's window. */
async function dockAlphaThenBeta() {
  await mountApp();
  await dockSplit('alpha');
  const win = standInWindow(sharedFrame()!);
  postRoute(win, '/a');
  await openLink(win, '#plugin/beta/x');
  return win;
}
/** Alpha in the full view at `/a`, then a frame link to beta; returns alpha's window. */
async function fullAlphaThenBeta(href = '#plugin/beta/x') {
  await mountApp();
  await go('#plugin/alpha/');
  const win = standInWindow(sharedFrame()!);
  postRoute(win, '/a');
  await openLink(win, href);
  return win;
}

beforeEach(() => {
  viewport = { width: window.innerWidth, height: window.innerHeight };
  localStorage.clear();
  dockStore.set(readDockState());
  resetHost(`/${ANCHOR}`);
  net.catalog = [...DOCK_CATALOG, GAMMA];
  net.status = { alpha: plainRow(), beta: keepRow(), gamma: plainRow() };
});
afterEach(async () => {
  vi.restoreAllMocks();
  happyDOM().setViewport(viewport);
  await go(ANCHOR);
  await endHost();
});

describe('beside the session', () => {
  // Pins: a frame link to another plugin pushes the docked page on the back stack; Back restores it at the exact subpath the page last reported, with no route or history change.
  it('Back to the linking plugin restores it at its last route with no history', async () => {
    await dockAlphaThenBeta();
    expect(backs()).toEqual(['Back to Alpha']);
    const before = history.length;
    await pressColumn('Back to Alpha');
    expect(dockStore.get()).toMatchObject({ id: 'alpha', subpath: '/a' });
    expect(sharedFrame()!.getAttribute('src')).toBe('/plugins/alpha/a');
    expect(location.hash).toBe(ANCHOR);
    expect(history.length).toBe(before);
    expect(backs()).toEqual([]);
  });

  // Pins: a keep-alive origin comes back as the same hidden-then-shown node with its src untouched and nothing posted to it.
  it('a keep-alive origin is revealed, not reloaded', async () => {
    await mountApp();
    await dockSplit('beta');
    const frame = residentFrame('beta')!;
    const betaWin = standInWindow(frame);
    postRoute(betaWin, '/deep');
    const src = frame.getAttribute('src');
    await openLink(betaWin, '#plugin/alpha/x');
    expect(frame.hidden).toBe(true);
    const posted = betaWin.posted.length;
    await pressColumn('Back to Beta');
    expect(residentFrame('beta')).toBe(frame);
    expect(frame.getAttribute('src')).toBe(src);
    expect(frame.hidden).toBe(false);
    expect(betaWin.posted.length).toBe(posted);
    expect(betaWin.posted.some((m) => (m as { type?: string }).type === 'navigate')).toBe(false);
  });

  // Pins: a chain alpha→beta→gamma unwinds one page at a time, newest first, and ends with no control.
  it('Back steps one at a time', async () => {
    await mountApp();
    await dockSplit('alpha');
    await openLink(standInWindow(sharedFrame()!), '#plugin/beta/');
    await openLink(standInWindow(residentFrame('beta')!), '#plugin/gamma/');
    expect(backs()).toEqual(['Back to Beta']);
    await pressColumn('Back to Beta');
    expect(backs()).toEqual(['Back to Alpha']);
    await pressColumn('Back to Alpha');
    expect(backs()).toEqual([]);
    expect(dockStore.get().id).toBe('alpha');
  });

  // Pins: a frame link to the docked plugin itself steers its frame and pushes nothing.
  it('a same-plugin link adds no Back', async () => {
    await mountApp();
    await dockSplit('alpha');
    const win = standInWindow(sharedFrame()!);
    await openLink(win, '#plugin/alpha/inner');
    expect(backs()).toEqual([]);
    expect(win.posted.at(-1)).toEqual(navigate('/inner'));
  });

  // Pins: the stack clears when the docked plugin changes by a switcher pick, a transcript link, Conductor, or Expand; none of them leaves a Back.
  it('a switcher pick clears the stack', async () => {
    await dockAlphaThenBeta();
    await pickApp('gamma');
    expect(backs()).toEqual([]);
    await pickApp('beta');
    expect(backs()).toEqual([]);
  });
  it('a transcript link to another plugin clears the stack', async () => {
    await dockAlphaThenBeta();
    await clickLinkTo('#plugin/gamma/');
    expect(dockStore.get().id).toBe('gamma');
    expect(backs()).toEqual([]);
    await pickApp('beta');
    expect(backs()).toEqual([]);
  });
  it('Conductor clears the stack', async () => {
    await dockAlphaThenBeta();
    await pickApp('conductor');
    expect(dockStore.get().id).toBeNull();
    expect(dockBackStore.get().stack).toEqual([]);
  });
  it('Expand to full view clears the stack and the full view has no Back', async () => {
    await dockAlphaThenBeta();
    await pressColumn('Expand to full view');
    expect(dockBackStore.get().stack).toEqual([]);
    expect(location.hash.startsWith('#plugin/beta/')).toBe(true);
    expect(backs()).toEqual([]);
  });

  // Pins: collapsing to the rail and expanding it keeps the stack.
  it('Collapse then Expand keeps Back', async () => {
    await dockAlphaThenBeta();
    await pressColumn('Collapse plugin dock');
    expect(column()!.getAttribute('data-dock-mode')).toBe('rail');
    await pressColumn('Expand plugin dock');
    expect(backs()).toEqual(['Back to Alpha']);
  });

  // Pins: an origin removed from the catalog is not offered (a lone one hides the control), and a multi-hop Back skips it to the newest listed page, leaving an empty stack.
  it('an unlisted origin is skipped', async () => {
    await dockAlphaThenBeta();
    await reread([DOCK_CATALOG[1], GAMMA]);
    expect(backs()).toEqual([]);
    await reread([...DOCK_CATALOG, GAMMA]);
    await openLink(standInWindow(residentFrame('beta')!), '#plugin/gamma/');
    await reread([DOCK_CATALOG[0], GAMMA]);
    expect(backs()).toEqual(['Back to Alpha']);
    await pressColumn('Back to Alpha');
    expect(dockStore.get().id).toBe('alpha');
    expect(dockBackStore.get().stack).toEqual([]);
  });
});

describe('in the full view', () => {
  // Pins: the link pushes one entry {ccView:1, ccFrom}; Back to the origin steps history back (one history.back) onto the origin's page at its route, and no split coexists.
  it('a link pushes an entry that Back returns through', async () => {
    await mountApp();
    await go('#plugin/alpha/');
    const win = standInWindow(sharedFrame()!);
    postRoute(win, '/a');
    const before = history.length;
    await openLink(win, '#plugin/beta/x');
    expect(history.length).toBe(before + 1);
    expect(history.state).toEqual({ ccView: 1, ccFrom: 'alpha' });
    expect(backs()).toEqual(['Back to Alpha']);
    const back = vi.spyOn(history, 'back');
    await pressColumn('Back to Alpha');
    expect(back).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#plugin/alpha/a');
    expect(sharedFrame()!.getAttribute('src')).toBe('/plugins/alpha/a');
    expect(dockStore.get().id).toBeNull();
  });

  // Pins: Escape goes Back to the origin where Collapse shows.
  it('Escape goes back to the origin', async () => {
    await fullAlphaThenBeta();
    expect(columnButtons()).toContain('Collapse plugin dock');
    await escape();
    expect(location.hash).toBe('#plugin/alpha/a');
  });

  // Pins: the browser's own Back lands on the origin's full view with no dock set.
  it('browser Back returns to the origin', async () => {
    await fullAlphaThenBeta();
    act(() => { history.back(); });
    await settle();
    expect(location.hash).toBe('#plugin/alpha/a');
    expect(backs()).toEqual([]);
    expect(dockStore.get().id).toBeNull();
  });

  // Pins: Collapse from a linked entry lands on the session (the anchor is written, not history stepped back) with the linked plugin collapsed in the rail.
  it('Collapse from a linked page reaches the session', async () => {
    await fullAlphaThenBeta();
    await pressColumn('Collapse plugin dock');
    expect(location.hash).toBe(ANCHOR);
    expect(dockStore.get().id).toBe('beta');
    expect(dockCollapsedStore.get().collapsed).toBe(true);
    expect(column()!.getAttribute('data-dock-mode')).toBe('rail');
  });

  // Pins: Dock to side from a linked entry lands on the session with the linked plugin in split.
  it('Dock to side from a linked page reaches the session', async () => {
    await fullAlphaThenBeta();
    await pressColumn('Dock to side');
    expect(location.hash).toBe(ANCHOR);
    expect(dockStore.get().id).toBe('beta');
    expect(column()!.getAttribute('data-dock-mode')).toBe('split');
    expect(sessionShown()).toBe(true);
  });

  // Pins: a link to the plugin already in full steers it in place with no new entry.
  it('a same-plugin link adds no entry', async () => {
    await mountApp();
    await go('#plugin/alpha/');
    const win = standInWindow(sharedFrame()!);
    const before = history.length;
    await openLink(win, '#plugin/alpha/b');
    expect(history.length).toBe(before);
    expect(location.hash).toBe('#plugin/alpha/b');
    expect(win.posted.at(-1)).toEqual(navigate('/b'));
  });

  // Pins: a routed `#open/` link from the full view remembers the linking plugin, like a view link.
  it('a routed #open link remembers the origin', async () => {
    net.links.query = () => ({ json: { target: {}, label: '/r/a.ts:3', asked: 1, handlers: [{ id: 'beta', name: 'Name beta', navLabel: null, icon: null }] } });
    net.links.open = () => ({ json: { result: 'route', hash: '#plugin/beta/edit?f=1' } });
    await fullAlphaThenBeta(`http://cc.internal/${OPEN}`);
    expect(history.state).toMatchObject({ ccFrom: 'alpha' });
    expect(backs()).toEqual(['Back to Alpha']);
  });

  // Pins: a switcher pick from the linked page replaces the entry and keeps the origin, so Back still names it.
  it('a switcher pick keeps Back to the origin', async () => {
    await fullAlphaThenBeta();
    await pickApp('gamma');
    expect(location.hash.startsWith('#plugin/gamma/')).toBe(true);
    expect(backs()).toEqual(['Back to Alpha']);
  });

  // Pins: an origin missing from the catalog hides the control.
  it('an unlisted origin hides Back', async () => {
    await fullAlphaThenBeta();
    await reread([DOCK_CATALOG[1], GAMMA]);
    expect(backs()).toEqual([]);
  });
});

describe('on a phone', () => {
  beforeEach(() => { happyDOM().setViewport({ width: 412, height: 915 }); });

  // Pins: Back sits next to Close plugin; it returns to the origin, and Close plugin keeps its Conductor meaning.
  it('Back is beside Close plugin', async () => {
    await fullAlphaThenBeta();
    expect(columnButtons()).toEqual(['Open sidebar', 'Switch app', 'Back to Alpha', 'Close plugin']);
    await pressColumn('Back to Alpha');
    expect(location.hash).toBe('#plugin/alpha/a');
    await openLink(standInWindow(sharedFrame()!), '#plugin/beta/x');
    await pressColumn('Close plugin');
    expect(location.hash).toBe(ANCHOR);
    expect(viewOpen()).toBe(false);
  });

  // Pins: a keep-alive origin in the full view is revealed by Back, not reloaded.
  it('a keep-alive origin keeps its node', async () => {
    await mountApp();
    await go('#plugin/beta/');
    const frame = residentFrame('beta')!;
    await openLink(standInWindow(frame), '#plugin/alpha/x');
    expect(frame.hidden).toBe(true);
    await pressColumn('Back to Beta');
    expect(residentFrame('beta')).toBe(frame);
    expect(frame.hidden).toBe(false);
  });
});
