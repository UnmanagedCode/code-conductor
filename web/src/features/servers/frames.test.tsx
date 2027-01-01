// The frames of a host page (docs/components/servers-ui.md) with a stand-in page behind each: when a frame exists, when
// its page counts as there, what each side is told, and whose messages count (docs/embedding.md → Server page).
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { setFocus } from '@shared/focus';
import { setUiMode } from '@shared/viewOnly';
import { frameAs, unframe } from '@/test/embedHost';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { ccPageStore } from '@/state/ccPage';
import { selectFromMenu } from './actions';
import { openAgain, openMenuOf, startServerFrames } from './frames';
import { openServerAt, selectServer, selectedStore, startServerPlaces } from './places';
import { ServerFrames } from './ServerFrames';
import { startServerPage } from './serverPage';
import { serversStore } from './store';
import { A, B, frameOf, OWN, renameOwn, row, setServers, standIn, type StandIn } from './test/servers';

const actions = { select: vi.fn(), manage: vi.fn() };
let stops: (() => void)[] = [];
let media: ReturnType<typeof stubMediaFeatures>;

function mount(hash = '') {
  history.replaceState(null, '', `/${hash}`);
  stops = [startServerPlaces(), startServerFrames(actions)];
  render(<TooltipProvider><ServerFrames /></TooltipProvider>);
}
const pick = (id: string | null) => act(() => selectServer(id));
/** Opens `id` and lets its page answer. */
function open(id: string): StandIn {
  pick(id);
  const page = standIn(frameOf(id));
  page.load();
  return page;
}
const pane = () => document.querySelector('[data-server-pane]')?.getAttribute('data-server-pane') ?? null;
const reachable = (id: string) => { const f = frameOf(id); return !!f && !f.inert; };
const last = <T,>(xs: T[]): T | undefined => xs.at(-1);

beforeEach(() => {
  sessionStorage.clear();
  actions.select.mockReset(); actions.manage.mockReset();
  media = stubMediaFeatures({ width: 1280 });
});
afterEach(() => {
  act(() => { for (const f of stops) f(); });
  stops = [];
  serversStore.set({ servers: [], loaded: false });
  appStore.set({ instances: [] });
  setFocus(null);
  setUiMode('full');
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('when a frame exists', () => {
  it('loaded on first use: a server has a frame once it was selected while up, and keeps it while others show', () => {
    mount();
    setServers(row(A), row(B));
    expect([frameOf(A), frameOf(B)]).toEqual([null, null]);
    open(A);
    expect(frameOf(B)).toBeNull();
    const el = frameOf(A);
    open(B);
    pick(null);
    expect(frameOf(A)).toBe(el);
    expect([reachable(A), reachable(B)]).toEqual([false, false]);
  });

  it('a focus this cc learns after boot closes every server\'s page, and none opens again', () => {
    mount();
    setServers(row(A), row(B));
    open(A);
    open(B);
    act(() => setFocus({ sessionId: 'root-1' }));
    expect([frameOf(A), frameOf(B), selectedStore.get().id]).toEqual([null, null, null]);
    pick(A);
    act(() => openServerAt(B, '#session=b1'));
    expect([frameOf(A), frameOf(B), selectedStore.get().id]).toEqual([null, null, null]);
  });

  it('a server that is not up has no frame until it is', () => {
    mount();
    setServers(row(A, { state: 'unreachable' }));
    pick(A);
    expect(frameOf(A)).toBeNull();
    setServers(row(A));
    expect(frameOf(A)).not.toBeNull();
  });

  // Invariant: only a real switch opens a server's menu for it; its own icon, beside the message that covers it, does not.
  it('picking the server already shown asks for no menu once its page opens; picking another does', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A), row(B));
    pick(A);
    act(() => selectFromMenu(A));
    const a = standIn(frameOf(A));
    a.load();
    expect(a.of('serverView').map((m) => m.menu)).toEqual([false]);
    act(() => selectFromMenu(B));
    const b = standIn(frameOf(B));
    b.load();
    expect(b.of('serverView').map((m) => m.menu)).toEqual([true]);
  });

  it('open again: a page that never answered is replaced by a new one at the place it had, and no other page is touched', () => {
    mount(`#server/${A}/session=a1`);
    setServers(row(A), row(B));
    const b = open(B);
    pick(A);
    const [oldA, oldB] = [frameOf(A), frameOf(B)];
    standIn(oldA).load({ ready: false });
    act(() => openAgain(A));
    expect([frameOf(A) === oldA, frameOf(B) === oldB, pane()]).toEqual([false, true, 'opening']);
    expect(frameOf(A)!.getAttribute('src')).toBe(`/servers/${A}/?view=server#session=a1`);
    standIn(frameOf(A)).load();
    expect([pane(), reachable(A)]).toEqual([null, true]);
    pick(B);
    expect(last(b.of('serverView')).shown, 'the other page still answers').toBe(true);
  });

  it('a page is never replaced on its own, however slow it is and whatever its server\'s state did, nor by asking once it answered', () => {
    vi.useFakeTimers();
    try {
      mount();
      setServers(row(A));
      pick(A);
      const el = frameOf(A);
      const page = standIn(el);
      act(() => { vi.advanceTimersByTime(600_000); });
      for (const state of ['unreachable', 'checking', 'ok'] as const) setServers(row(A, { state }));
      expect([frameOf(A) === el, pane()]).toEqual([true, 'opening']);
      page.load();
      act(() => openAgain(A));
      expect([frameOf(A) === el, pane()]).toEqual([true, null]);
    } finally { vi.useRealTimers(); }
  });

  it('its address: the server\'s own mount as a server page, at the place the URL names', () => {
    mount(`#server/${A}/session=a1`);
    setServers(row(A));
    expect(frameOf(A)!.getAttribute('src')).toBe(`/servers/${A}/?view=server#session=a1`);
  });

  it('never moved: a new order of the list leaves every frame node where it is', () => {
    mount();
    setServers(row(A), row(B));
    open(A); open(B);
    const before = [...document.querySelectorAll('iframe')];
    const moved = vi.fn();
    const watch = new MutationObserver(moved);
    watch.observe(document.body, { childList: true, subtree: true });
    setServers(row(B), row(A));
    const records = watch.takeRecords();
    watch.disconnect();
    expect([...document.querySelectorAll('iframe')]).toEqual(before);
    expect(records).toEqual([]);
  });

  it('an edited address is another page: the old frame goes, and the new one starts unanswered', () => {
    mount();
    setServers(row(A));
    open(A);
    const old = frameOf(A);
    setServers(row(A, { url: 'http://elsewhere.example' }));
    expect(frameOf(A)).not.toBe(old);
    expect(pane()).toBe('opening');
  });

  it('an edited name or colour is the same page', () => {
    mount();
    setServers(row(A));
    open(A);
    const el = frameOf(A);
    setServers(row(A, { name: 'Renamed', color: 'pink' }));
    expect(frameOf(A)).toBe(el);
    expect(screen.getByTitle('Renamed')).toBe(el);
    expect(pane()).toBeNull();
  });

  it('leaves the list: the frame of a server that is gone is closed', () => {
    mount();
    setServers(row(A), row(B));
    open(A); open(B);
    setServers(row(B));
    expect([frameOf(A), frameOf(B) !== null]).toEqual([null, true]);
  });
});

