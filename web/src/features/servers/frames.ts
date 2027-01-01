// The server pages this page frames: which exist, which answered, and the messages
// to and from them (shared/serverMessages.ts, docs/embedding.md → Server page).
import { appUrl } from '@shared/appUrl';
import { subscribeFocus } from '@shared/focus';
import { samePlaceState, type PlaceState } from '@shared/place';
import { serverPath } from '@shared/servers';
import { subscribeViewOnly } from '@shared/viewOnly';
import type { ServerRow, ServerState } from '@shared/wireRows';
import { appStore } from '@/state/app';
import { createStore } from '@/state/createStore';
import { EMBED_VIEW_PARAM, hostPage, SERVER_VIEW } from '@/state/embed';
import { barFields, parseServerPageMessage, placeFields, placeState, type ServerPageMessage, type ServerPlaceMessage, type ServerViewFields } from '@shared/serverMessages';
import { WIDE_QUERY } from '@/lib/useMediaQuery';
import { hostBar } from './bar';
import { placeOf, placesSignal, selectedStore, selectServer, serverBack, serverMoved } from './places';
import { serversStore } from './store';

export interface ServerFrame {
  /** The server and its address: an edited address is another page. */
  key: string;
  id: string;
  src: string;
  /** Counts the pages opened for it: another number is another iframe. */
  load: number;
}

/** `frames` in the order they were opened (moving an iframe reloads it); `ready` holds the keys whose current document is that server's page. */
export const framesStore = createStore<{ frames: readonly ServerFrame[]; ready: ReadonlySet<string> }>({ frames: [], ready: new Set() });

/** Why no page of the selected server shows: its state, or `opening` while its page loads. */
export type PaneState = Exclude<ServerState, 'ok'> | 'opening';

interface Live {
  el: HTMLIFrameElement | null;
  /** The document that said `serverReady`; the frame holds another one after a reload, and the proxy's refusal page says nothing. */
  readyDocument: Document | null;
  /** The place the page has, as far as this side knows. */
  known: { hash: string; state: PlaceState };
  /** The last `serverView` it was sent. */
  view: string | null;
}
const live = new Map<string, Live>();
/** The server whose phone menu opens once its page shows. */
let menuFor: string | null = null;

export const keyOf = (s: Pick<ServerRow, 'id' | 'url'>) => `${s.id} ${s.url}`;

/** What stands in for `server`'s page, or null while the page itself shows. A page that was up stays up through a new check. */
export function paneOf(server: ServerRow, ready: ReadonlySet<string>): PaneState | null {
  const { state } = server.status;
  if (state === 'ok') return ready.has(keyOf(server)) ? null : 'opening';
  if (state === 'checking' && ready.has(keyOf(server))) return null;
  return state;
}

const selectedServer = (): ServerRow | null => {
  const { id } = selectedStore.get();
  return serversStore.get().servers.find((s) => s.id === id) ?? null;
};

/** Page number `load` of `s`, at the place it is held at; it has answered nothing yet. */
function newFrame(s: ServerRow, load: number): ServerFrame {
  const { hash } = placeOf(s.id);
  live.set(keyOf(s), { el: null, readyDocument: null, known: { hash, state: null }, view: null });
  return { key: keyOf(s), id: s.id, load, src: `${appUrl(`${serverPath(s.id)}/?${EMBED_VIEW_PARAM}=${SERVER_VIEW}`)}${hash}` };
}

/** Closes the frames of servers that left the list or changed address, and opens the selected server's once it is up. A page that may show no server has none. */
function reconcile(): void {
  const servers = hostPage() ? serversStore.get().servers : [];
  const { frames, ready } = framesStore.get();
  const listed = new Set(servers.map(keyOf));
  const kept = frames.filter((f) => listed.has(f.key));
  for (const f of frames) if (!listed.has(f.key)) live.delete(f.key);
  const s = servers.find(({ id }) => id === selectedStore.get().id);
  if (s?.status.state === 'ok' && !kept.some((f) => f.key === keyOf(s))) kept.push(newFrame(s, 0));
  if (kept.length === frames.length && kept.every((f, i) => f === frames[i])) return;
  framesStore.set({ frames: kept, ready: new Set([...ready].filter((k) => listed.has(k))) });
}

function post(key: string, msg: ServerViewFields | ServerPlaceMessage): void {
  live.get(key)?.el?.contentWindow?.postMessage({ cc: 1, ...msg }, location.origin);
}

