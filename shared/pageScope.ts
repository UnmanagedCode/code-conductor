// The one owner of browser storage. Several ccs can share one address, and with it
// one localStorage and sessionStorage, so every key carries the cc it belongs to:
// the app's base path (appUrl('/')). docs/components/browser-state.md.
import { appUrl } from './appUrl.ts';
import { isServerId, serverPath } from './servers.ts';

/** The keys every cc on one address shares. */
export const SHARED_KEYS = ['code-conductor:theme'] as const;
export type SharedKey = (typeof SHARED_KEYS)[number];

export const SESSION_STASH_KEY = 'cc:session-stash';

const ADOPTED = 'adopted';

/** Browser storage as one cc sees it: names without the scope. The methods throw as `Storage` does. */
export type PageStorage = {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
  /** This cc's names only. At root it lists every key of the address, other ccs' `cc@…` keys included. */
  keys(): string[];
};

export type SharedStorage = {
  getItem(key: SharedKey): string | null;
  setItem(key: SharedKey, value: string): void;
  removeItem(key: SharedKey): void;
};

const SCOPE = 'cc@';

// Read on each call: node tests share one module graph across several fake pages.
const scopePrefix = (): string => {
  const base = appUrl('/');
  return base === '/' ? '' : `${SCOPE}${base}:`;
};

/** `name` as this cc stores it: unchanged at the root, prefixed with the base path elsewhere. */
export const pageScoped = (name: string): string => scopePrefix() + name;

type Kind = 'localStorage' | 'sessionStorage';

function browserStorage(kind: Kind): Storage | null {
  try { return globalThis[kind] ?? null; } catch { return null; }
}

function allKeys(s: Storage): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k !== null) out.push(k);
  }
  return out;
}

// The calls go through the real object: a page that embeds cc patches Storage.prototype.getItem.
function scopedStorage(kind: Kind): PageStorage | null {
  const s = browserStorage(kind);
  return s && {
    getItem: (name) => s.getItem(pageScoped(name)),
    setItem: (name, value) => { s.setItem(pageScoped(name), value); },
    removeItem: (name) => { s.removeItem(pageScoped(name)); },
    keys: () => {
      const prefix = scopePrefix();
      return allKeys(s).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    },
  };
}

/** This cc's localStorage; null where the page has none. */
export const localStore = (): PageStorage | null => scopedStorage('localStorage');

/** This cc's sessionStorage; null where the page has none. */
export const tabStore = (): PageStorage | null => scopedStorage('sessionStorage');

/** The localStorage entries every cc on the address shares; null where the page has none. */
export function sharedStore(): SharedStorage | null {
  const s = browserStorage('localStorage');
  return s && {
    getItem: (key) => s.getItem(key),
    setItem: (key, value) => { s.setItem(key, value); },
    removeItem: (key) => { s.removeItem(key); },
  };
}

/**
 * Deletes everything this browser stored for server `id` of this cc, the ccs that one
 * forwards to included. Only for a removal the user confirmed: the entries hold unsent text.
 */
export function forgetServer(id: string): void {
  if (!isServerId(id)) throw new Error(`forgetServer: not a server id: ${JSON.stringify(id)}`);
  const prefix = `${SCOPE}${appUrl(`${serverPath(id)}/`)}`;
  for (const kind of ['localStorage', 'sessionStorage'] as const) {
    const s = browserStorage(kind);
    if (!s) continue;
    for (const k of allKeys(s)) if (k.startsWith(prefix)) s.removeItem(k);
  }
}

const isUnscopedName = (k: string) =>
  (k.startsWith('code-conductor:') || k === SESSION_STASH_KEY) && !(SHARED_KEYS as readonly string[]).includes(k);

/**
 * A cc under a base path starts from the unscoped entries, once per storage. They are
 * copied, never moved: a cc at the root of the same address may own them. A cc
 * forwarded at /servers/<id>/ copies nothing, because those entries are the forwarding cc's.
 */
function adoptUnscoped(kind: Kind): void {
  const base = appUrl('/');
  if (base === '/' || /\/servers\/[^/]+\//.test(base)) return;
  const s = browserStorage(kind);
  if (!s) return;
  try {
    if (s.getItem(pageScoped(ADOPTED)) !== null) return;
    for (const k of allKeys(s).filter(isUnscopedName)) {
      if (s.getItem(pageScoped(k)) === null) s.setItem(pageScoped(k), s.getItem(k)!);
    }
    // Last, so a copy that failed part-way is finished by the next load.
    s.setItem(pageScoped(ADOPTED), '1');
  } catch (err) {
    console.warn(`pageScope: could not copy this page's earlier ${kind} entries; the next load tries again`, err);
  }
}

// At evaluation, so the copy is done before any store that reads at import.
adoptUnscoped('localStorage');
adoptUnscoped('sessionStorage');
