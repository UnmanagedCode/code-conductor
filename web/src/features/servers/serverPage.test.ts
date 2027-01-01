// This cc as a server in another cc's page (docs/embedding.md → Server page): it never writes browser history that
// grows, reports its place, and follows what the host says about being shown and its phone menu.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFocus } from '@shared/focus';
import { onPlace, place } from '@shared/place';
import { writeSessionAnchor } from '@shared/anchor';
import { parseServerPageMessage, placeState } from '@shared/serverMessages';
import { closeView, openView, routeStore } from '@/state/route';
import { ccPageStore, isPageShown } from '@/state/ccPage';
import { uiStore } from '@/app/ui';
import { frameAs, unframe, type HostStub } from '@/test/embedHost';
import { announceServerPage, serverPageStore, startServerPage } from './serverPage';
import { A } from './test/servers';

const SERVERS = [{ id: A, name: 'Lab', letters: 'La', color: 'teal', state: 'ok', waiting: null }];
/** A bar as a message carries it, and as the page holds it. */
const BAR = { selected: A, canManage: true, mainWaiting: 1, servers: SERVERS };
const HELD_BAR = { selected: A, canManage: true, portalWaiting: 1, servers: SERVERS };
const VIEW = { cc: 1, type: 'serverView', shown: true, name: 'Lab', portal: 'Desk', menu: false, bar: null };
let host: HostStub;
let stop = () => {};
let push: ReturnType<typeof vi.spyOn>;
let popped: string[];

const start = (search = '?view=server') => { host = frameAs(search); stop = startServerPage(); };

beforeEach(() => {
  start();
  push = vi.spyOn(history, 'pushState');
  popped = [];
  const off = onPlace('popstate', () => popped.push(place.hash()));
  const stopPage = stop;
  stop = () => { off(); stopPage(); };
});
afterEach(() => {
  stop(); stop = () => {};
  vi.restoreAllMocks();
  unframe();
  uiStore.set({ sidebarOpen: false, sidebarInstant: false });
});

describe('its place', () => {
  it('one writer: a push is reported to the host, and the page\'s own history only ever replaced', () => {
    openView('#settings');
    expect(push).not.toHaveBeenCalled();
    expect(host.of('serverMoved')).toEqual([{ cc: 1, type: 'serverMoved', hash: '#settings', view: true, from: null, push: true }]);
    expect([location.hash, history.state], 'a reload of this page alone opens where it was').toEqual(['#settings', { ccView: 1 }]);
  });

  it('a session switch is reported as a replace, and writing the same place again is not reported', () => {
    writeSessionAnchor('s1');
    writeSessionAnchor('s1');
    expect(host.of('serverMoved')).toEqual([{ cc: 1, type: 'serverMoved', hash: '#session=s1', view: false, from: null, push: false }]);
  });

  it('closing a view asks the host to step back, never the browser', () => {
    const back = vi.spyOn(history, 'back');
    openView('#settings');
    closeView('s1');
    expect(back).not.toHaveBeenCalled();
    expect(host.of('serverBack')).toEqual([{ cc: 1, type: 'serverBack' }]);
  });

  it('serverPlace: the page goes there as Back would, without reporting it', () => {
    host.deliver({ cc: 1, type: 'serverPlace', hash: '#costs', view: true, from: null });
    expect([location.hash, routeStore.get().route.view, popped]).toEqual(['#costs', 'costs', ['#costs']]);
    expect(host.of('serverMoved')).toEqual([]);
  });

  it('demoted: a serverPlace for the place it has re-selects nothing, and closing the view then writes the session', () => {
    openView('#settings');
    host.deliver({ cc: 1, type: 'serverPlace', hash: '#settings', view: false, from: null });
    expect(popped).toEqual([]);
    closeView('s1');
    expect(host.of('serverBack')).toEqual([]);
    expect(location.hash).toBe('#session=s1');
  });

  it('an entry on top of a list stays one through the host: reported, and written back when the host returns to it', () => {
    const state = { ccView: 1, ccList: 1 } as const;
    place.push('#settings/plugins/library/a', state);
    const [moved] = host.of('serverMoved');
    const read = parseServerPageMessage(moved);
    expect(read?.type === 'serverMoved' && placeState(read)).toEqual(state);

    history.replaceState(null, '', '/?view=server');
    host.deliver({ ...moved, type: 'serverPlace' });
    expect([location.hash, history.state]).toEqual(['#settings/plugins/library/a', state]);
  });

  it('a place without `list`, as a cc of another version sends it, is one that is not on top of a list', () => {
    host.deliver({ cc: 1, type: 'serverPlace', hash: '#costs', view: true, from: null });
    expect([location.hash, history.state]).toEqual(['#costs', { ccView: 1 }]);
    host.deliver({ cc: 1, type: 'serverPlace', hash: '#commits', view: true, from: null, list: 'yes' });
    expect(location.hash, 'a malformed one is no message').toBe('#costs');
  });

  it('serverReady carries where the page opened', () => {
    history.replaceState(null, '', '/?view=server#session=s4');
    announceServerPage();
    expect(host.of('serverReady')).toEqual([{ cc: 1, type: 'serverReady', hash: '#session=s4' }]);
  });
});

