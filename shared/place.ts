// Where this page is: the one reader of `location.hash` and the one writer of
// browser history in the client (web/src/placeGuard.test.ts). The page's own
// history is the default backend; on an address several ccs share, one page writes
// for all of them and swaps in its own (docs/components/servers-ui.md).

/** What a history entry remembers: a full-page view this app pushed, the plugin whose link opened it, and that the entry beneath it is the list its item was opened from. */
export type PlaceState = { ccView?: 1; ccFrom?: string; ccList?: 1 } | null;
export const samePlaceState = (a: PlaceState, b: PlaceState): boolean =>
  a?.ccView === b?.ccView && a?.ccFrom === b?.ccFrom && a?.ccList === b?.ccList;
export type PlaceEvent = 'popstate' | 'hashchange';

/** A hash is `''` or starts with `#`. Writing never fires an event by itself. */
export interface PlaceBackend {
  hash(): string;
  state(): PlaceState;
  replace(hash: string, state: PlaceState): void;
  push(hash: string, state: PlaceState): void;
  back(): void;
}

const urlOf = (hash: string): string => location.pathname + location.search + hash;

/** The browser's own history. For a backend that writes it; everything else goes through `place`. */
export const browserPlace: PlaceBackend = {
  hash: () => location.hash,
  state: () => history.state as PlaceState,
  replace: (hash, state) => { history.replaceState(state, '', urlOf(hash)); },
  push: (hash, state) => { history.pushState(state, '', urlOf(hash)); },
  back: () => { history.back(); },
};

let backend: PlaceBackend = browserPlace;

/** Replaces where the page's place is kept; null is the browser's own. */
export function setPlaceBackend(b: PlaceBackend | null): void {
  backend = b ?? browserPlace;
}

export const place: PlaceBackend = {
  hash: () => backend.hash(),
  state: () => backend.state(),
  replace: (hash, state) => backend.replace(hash, state),
  push: (hash, state) => backend.push(hash, state),
  back: () => backend.back(),
};

const listeners: Record<PlaceEvent, Set<() => void>> = { popstate: new Set(), hashchange: new Set() };

/**
 * Calls `fn` when the place changed by something other than a write through
 * `place`: the window's own events while the browser's history is the backend,
 * `emitPlace` otherwise. The two types stay apart, as in the browser. Returns the
 * unsubscribe.
 */
export function onPlace(type: PlaceEvent, fn: () => void): () => void {
  const fromWindow = () => { if (backend === browserPlace) fn(); };
  listeners[type].add(fn);
  globalThis.addEventListener?.(type, fromWindow);
  return () => {
    listeners[type].delete(fn);
    globalThis.removeEventListener?.(type, fromWindow);
  };
}

/** For a backend: tells the page its place changed. */
export function emitPlace(type: PlaceEvent): void {
  for (const fn of [...listeners[type]]) fn();
}
