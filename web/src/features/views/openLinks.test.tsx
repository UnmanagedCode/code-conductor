// `#open/` links in the real App's plugin host: from the shown plugin frame (the bridge's `openLink`) they are
// dispatched in cc's document — the picker shows over cc, a hidden frame's link is ignored — and a routed result opens
// in the dock while it shows, from the frame and from the transcript alike. Nothing shows the plugin error overlay.
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/features/session/SessionView', () => ({ SessionView: () => <div data-view="session" /> }));
vi.mock('@/features/dialogs/DialogsHost', () => ({ DialogsHost: () => null }));

import { DOCK_CATALOG, dockSplit, endHost, go, keepRow, mountApp, net, plainRow, postFrom, residentFrame, resetHost, sessionShown, sharedFrame, standInWindow, type StandIn } from './test/pluginHost';
import { settle } from '@/test/settle';
import { Markdown } from '@/components/Markdown';
import { clickLink } from '@/test/linkClick';
import { dockStore, readDockState } from './dock';
import { overlayStore } from './plugins';
import { closeHandlerPicker } from '@/features/links/OpenWithHost';

const ANCHOR = '#session=sess-1';
const OPEN = '#open/file/?path=/r/a.ts&line=3';
const H = (id: string) => ({ id, name: `Name ${id}`, navLabel: null, icon: null });
const queryWith = (handlers: unknown[], asked = handlers.length) => () => ({ json: { target: {}, label: '/r/a.ts:3', asked, handlers } });

async function openLink(win: StandIn, href: unknown) {
  postFrom(win, { cc: 1, type: 'openLink', href });
  await settle();
}
async function clickLinkTo(href: string) {
  const { container, unmount } = render(<Markdown text={`[Open](${href})`} />);
  const handled = clickLink(container.querySelector('a')!);
  unmount();
  await settle();
  return handled;
}
const linkRoutes = () => net.linkCalls.map(([r]) => r);

beforeEach(() => {
  localStorage.clear();
  dockStore.set(readDockState());
  resetHost(`/${ANCHOR}`);
  net.catalog = DOCK_CATALOG;
  net.status = { alpha: plainRow(), beta: keepRow() };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
});
afterEach(async () => {
  closeHandlerPicker();
  vi.restoreAllMocks();
  await go(ANCHOR);
  await endHost();
});

describe('an #open link from a plugin page', () => {
  // Pins: the shown frame's `#open` link is queried on the server and the picker shows in cc's document, over the plugin.
  it('from the shown frame → query, and the picker over cc', async () => {
    net.links.query = queryWith([H('alpha'), H('beta')]);
    await mountApp();
    await go('#plugin/alpha/');
    const win = standInWindow(sharedFrame()!);
    await openLink(win, `http://cc.internal/${OPEN}`);
    expect(net.linkCalls).toEqual([['query', { verb: 'open', kind: 'file', params: { path: '/r/a.ts', line: '3' } }]]);
    const dialog = await screen.findByRole('dialog', { name: 'Open file with…' });
    expect(sharedFrame()!.contains(dialog)).toBe(false);
    expect(screen.getByRole('button', { name: 'Name beta' })).toBeTruthy();
    expect(location.hash).toBe('#plugin/alpha/');
  });

  // Pins: a hidden resident frame's `#open` link is ignored — nothing is asked.
  it('from a hidden resident frame → ignored', async () => {
    net.links.query = queryWith([H('alpha')]);
    await mountApp();
    await go('#plugin/beta/');
    await go('#plugin/alpha/');
    const hidden = residentFrame('beta')!;
    expect(hidden.hidden).toBe(true);
    await openLink(standInWindow(hidden), OPEN);
    expect(net.linkCalls).toEqual([]);
  });

  // Pins: no handler or a server refusal is a toast only: the frame stays as it was and the plugin error overlay never shows.
  it.each([
    ['no handler', () => ({ json: { target: {}, label: '/r/a.ts:3', asked: 0, handlers: [] } })],
    ['a refusal', () => ({ status: 404, json: { error: "project 'p' not found", code: 'PROJECT_UNKNOWN' } })],
  ])('%s never shows the overlay', async (_name, query) => {
    net.links.query = query;
    await mountApp();
    await go('#plugin/alpha/');
    const frame = sharedFrame()!;
    const src = frame.getAttribute('src');
    await openLink(standInWindow(frame), OPEN);
    expect(linkRoutes()).toEqual(['query']);
    expect(overlayStore.get().overlay).toBeNull();
    expect(sharedFrame()).toBe(frame);
    expect(frame.getAttribute('src')).toBe(src);
    expect(location.hash).toBe('#plugin/alpha/');
  });
});

describe('a routed #open result while the dock shows a plugin', () => {
  beforeEach(() => {
    net.links.query = queryWith([H('beta')]);
    net.links.open = () => ({ json: { result: 'route', hash: '#plugin/beta/edit?f=1' } });
  });

  // Pins: from the docked frame, the handler's route opens in the dock with no route or history change.
  it('from the frame → in the dock', async () => {
    await mountApp();
    await dockSplit('alpha');
    const before = history.length;
    await openLink(standInWindow(sharedFrame()!), OPEN);
    expect(linkRoutes()).toEqual(['query', 'open']);
    expect(dockStore.get()).toMatchObject({ id: 'beta', subpath: '/edit?f=1' });
    expect(location.hash).toBe(ANCHOR);
    expect(history.length).toBe(before);
    expect(sessionShown()).toBe(true);
  });

  // Pins: from the transcript, the handler's route opens in the dock the same way.
  it('from the transcript → in the dock', async () => {
    await mountApp();
    await dockSplit('alpha');
    const before = history.length;
    expect(await clickLinkTo(OPEN)).toBe(true);
    await settle();
    expect(dockStore.get()).toMatchObject({ id: 'beta', subpath: '/edit?f=1' });
    expect(location.hash).toBe(ANCHOR);
    expect(history.length).toBe(before);
    expect(overlayStore.get().overlay).toBeNull();
  });
});
