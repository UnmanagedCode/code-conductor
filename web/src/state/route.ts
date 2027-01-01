// Hash routing. The hash names the main view: a session (`#session=<sid>`, the
// anchor a reload restores), or a full-page view — `#settings[/<section>[/<item>]]`,
// `#costs`, `#commits`, `#review`, `#plugin/<id>/<subpath>`. Full-page views are
// opened with a history push and closed with history.back(), so the browser's
// back button and Escape behave alike. A link from a plugin page to another plugin
// pushes an entry that remembers the plugin it left (`from`).
import { createStore, useStore } from './createStore';
import { readSessionAnchor, writeSessionAnchor } from '@shared/anchor';
import { appUrl } from '@shared/appUrl';
import { onPlace, place } from '@shared/place';

export type MainView = 'session' | 'settings' | 'costs' | 'commits' | 'review' | 'plugin';

export type Route = {
  view: MainView;
  /** `#session=<sid>` anchor, for view 'session'. */
  sessionId: string | null;
  /** Settings section, or the plugin id + subpath. */
  section: string | null;
  /** What a settings hash holds after its section, undecoded (Settings → Plugins names a plugin there); null for none. */
  settingsPath: string | null;
  pluginId: string | null;
  pluginPath: string;
  /** The commit history a `#commits/<project>[/<worktree>]` route names; null for plain `#commits` (its params ride in viewStore). */
  commits: { project: string; worktree: string | null } | null;
  hash: string;
};

/** `decodeURIComponent`, or null for a malformed escape. */
function decode(segment: string): string | null {
  try { return decodeURIComponent(segment); } catch { return null; }
}

/** The route a hash names; a hash with a malformed escape names no view, so it reads as the session view. */
export function parseHash(hash: string): Route {
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  const base: Route = { view: 'session', sessionId: null, section: null, settingsPath: null, pluginId: null, pluginPath: '', commits: null, hash };
  if (h === 'settings' || h.startsWith('settings/')) {
    const [, section, rest] = /^([^/]*)\/?(.*)$/s.exec(h.slice('settings/'.length))!;
    return { ...base, view: 'settings', section: section || null, settingsPath: rest || null };
  }
  if (h === 'costs') return { ...base, view: 'costs' };
  if (h === 'commits') return { ...base, view: 'commits' };
  if (h.startsWith('commits/')) {
    const [project, worktree] = h.slice('commits/'.length).split('/');
    const p = project ? decode(project) : null;
    const w = worktree ? decode(worktree) : null;
    if (p && (!worktree || w)) return { ...base, view: 'commits', commits: { project: p, worktree: w } };
  }
  if (h === 'review') return { ...base, view: 'review' };
  if (h.startsWith('plugin/')) {
    const rest = h.slice('plugin/'.length);
    const slash = rest.indexOf('/');
    const id = decode(slash < 0 ? rest : rest.slice(0, slash));
    if (id !== null) return { ...base, view: 'plugin', pluginId: id, pluginPath: slash < 0 ? '' : rest.slice(slash + 1) };
  }
  return { ...base, sessionId: readSessionAnchor() };
}

/** The host of cc's in-app link form, `http://cc.internal/#<view>`: it resolves nowhere, so only cc acts on it. */
export const CC_LINK_HOST = 'cc.internal';

/** `href` resolved against cc's page, as a link in it resolves; null when it does not parse. */
function resolveLink(href: string): URL | null {
  try { return new URL(href, location.href); } catch { return null; }
}

/** Whether `u` is on cc's link host: an http(s) URL whose host is exactly CC_LINK_HOST. */
function onLinkHost(u: URL): boolean {
  return (u.protocol === 'http:' || u.protocol === 'https:') && u.host === CC_LINK_HOST;
}

/** Whether `href`, resolved against cc's page, is on cc's link host, whether or not it names a view. */
export function isCcLinkHost(href: string): boolean {
  const u = resolveLink(href);
  return !!u && onLinkHost(u);
}

/** The views a link to cc may open in-app. #review/#commits carry params a hash can't (viewStore), and a #session= hash selects nothing on push (the controller selects on popstate only), so neither is a link target. */
const LINKABLE: ReadonlySet<MainView> = new Set(['plugin', 'settings', 'costs']);

/**
 * The fragment of a link to cc, or null. A link to cc is `http(s)://cc.internal/#…` (exact host, path `/`, no search)
 * or a URL on cc's own page (same origin, path and search; a bare `#…` resolves there); neither may carry userinfo.
 */
function ccLinkFragment(href: string): string | null {
  const u = resolveLink(href);
  if (!u || u.username || u.password) return null;
  const internal = onLinkHost(u) && u.pathname === '/' && u.search === '';
  const ownPage = u.origin === location.origin && u.pathname === location.pathname && u.search === location.search;
  return internal || ownPage ? u.hash : null;
}

/**
 * The hash a link to cc (ccLinkFragment) opens in-app, or null. The result is the link's normalized fragment. A plugin
 * link must name an id, and its frame URL (`/plugins/<id>/<subpath>`, built as PluginView/PluginFrames build it) must
 * stay under `/plugins/<id>/` on this origin. That rejects dot segments (also `%2e%2e` and `\`) and an id that is not
 * one plain path segment.
 */