describe('whether the page shows', () => {
  it('covered until it answers: the pane stands over a frame whose page has not spoken', () => {
    mount();
    setServers(row(A));
    pick(A);
    expect([pane(), reachable(A)]).toEqual(['opening', false]);
    standIn(frameOf(A)).load();
    expect([pane(), reachable(A)]).toEqual([null, true]);
  });

  it('a load that brings another document covers it again, until a page answers', () => {
    mount();
    setServers(row(A));
    const page = open(A);
    page.load({ ready: false });
    expect(pane()).toBe('opening');
    page.load();
    expect(pane()).toBeNull();
  });

  it('either order: `load` after the page spoke does not cover it', () => {
    mount();
    setServers(row(A));
    const page = open(A);
    act(() => { frameOf(A)!.dispatchEvent(new Event('load')); });
    expect([pane(), page.of('serverView').length]).toEqual([null, 1]);
  });

  it('goes offline while shown: the message covers the page, which stays, and shows again by itself', () => {
    mount();
    setServers(row(A));
    open(A);
    const el = frameOf(A);
    setServers(row(A, { state: 'unreachable' }));
    expect([pane(), reachable(A), frameOf(A)]).toEqual(['unreachable', false, el]);
    setServers(row(A));
    expect([pane(), reachable(A), frameOf(A)]).toEqual([null, true, el]);
  });

  it('a new check does not cover a page that was up', () => {
    mount();
    setServers(row(A));
    open(A);
    setServers(row(A, { state: 'checking' }));
    expect([pane(), reachable(A)]).toEqual([null, true]);
  });

  it('list unread: a URL naming a server shows neither a message nor the portal as reachable', () => {
    mount(`#server/${A}`);
    expect([pane(), frameOf(A), selectedStore.get().id]).toEqual([null, null, A]);
  });
});

