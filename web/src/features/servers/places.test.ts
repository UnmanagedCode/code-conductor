// The host's places (docs/components/servers-ui.md): one page writes the browser's
// history for every cc on the address. happy-dom's history.back() is synchronous.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onPlace, place } from '@shared/place';
import { setFocus } from '@shared/focus';
import { writeSessionAnchor } from '@shared/anchor';
import { closeView, openView, routeStore } from '@/state/route';
import { ccPageStore } from '@/state/ccPage';
import { dropPlace, openServerAt, placeOf, placesSignal, selectServer, selectedStore, serverBack, serverMoved, startServerPlaces } from './places';
import { serversStore } from './store';
import { A, B, row, setServers } from './test/servers';

const KEY = 'code-conductor:server-places';
const selected = () => selectedStore.get().id;
const VIEW = { ccView: 1 } as const;

let stop = () => {};
let push: ReturnType<typeof vi.spyOn>;
let replace: ReturnType<typeof vi.spyOn>;
const boot = (hash = '') => {
  stop();
  history.replaceState(null, '', `/${hash}`);
  stop = startServerPlaces();
  push = vi.spyOn(history, 'pushState');
  replace = vi.spyOn(history, 'replaceState');
};
/** A page load at the URL the last one left: the list is unread again, this tab's storage stays. */
const reload = () => { serversStore.set({ servers: [], loaded: false }); boot(location.hash); };
const heard: string[] = [];
let off: (() => void)[] = [];