export function viewLinkHash(href: string): string | null {
  const hash = ccLinkFragment(href);
  if (hash === null) return null;
  let route: Route;
  try { route = parseHash(hash); } catch { return null; }
  if (!LINKABLE.has(route.view)) return null;
  if (route.view !== 'plugin') return hash;
  if (!route.pluginId) return null;
  const base = `${appUrl('/')}plugins/${route.pluginId}/`; // not appUrl(<path>): URL resolution would collapse a `..` id
  try {
    const frame = new URL(base + route.pluginPath, location.origin);
    return frame.origin === location.origin && frame.pathname.startsWith(base) ? hash : null;
  } catch { return null; }
}

/** An `#open/<kind>/?<query>` link: what it names, or why it is malformed and its fragment as written. Never a route (docs/plugin-ui.md → Open links). */
export type LinkIntent = { verb: 'open'; kind: string; query: string } | { verb: 'open'; error: string; hash: string };

const OPEN_PREFIX = '#open/';

/**
 * The intent of a link to cc (ccLinkFragment) whose fragment starts `#open/`, else null. The grammar is `#open/` +
 * `<kind>` (up to the next `/`) + `/` + an optional `?<query>`; anything else after the kind is malformed.
 */
export function ccLinkIntent(href: string): LinkIntent | null {
  const hash = ccLinkFragment(href);
  if (hash === null || !hash.startsWith(OPEN_PREFIX)) return null;
  const rest = hash.slice(OPEN_PREFIX.length);
  const slash = rest.indexOf('/');
  const kind = rest.slice(0, slash);
  if (slash <= 0 || /[?#]/.test(kind)) return { verb: 'open', error: "malformed link: expected '#open/<kind>/?<query>'", hash };
  const after = rest.slice(slash + 1);
  if (after !== '' && !after.startsWith('?')) return { verb: 'open', error: `malformed link: unexpected '${after}' after '#open/${kind}/'`, hash };
  return { verb: 'open', kind, query: after.slice(1) };
}

/** The plugin a view entry's link left (`ccFrom`), or null for an entry that remembers none. */
function entryFrom(state: unknown): string | null {
  const s = state as { ccView?: unknown; ccFrom?: unknown } | null;
  return s?.ccView === 1 && typeof s.ccFrom === 'string' ? s.ccFrom : null;
}

/** `from` is the plugin whose page a link left to push the current entry; null when the entry remembers none. */
export const routeStore = createStore<{ route: Route; from: string | null }>({ route: parseHash(place.hash()), from: entryFrom(place.state()) });

/** What runs once the Back from an item to its list has landed, in place of showing the list. */
let onList: (() => void) | null = null;

function sync() {
  const next = parseHash(place.hash());
  const from = entryFrom(place.state());
  if (next.hash !== routeStore.get().route.hash) routeStore.set({ route: next, from });
  else if (from !== routeStore.get().from) routeStore.set({ from });
}
onPlace('hashchange', sync);
onPlace('popstate', () => {
  const then = onList;
  onList = null;
  if (then) then(); else sync();
});

export function useRoute(): Route {
  return useStore(routeStore, (s) => s.route);
}

/** The plugin whose page a link left to push the current view entry, or null. */
export function useViewOrigin(): string | null {
  return useStore(routeStore, (s) => s.from);
}

/**
 * The state of a history entry this app pushed a full-page view onto. Closing a
 * view from such an entry is a history.back(); from any other (a deep link, an
 * address-bar hash) it writes the active session's anchor, so Back never steps
 * off the app.
 */
const VIEW_ENTRY = { ccView: 1 } as const;

/** Open a full-page view by pushing its hash; `from` is the plugin whose page's link opens it, remembered on the entry as `ccFrom`. */
export function openView(hash: string, from?: string) {
  if (place.hash() === hash) return;
  place.push(hash, from ? { ...VIEW_ENTRY, ccFrom: from } : VIEW_ENTRY);
  sync();
}

/** Replace the current hash without a history entry (e.g. a settings section); the entry stays a pushed view's if it was one. */
export function replaceHash(hash: string) {
  place.replace(hash, place.state());
  sync();
}

/**
 * Leave a full-page view: back to wherever the user came from when this tab
 * opened it, else (a deep link) to the active session's anchor.
 */
export function closeView(activeSessionId: string | null) {
  if (passList(() => closeView(activeSessionId))) return;
  if (place.state()?.ccView === VIEW_ENTRY.ccView) {
    place.back();
    return;
  }
  writeSessionAnchor(activeSessionId);
  sync();
}

/** An entry on top of the list its item was opened from, so going up to the list is a history.back(). */
const LIST_ENTRY = { ...VIEW_ENTRY, ccList: 1 } as const;

/** Open an item of a list as the page's only content, one history entry above the list. */
export function openListItem(hash: string) {
  if (place.hash() === hash) return;
  place.push(hash, LIST_ENTRY);
  sync();
}

/** Go from an item up to its list at `listHash`: back where the item was opened from it, else (a deep link) written over the item's address. */
export function closeListItem(listHash: string) {
  if (place.state()?.ccList === LIST_ENTRY.ccList) place.back();
  else replaceHash(listHash);
}

/** From an item opened from its list, step back onto the list and run `then` there, so that the list's entry does not stay below what comes next. False, and nothing done, anywhere else. */
function passList(then: () => void): boolean {
  if (place.state()?.ccList !== LIST_ENTRY.ccList) return false;
  const stepping = onList !== null;
  onList = then;
  if (!stepping) place.back();
  return true;
}

/** Replace the view with another one of the same kind (a Settings section with another): the current entry, or from an item the entry of its list. */
export function replaceView(hash: string) {
  if (!passList(() => replaceHash(hash))) replaceHash(hash);
}

/** Called after the anchor is rewritten programmatically (writeSessionAnchor / pushSessionAnchor). */
export function syncRoute() {
  sync();
}