describe('this cc\'s own page', () => {
  const own = () => screen.getByText('own').parentElement as HTMLElement;
  const ownPage = () => render(<ServerFrames><p>own</p></ServerFrames>);

  // Invariant: it gives way exactly while a server is selected here, whatever covers that server's own page.
  it('cannot be reached while a server is selected, up or away, and can again once the portal is', () => {
    history.replaceState(null, '', '/');
    stops = [startServerPlaces(), startServerFrames(actions)];
    ownPage();
    setServers(row(A), row(B, { state: 'unreachable' }));
    const inert = [own().inert];
    for (const id of [A, B, null]) { pick(id); inert.push(own().inert); }
    expect(inert).toEqual([false, true, true, false]);
  });

  // Invariant: being hidden by a host is the host's doing. A server page that made itself inert would drop its own focus.
  it('on a server page it stays as it is before the host speaks and while the host hides it', () => {
    const host = frameAs('?view=server');
    stops = [startServerPage(), unframe];
    ownPage();
    expect([ccPageStore.get().shown, own().inert], 'before the host speaks').toEqual([false, false]);
    for (const shown of [true, false]) {
      host.deliver({ cc: 1, type: 'serverView', shown, name: 'Lab', menu: false, bar: null });
      expect([ccPageStore.get().shown, own().inert]).toEqual([shown, false]);
    }
  });
});

describe('what a page is told', () => {
  it('shown only while it is the one the user sees: selected, up, and not covered', () => {
    mount();
    setServers(row(A), row(B));
    const a = open(A);
    const shown = () => last(a.of('serverView')).shown;
    expect(shown()).toBe(true);
    setServers(row(A, { state: 'unreachable' }), row(B));
    expect(shown()).toBe(false);
    setServers(row(A), row(B));
    expect(shown()).toBe(true);
    pick(B);
    expect(shown()).toBe(false);
    pick(A);
    expect(shown()).toBe(true);
  });

  it('origin: every message names this page\'s own origin', () => {
    mount();
    setServers(row(A));
    expect(new Set(open(A).origins)).toEqual(new Set([location.origin]));
  });

  it('nothing before it answers, and only what changed after', () => {
    mount();
    setServers(row(A));
    pick(A);
    const page = standIn(frameOf(A));
    setServers(row(A, { waiting: 3 }));
    expect(page.posted).toEqual([]);
    page.load();
    const n = page.posted.length;
    setServers(row(A, { waiting: 3 }));
    expect(page.posted).toHaveLength(n);
  });

  it('bar: a narrow host lends its bar, a wide one draws it itself, and turning the device tells the page', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A, { waiting: 2, name: 'Workstation' }));
    const page = open(A);
    expect(last(page.of('serverView')).bar).toEqual({
      selected: A, canManage: true, mainWaiting: 0, servers: [{ id: A, name: 'Workstation', letters: 'aa', color: 'teal', state: 'ok', waiting: 2 }],
    });
    act(() => media.set({ width: 1280 }));
    expect(last(page.of('serverView')).bar).toBeNull();
  });

  // Invariant: a page of a cc of another version reads this message, and it knows the portal by these two spellings only.
  it('bar: the portal is spelled `main` and its count `mainWaiting` in the message, also while it is the cc shown', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A));
    pick(A);
    const page = open(A);
    act(() => selectServer(null));
    const { bar } = last(page.of('serverView'));
    expect([bar.selected, bar.mainWaiting, 'portalWaiting' in bar]).toEqual(['main', 0, false]);
  });

  it('bar: it says whether this cc can manage servers, and says so again when its mode is learned', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A));
    const page = open(A);
    expect(last(page.of('serverView')).bar.canManage).toBe(true);
    act(() => setUiMode('view'));
    expect(last(page.of('serverView')).bar.canManage).toBe(false);
  });

  it('bar: no address and no login leaves this page', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A, { hasLogin: true, detail: 'secret detail' }));
    const text = JSON.stringify(open(A).posted);
    for (const s of ['http', 'hasLogin', 'secret']) expect(text).not.toContain(s);
  });

  it('name: a rename reaches the page', () => {
    mount();
    setServers(row(A));
    const page = open(A);
    setServers(row(A, { name: 'Renamed' }));
    expect(last(page.of('serverView')).name).toBe('Renamed');
  });

  it.each([['a phone', 390], ['a wide screen', 1280]])('the portal\'s name: every open page has it, and hears a change of it (%s)', (_name, width) => {
    media.set({ width });
    mount();
    setServers(row(A));
    const page = open(A);
    expect(last(page.of('serverView')).portal).toBe(OWN);
    renameOwn('Desk');
    expect(last(page.of('serverView')).portal).toBe('Desk');
  });

  it('Back within a server sends its page there; the page\'s own moves are not sent back to it', () => {
    mount();
    setServers(row(A));
    const page = open(A);
    page.send({ type: 'serverMoved', hash: '#session=a1', view: false, from: null, push: false });
    page.send({ type: 'serverMoved', hash: '#settings', view: true, from: null, push: true });
    expect(page.of('serverPlace')).toEqual([]);
    act(() => history.back());
    expect(page.of('serverPlace')).toEqual([{ type: 'serverPlace', hash: '#session=a1', view: false, from: null }]);
  });

  it('demoted: a page left on a view is told to forget it can step back, and told again that it can on that entry', () => {
    mount();
    setServers(row(A), row(B));
    const page = open(A);
    page.send({ type: 'serverMoved', hash: '#settings', view: true, from: null, push: true });
    pick(B);
    expect(last(page.of('serverPlace'))).toEqual({ type: 'serverPlace', hash: '#settings', view: false, from: null });
    act(() => history.back());
    expect(last(page.of('serverPlace'))).toEqual({ type: 'serverPlace', hash: '#settings', view: true, from: null });
  });

  it('a place set while its page still loads is sent with the answer, before the page counts as shown', () => {
    mount();
    setServers(row(A));
    pick(A);
    const page = standIn(frameOf(A));
    act(() => openServerAt(A, '#session=a7'));
    page.load({ hash: '' });
    expect(page.posted.map((m) => [m.type, m.hash ?? m.shown])).toEqual([['serverPlace', '#session=a7'], ['serverView', true]]);
  });

  it('menu: asked once, of the page that now shows, and dropped when that server cannot show', () => {
    media.set({ width: 390 });
    mount();
    setServers(row(A), row(B, { state: 'unreachable' }));
    pick(A);
    act(() => openMenuOf(A));
    const page = standIn(frameOf(A));
    page.load();
    expect(page.of('serverView').map((m) => m.menu)).toEqual([true]);
    setServers(row(A, { waiting: 1 }), row(B, { state: 'unreachable' }));
    expect(last(page.of('serverView')).menu).toBe(false);
    pick(B);
    act(() => openMenuOf(B));
    setServers(row(A), row(B));
    const b = standIn(frameOf(B));
    b.load();
    expect(b.of('serverView').map((m) => m.menu)).toEqual([false]);
  });
});