/** Brings every page that answered up to date: its place first, so it is there before it counts as seen. */
function publish(): void {
  reconcile();
  const { frames, ready } = framesStore.get();
  const server = selectedServer();
  const pane = server && paneOf(server, ready);
  const shown = server && pane === null ? keyOf(server) : null;
  const coming = pane === null || pane === 'opening' || pane === 'checking';
  if (server?.id !== menuFor || !coming) menuFor = null;
  const bar = window.matchMedia(WIDE_QUERY).matches ? null : hostBar();
  for (const { key, id } of frames) {
    const page = live.get(key)!;
    if (!ready.has(key)) continue;
    const place = placeOf(id);
    if (place.hash !== page.known.hash || !samePlaceState(place.state, page.known.state)) {
      page.known = place;
      post(key, { type: 'serverPlace', ...placeFields(place.hash, place.state) });
    }
    const { name: portal, servers } = serversStore.get();
    const { name } = servers.find((s) => s.id === id)!;
    const view = { type: 'serverView', shown: key === shown, name, portal, bar: bar && barFields(bar) } as const;
    const text = JSON.stringify(view);
    const menu = key === shown && id === menuFor;
    if (text === page.view && !menu) continue;
    page.view = text;
    if (menu) menuFor = null;
    post(key, { ...view, menu });
    // After the render that shows the frame: a hidden one takes no focus.
    if (menu) requestAnimationFrame(() => page.el?.contentWindow?.focus());
  }
}

/** Opens `id`'s own phone menu as soon as its page shows; dropped when it turns out not to be reachable. */
export function openMenuOf(id: string): void {
  menuFor = id;
  publish();
}

/**
 * The user asks for a new page where `id`'s has not opened. One that answered stays: it can hold unsent text, and a page
 * that never did was never within the user's reach. Nothing else replaces a page: the proxy's refusal page loads itself
 * again (src/servers/proxy.ts), and a slow page is only slow.
 */
export function openAgain(id: string): void {
  const s = serversStore.get().servers.find((r) => r.id === id);
  const { frames, ready } = framesStore.get();
  if (!s || ready.has(keyOf(s))) return;
  framesStore.set({ frames: frames.map((f) => (f.key === keyOf(s) ? newFrame(s, f.load + 1) : f)) });
}

export function setFrameElement(key: string, el: HTMLIFrameElement | null): void {
  const page = live.get(key);
  if (page) page.el = el;
}

const setReady = (key: string, on: boolean): void => {
  const ready = new Set(framesStore.get().ready);
  if (on) ready.add(key); else ready.delete(key);
  framesStore.set({ ready });
};

/** The iframe loaded a document: one that never said `serverReady` is not the server's page. */
export function frameLoaded(key: string): void {
  const page = live.get(key);
  if (!page || (page.readyDocument && page.el?.contentDocument === page.readyDocument)) return;
  page.readyDocument = null;
  if (framesStore.get().ready.has(key)) setReady(key, false);
}

export interface FrameActions {
  /** An icon in a server page's phone menu. */
  select(id: string | null): void;
  /** The `+` in a server page's phone menu. */
  manage(): void;
}

function handle(key: string, id: string, msg: ServerPageMessage, actions: FrameActions): void {
  const page = live.get(key)!;
  switch (msg.type) {
    case 'serverReady':
      page.readyDocument = page.el?.contentDocument ?? null;
      // A place set since the page loaded wins; the page's own moves were reported before this.
      page.known = { ...page.known, hash: msg.hash };
      page.view = null;
      setReady(key, true);
      return;
    case 'serverMoved': {
      const state = placeState(msg);
      page.known = { hash: msg.hash, state };
      serverMoved(id, msg.hash, state, msg.push);
      publish();
      return;
    }
    case 'serverBack': serverBack(id); return;
    case 'serverSelect':
      if (msg.server === null || serversStore.get().servers.some((s) => s.id === msg.server)) actions.select(msg.server);
      return;
    case 'serverManage': actions.manage(); return;
    case 'serverShow': selectServer(id); return;
  }
}

/** Starts opening frames and exchanging messages with them. Returns the stop. */
export function startServerFrames(actions: FrameActions): () => void {
  const ac = new AbortController();
  addEventListener('message', (e) => {
    // A same-origin script can dispatch a message event with any source and origin; only the browser's own delivery is trusted.
    if (!e.isTrusted || !e.source || e.origin !== location.origin) return;
    const frame = framesStore.get().frames.find((f) => live.get(f.key)?.el?.contentWindow === e.source);
    const msg = frame && parseServerPageMessage(e.data);
    if (frame && msg) handle(frame.key, frame.id, msg, actions);
  }, { signal: ac.signal });
  window.matchMedia(WIDE_QUERY).addEventListener('change', publish, { signal: ac.signal });
  for (const s of [serversStore, framesStore, placesSignal, appStore]) ac.signal.addEventListener('abort', s.subscribe(publish));
  for (const subscribe of [subscribeFocus, subscribeViewOnly]) ac.signal.addEventListener('abort', subscribe(publish));
  publish();
  return () => {
    ac.abort();
    live.clear();
    menuFor = null;
    framesStore.set({ frames: [], ready: new Set() });
  };
}
