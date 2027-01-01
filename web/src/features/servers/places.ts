// Which cc the page shows, and where each cc is. This page alone writes the
// browser's history, for its own cc (the portal) and for every server it frames: a
// server's place is `#server/<id>/<its own hash>`, the portal's places keep their plain
// hashes, and an entry's state is that cc's own (docs/components/servers-ui.md).
import { browserPlace, emitPlace, setPlaceBackend, type PlaceBackend, type PlaceEvent, type PlaceState } from '@shared/place';
import { subscribeFocus } from '@shared/focus';
import { tabStore } from '@shared/pageScope';
import { isServerId, parseServerHash, serverHash } from '@shared/servers';
import { createSignal, createStore } from '@/state/createStore';
import { hostPage } from '@/state/embed';
import { ccPageStore } from '@/state/ccPage';
import { syncRoute } from '@/state/route';
import { closeForSwitch } from '@/app/ui';
import { serversStore } from './store';

const PLACES_KEY = 'code-conductor:server-places';
/** The portal's key among the held places, where a server's id stands. */
const PORTAL = 'portal';

/** The server shown, or null for the portal. */
export const selectedStore = createStore<{ id: string | null }>({ id: null });
/** Bumped when a server's place changed by anything but that server's own page. */
export const placesSignal = createSignal();

/** Each cc's place, by PORTAL or server id. */
let held = new Map<string, string>();

const selected = () => selectedStore.get().id;

function readHeld(): Map<string, string> {
  try {
    const stored: unknown = JSON.parse(tabStore()?.getItem(PLACES_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return new Map();
    return new Map(Object.entries(stored).filter((e): e is [string, string] =>
      (e[0] === PORTAL || isServerId(e[0])) && typeof e[1] === 'string' && (e[1] === '' || e[1].startsWith('#'))));
  } catch { return new Map(); }
}

function persist(): void {
  try { tabStore()?.setItem(PLACES_KEY, JSON.stringify(Object.fromEntries(held))); } catch { /* storage unavailable */ }
}

/** The portal's place alone needs no storing: the URL holds it whenever no server ever showed. */
function hold(cc: string, hash: string): void {
  if (held.get(cc) === hash) return;
  held.set(cc, hash);
  if (held.size > 1) persist();
}

/** `hash` as the browser would spell it in the URL, for a place no history write normalizes. */
const spelled = (hash: string): string => (hash ? new URL(hash, location.href).hash : '');

const portalBackend: PlaceBackend = {
  hash: () => (selected() === null ? browserPlace.hash() : held.get(PORTAL) ?? ''),
  // A hidden cc has no entry of its own to step back from, so closing a view there never lands on another cc's.
  state: () => (selected() === null ? browserPlace.state() : null),
  replace(hash, state) {
    if (selected() !== null) { hold(PORTAL, spelled(hash)); return; }
    browserPlace.replace(hash, state);
    hold(PORTAL, browserPlace.hash());
  },
  push(hash, state) {
    if (selected() !== null) { hold(PORTAL, spelled(hash)); return; }
    browserPlace.push(hash, state);
    hold(PORTAL, browserPlace.hash());
  },
  back() { if (selected() === null) browserPlace.back(); },
};

/** Where server `id` should be now: its held hash, and what the current entry remembers while it is the one shown. */
export const placeOf = (id: string): { hash: string; state: PlaceState } =>
  ({ hash: held.get(id) ?? '', state: selected() === id ? browserPlace.state() : null });

/** Shows `id` (null: the portal) with the browser already at its place. `event`: what the portal's listeners hear once it is the one shown. */
function show(id: string | null, event: PlaceEvent | null = null): void {
  if (id !== null) {
    if (selected() === null) closeForSwitch();
    ccPageStore.set({ shown: false });
    selectedStore.set({ id });
    syncRoute();
  } else {
    selectedStore.set({ id });
    if (event) emitPlace(event);
    else syncRoute();
    if (!ccPageStore.get().shown) ccPageStore.set({ shown: true });
  }
  placesSignal.bump();
}

/** Whether a URL may show server `id`: this page shows other ccs at all, and the list has it or is not read yet. */
function mayShow(id: string): boolean {
  const { loaded, servers } = serversStore.get();
  return hostPage() && (!loaded || servers.some((s) => s.id === id));
}

/** The URL names a server that cannot be shown: its entry becomes the portal's place. */
function fallBackToPortal(): void {
  browserPlace.replace(held.get(PORTAL) ?? '', null);
  show(null);
}

/** The browser moved by itself: Back, Forward, an edited address. */
function onBrowserMove(type: PlaceEvent): void {
  const target = parseServerHash(browserPlace.hash());
  if (!target) {
    const hash = browserPlace.hash();
    const moved = selected() === null || hash !== held.get(PORTAL);
    hold(PORTAL, hash);
    // The portal as it was left hears nothing: its listeners would re-select, and drop a session no list carries.
    show(null, moved ? type : null);
  } else if (!mayShow(target.id)) {
    fallBackToPortal();
  } else {
    hold(target.id, target.hash);
    show(target.id);
  }
}

/** The user picks a cc (null: the portal): a new history entry at the place it was left at. Shows no server on a page that may not. */
export function selectServer(id: string | null): void {
  if (id === selected() || (id !== null && !hostPage())) return;
  browserPlace.push(id === null ? held.get(PORTAL) ?? '' : serverHash(id, held.get(id) ?? ''), null);
  show(id);
}

/** Shows server `id` at `hash`, as one new history entry; nothing on a page that may show no server. */
export function openServerAt(id: string, hash: string): void {
  if (!hostPage()) return;
  hold(id, spelled(hash));
  browserPlace.push(serverHash(id, held.get(id)!), null);
  show(id);
}

/** Server `id`'s own page moved. Only the server shown reaches the browser's history. */
export function serverMoved(id: string, hash: string, state: PlaceState, push: boolean): void {
  hold(id, hash);
  if (selected() !== id) return;
  if (push) browserPlace.push(serverHash(id, hash), state);
  else browserPlace.replace(serverHash(id, hash), state);
}

/** Server `id`'s page steps back. */
export function serverBack(id: string): void {
  if (selected() === id) browserPlace.back();
}

/** Forgets where a removed server was. */
export function dropPlace(id: string): void {
  if (held.delete(id)) persist();
}

/** Takes over the page's place on a page that may show other ccs; before the first render. Returns the stop. */
export function startServerPlaces(): () => void {
  if (!hostPage()) return () => {};
  const ac = new AbortController();
  held = readHeld();
  const target = parseServerHash(browserPlace.hash());
  if (target) hold(target.id, target.hash);
  else hold(PORTAL, browserPlace.hash());
  selectedStore.set({ id: target?.id ?? null });
  ccPageStore.set({ shown: !target });
  setPlaceBackend(portalBackend);
  syncRoute();
  for (const type of ['popstate', 'hashchange'] as const) addEventListener(type, () => onBrowserMove(type), { signal: ac.signal });
  const check = () => { const id = selected(); if (id !== null && !mayShow(id)) fallBackToPortal(); };
  ac.signal.addEventListener('abort', serversStore.subscribe(check));
  ac.signal.addEventListener('abort', subscribeFocus(check));
  return () => {
    ac.abort();
    setPlaceBackend(null);
    held = new Map();
    selectedStore.set({ id: null });
    ccPageStore.set({ shown: true });
  };
}