describe('whose messages count', () => {
  const MOVE = { type: 'serverMoved', hash: '#session=x', view: false, from: null, push: false };

  it('control: the message as its page sends it moves the URL', () => {
    mount();
    setServers(row(A));
    open(A).send(MOVE);
    expect(location.hash).toBe(`#server/${A}/session=x`);
  });

  it.each([
    ['an untrusted event (a script can forge source and origin)', MOVE, { trusted: false }],
    ['a window that is no frame of this page', MOVE, { source: { postMessage() {} } }],
    ['no source', MOVE, { source: null }],
    ['another origin', MOVE, { origin: 'https://evil.example' }],
    ['a missing envelope', MOVE, { cc: undefined }],
    ['another envelope version', MOVE, { cc: 2 }],
    ['an unknown type', { ...MOVE, type: 'moved' }, {}],
    ['a hash without #', { ...MOVE, hash: 'session=x' }, {}],
    ['a hash that is no text', { ...MOVE, hash: 5 }, {}],
    ['a view that is no boolean', { ...MOVE, view: 1 }, {}],
    ['a missing from', { ...MOVE, from: undefined }, {}],
    ['a missing push', { ...MOVE, push: undefined }, {}],
  ])('ignored: %s', (_name, msg, over) => {
    mount();
    setServers(row(A));
    open(A).send(msg, over);
    expect(location.hash).toBe(`#server/${A}`);
  });

  it('a page speaks for its own server only: a hidden one\'s move leaves the URL alone', () => {
    mount();
    setServers(row(A), row(B));
    const a = open(A);
    open(B);
    a.send(MOVE);
    a.send({ type: 'serverBack' });
    expect([location.hash, selectedStore.get().id]).toEqual([`#server/${B}`, B]);
  });

  it('serverSelect: an id on the list, or the portal; anything else is ignored', () => {
    mount();
    setServers(row(A), row(B));
    const page = open(A);
    for (const server of [B, null, 's_00000000', 'main', '', undefined]) page.send({ type: 'serverSelect', server });
    expect(actions.select.mock.calls).toEqual([[B], [null]]);
  });

  it('serverManage asks for the servers page; serverShow brings the sender into view', () => {
    mount();
    setServers(row(A), row(B));
    const a = open(A);
    open(B);
    a.send({ type: 'serverManage' });
    expect(actions.manage).toHaveBeenCalledTimes(1);
    a.send({ type: 'serverShow' });
    expect(selectedStore.get().id).toBe(A);
  });
});