beforeEach(() => {
  sessionStorage.clear();
  boot('#session=m1');
  setServers(row(A), row(B));
  heard.length = 0;
  off = [onPlace('popstate', () => heard.push(place.hash()))];
});
afterEach(() => {
  for (const f of off) f();
  stop(); stop = () => {};
  vi.restoreAllMocks();
  setFocus(null);
  serversStore.set({ servers: [], loaded: false });
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('switching', () => {
  it('history: a switch pushes exactly one entry, at the place the target was left at and with no view to step back from', () => {
    selectServer(A);
    expect(push.mock.calls).toEqual([[null, '', `/#server/${A}`]]);
    serverMoved(A, '#session=a1', null, false);
    selectServer(null);
    expect(location.hash).toBe('#session=m1');
    selectServer(A);
    expect(location.hash).toBe(`#server/${A}/session=a1`);
    expect(push).toHaveBeenCalledTimes(3);
    expect(history.state).toBeNull();
  });

  it('history: picking the cc already shown writes nothing', () => {
    selectServer(null);
    selectServer(A);
    selectServer(A);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('Back right after a switch shows the cc the user came from, at its place, from server to server and to the portal', () => {
    selectServer(A);
    serverMoved(A, '#session=a1', null, false);
    selectServer(B);
    serverMoved(B, '#session=b1', null, false);
    history.back();
    expect([selected(), placeOf(A).hash]).toEqual([A, '#session=a1']);
    expect(placeOf(B).hash, 'B stays where it was').toBe('#session=b1');
    history.back();
    expect([selected(), place.hash()]).toEqual([null, '#session=m1']);
  });

  it('Back to the portal as it was left tells the portal\'s listeners nothing, so a read-only session it shows stays', () => {
    selectServer(A);
    history.back();
    expect(selected()).toBeNull();
    expect(heard).toEqual([]);
  });

  it('Back within the portal still reaches the portal\'s listeners, as without servers', () => {
    openView('#settings');
    history.back();
    expect(heard).toEqual(['#session=m1']);
    expect(routeStore.get().route.view).toBe('session');
  });

  it('shown: this cc counts as shown only while no server is', () => {
    expect(ccPageStore.get().shown).toBe(true);
    selectServer(A);
    expect(ccPageStore.get().shown).toBe(false);
    history.back();
    expect(ccPageStore.get().shown).toBe(true);
  });
});

describe('a hidden cc', () => {
  it('one writer: the portal\'s moves while a server is shown never touch the browser\'s history, and hold for its return', () => {
    selectServer(A);
    push.mockClear(); replace.mockClear();
    writeSessionAnchor('m2');
    openView('#costs');
    place.back();
    expect([push.mock.calls, replace.mock.calls, location.hash]).toEqual([[], [], `#server/${A}`]);
    expect(place.hash()).toBe('#costs');
    selectServer(null);
    expect(location.hash).toBe('#costs');
  });

  it('one writer: a hidden server\'s moves, pushes and steps back only change where it reopens', () => {
    selectServer(A);
    selectServer(null);
    push.mockClear(); replace.mockClear();
    const back = vi.spyOn(history, 'back');
    serverMoved(A, '#session=a9', VIEW, true);
    serverBack(A);
    expect([push.mock.calls, replace.mock.calls, back.mock.calls, location.hash]).toEqual([[], [], [], '#session=m1']);
    expect(placeOf(A)).toEqual({ hash: '#session=a9', state: null });
  });

  it('demoted: closing a view the portal had open before a switch writes the portal\'s session and never steps into a server', () => {
    openView('#settings');
    selectServer(A);
    selectServer(null);
    const back = vi.spyOn(history, 'back');
    closeView('m1');
    expect(back).not.toHaveBeenCalled();
    expect([selected(), location.hash]).toEqual([null, '#session=m1']);
  });

  it('demoted: a server\'s open view is not one to step back from while hidden, and is again on the entry that opened it', () => {
    selectServer(A);
    serverMoved(A, '#session=a1', null, false);
    serverMoved(A, '#settings', VIEW, true);
    expect(placeOf(A).state).toEqual(VIEW);
    selectServer(B);
    expect(placeOf(A)).toEqual({ hash: '#settings', state: null });
    history.back();
    expect(placeOf(A)).toEqual({ hash: '#settings', state: VIEW });
    serverBack(A);
    expect([selected(), placeOf(A)]).toEqual([A, { hash: '#session=a1', state: null }]);
  });

  it('entry state: only the cc shown has one, its own; a hidden cc has none, whatever the entry of the cc shown carries', () => {
    const FROM = { ccView: 1, ccFrom: 'q' } as const;
    const states = () => ({ portal: place.state(), a: placeOf(A).state, b: placeOf(B).state });
    openView('#settings');
    expect(states(), 'the portal shown').toEqual({ portal: VIEW, a: null, b: null });
    selectServer(A);
    serverMoved(A, '#plugin/p/', FROM, true);
    expect(history.state, 'fixture check: the entry carries a state').toEqual(FROM);
    expect(states(), 'the portal and B hidden behind A').toEqual({ portal: null, a: FROM, b: null });
    selectServer(B);
    serverMoved(B, '#settings', VIEW, true);
    expect(states(), 'the portal and A hidden behind B').toEqual({ portal: null, a: null, b: VIEW });
    selectServer(null);
    openView('#costs');
    expect(states(), 'A and B hidden behind the portal').toEqual({ portal: VIEW, a: null, b: null });
  });
});

describe('a server that is shown', () => {
  it('history: its pushes and replaces become the URL, with what the entry remembers', () => {
    selectServer(A);
    push.mockClear();
    serverMoved(A, '#session=a1', null, false);
    expect(replace.mock.calls.at(-1)).toEqual([null, '', `/#server/${A}/session=a1`]);
    serverMoved(A, '#plugin/p/', { ccView: 1, ccFrom: 'q' }, true);
    expect(push.mock.calls).toEqual([[{ ccView: 1, ccFrom: 'q' }, '', `/#server/${A}/plugin/p/`]]);
  });

  it('a notification\'s session opens as one new entry, also from another cc', () => {
    openServerAt(A, '#session=a5');
    expect(push).toHaveBeenCalledTimes(1);
    expect([selected(), location.hash, placeOf(A).hash]).toEqual([A, `#server/${A}/session=a5`, '#session=a5']);
  });
});

describe('the URL', () => {
  it('reload: the server shown and the place of every cc come back', () => {
    selectServer(B);
    serverMoved(B, '#session=b1', null, false);
    selectServer(A);
    serverMoved(A, '#settings/voice', VIEW, true);
    reload();
    expect([selected(), placeOf(A).hash, placeOf(B).hash, place.hash()]).toEqual([A, '#settings/voice', '#session=b1', '#session=m1']);
    expect(location.hash).toBe(`#server/${A}/settings/voice`);
  });

  it('unknown server: a URL naming one off the list falls back to the portal\'s place without a new entry, once the list is read', () => {
    boot('#server/s_00000000/session=x');
    expect(selected(), 'the list is known, but the check waits for its next word').toBe('s_00000000');
    setServers(row(A));
    expect([selected(), location.hash, push.mock.calls]).toEqual([null, '', []]);
  });

  it('unread list: the URL\'s server stays selected until the list says otherwise', () => {
    selectServer(A);
    reload();
    expect(selected()).toBe(A);
    setServers(row(A));
    expect(selected()).toBe(A);
  });

  it('unknown server: Back onto the entry of a server that left the list lands on the portal as it was, silently', () => {
    selectServer(A);
    selectServer(null);
    setServers(row(B));
    history.back();
    expect([selected(), location.hash, heard]).toEqual([null, '#session=m1', []]);
  });

  it('leaves the list: the portal takes the place of a server shown when it goes, and the server\'s own place is kept', () => {
    selectServer(A);
    serverMoved(A, '#session=a1', null, false);
    setServers(row(B));
    expect([selected(), location.hash]).toEqual([null, '#session=m1']);
    setServers(row(A), row(B));
    selectServer(A);
    expect(location.hash).toBe(`#server/${A}/session=a1`);
  });

  it('removal: a dropped place is gone from the tab\'s storage too', () => {
    selectServer(A);
    serverMoved(A, '#session=a1', null, false);
    expect(sessionStorage.getItem(KEY)).toContain('a1');
    dropPlace(A);
    expect(sessionStorage.getItem(KEY)).not.toContain('a1');
    expect(placeOf(A).hash).toBe('');
  });

  it('no servers: nothing is stored for a user who never opened one', () => {
    writeSessionAnchor('m7');
    openView('#costs');
    expect(sessionStorage.length).toBe(0);
  });

  it('a damaged store of places is ignored', () => {
    for (const bad of ['{', 'null', '[1]', JSON.stringify({ [A]: 5, portal: 'x', '../x': '#a' })]) {
      sessionStorage.setItem(KEY, bad);
      reload();
      expect(placeOf(A).hash, bad).toBe('');
    }
  });

  it('focus: a page whose server turns out to be a headless one shows no other cc', () => {
    selectServer(A);
    setFocus({ sessionId: 'x' });
    expect(selected()).toBeNull();
  });

  it('frames hear of every change that is not their own page\'s', () => {
    const before = placesSignal.version();
    selectServer(A);
    history.back();
    expect(placesSignal.version()).toBeGreaterThan(before + 1);
  });
});