describe('what the host says', () => {
  it('hidden until told: a page that heard nothing does not count as seen', () => {
    expect(isPageShown()).toBe(false);
    host.deliver(VIEW);
    expect([isPageShown(), ccPageStore.get().name]).toEqual([true, 'Lab']);
    host.deliver({ ...VIEW, shown: false });
    expect(isPageShown()).toBe(false);
  });

  it('menu: opens in place when asked, stays as it is when not, and closes when the page is hidden', () => {
    const drawer = () => { const { sidebarOpen, sidebarInstant } = uiStore.get(); return [sidebarOpen, sidebarInstant]; };
    host.deliver({ ...VIEW, bar: BAR });
    expect(drawer()).toEqual([false, false]);
    host.deliver({ ...VIEW, menu: true, bar: BAR });
    expect(drawer()).toEqual([true, true]);
    host.deliver({ ...VIEW, bar: BAR });
    expect(drawer()).toEqual([true, true]);
    host.deliver({ ...VIEW, shown: false, menu: true, bar: BAR });
    expect(drawer()[0]).toBe(false);
  });

  it('bar: the phone menu\'s bar is the host\'s, and gone when the host draws it itself', () => {
    host.deliver({ ...VIEW, bar: BAR });
    expect(serverPageStore.get().bar).toEqual(HELD_BAR);
    host.deliver({ ...VIEW, bar: { ...BAR, selected: 'main' } });
    expect(serverPageStore.get().bar, 'the portal is the cc shown').toEqual({ ...HELD_BAR, selected: null });
    host.deliver(VIEW);
    expect(serverPageStore.get().bar).toBeNull();
  });
});

it('the host\'s name: held also where the host draws the bar itself, and forgotten when the page stops', () => {
  host.deliver(VIEW);
  expect(serverPageStore.get().portal).toBe('Desk');
  host.deliver({ ...VIEW, portal: 'Attic' });
  expect(serverPageStore.get().portal).toBe('Attic');
  stop(); stop = () => {};
  expect(serverPageStore.get()).toEqual({ bar: null, portal: null });
});

it('a cc that names its focus only after the page said it listens is still that server: both sides\' messages work', () => {
  announceServerPage();
  setFocus({ sessionId: 'root-1' });
  host.deliver({ ...VIEW, bar: BAR });
  expect([isPageShown(), ccPageStore.get().name, serverPageStore.get().bar]).toEqual([true, 'Lab', HELD_BAR]);
  host.deliver({ cc: 1, type: 'serverPlace', hash: '#session=root-1', view: false, from: null });
  expect([location.hash, popped]).toEqual(['#session=root-1', ['#session=root-1']]);
  writeSessionAnchor('w1');
  expect(host.posted.map((p) => [p.msg.type, p.msg.hash])).toEqual([['serverReady', ''], ['serverMoved', '#session=w1']]);
  host.deliver({ ...VIEW, shown: false });
  expect(isPageShown()).toBe(false);
});

describe('every other page', () => {
  it.each([['a sidebar page', '?view=sidebar'], ['a focus page', '?focus=root-1'], ['a focus page that also asks for the server view', '?view=server&focus=root-1'], ['a framed ordinary page', '']])(
    'unchanged: %s keeps the browser\'s own history and counts as shown', (_name, search) => {
      stop();
      unframe();
      start(search);
      push.mockClear();
      place.push('#costs', null);
      announceServerPage();
      expect(push).toHaveBeenCalledTimes(1);
      expect(host.posted).toEqual([]);
      expect(isPageShown()).toBe(true);
    });
});
