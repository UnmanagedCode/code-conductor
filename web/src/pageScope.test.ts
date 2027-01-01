// shared/pageScope.ts: which cc a stored entry belongs to, and the one-time copy a cc
// under an existing base path makes of the unscoped entries.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverPath } from '@shared/servers';

const HOME = 'http://localhost:3000/';
const setURL = (url: string) => { (window as any).happyDOM.setURL(url); };

/** The module as a page at `pathname` evaluates it. */
async function loadAt(pathname: string) {
  vi.resetModules();
  setURL(`http://h${pathname}`);
  return import('@shared/pageScope');
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => {
  document.querySelectorAll('base').forEach((b) => b.remove());
  vi.restoreAllMocks();
  setURL(HOME);
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
});

const PIN = 'code-conductor:app-pins';
const scoped = (base: string, name: string) => `cc@${base}:${name}`;

describe('the scope of a name', () => {
  it('identity: at the root a name is unchanged, and no two base paths give the same key', async () => {
    const keys = new Map<string, string>();
    for (const base of ['/', '/p/', '/p/q/', '/servers/a/', '/servers/b/', '/p/servers/a/']) {
      const { pageScoped } = await loadAt(base);
      for (const name of [PIN, 'code-conductor:app-recents', 'cc:session-stash']) {
        const key = pageScoped(name);
        expect(keys.has(key), `${key} is also ${keys.get(key)}`).toBe(false);
        keys.set(key, `${base} ${name}`);
        if (base === '/') expect(key).toBe(name);
      }
    }
  });

  it('identity: a page served elsewhere with a <base> at the root uses the root cc\'s keys', async () => {
    const base = document.createElement('base');
    base.setAttribute('href', 'http://h/');
    document.head.append(base);
    const m = await loadAt('/plugins/x/');
    expect(location.pathname, 'fixture check: the page is not at the root').toBe('/plugins/x/');
    m.localStore()!.setItem(PIN, 'v');
    expect(localStorage.getItem(PIN)).toBe('v');
    expect(localStorage.length).toBe(1);
  });

  it('identity: the scope follows the page at each call, not the one the module loaded on', async () => {
    const { pageScoped } = await loadAt('/');
    setURL('http://h/p/');
    expect(pageScoped(PIN)).toBe(scoped('/p/', PIN));
  });
});

describe('the stores', () => {
  it.each([['localStore', () => localStorage], ['tabStore', () => sessionStorage]] as const)(
    'separation: %s reads, writes, removes and lists only this cc\'s entries, by their plain names', async (which, real) => {
      real().setItem(PIN, 'main');
      real().setItem(scoped('/servers/b/', PIN), 'b');
      const m = await loadAt('/servers/a/');
      const store = m[which]()!;
      expect(store.getItem(PIN)).toBeNull();
      store.setItem(PIN, 'a');
      store.setItem('code-conductor:draft:s1', 'd');
      expect(store.getItem(PIN)).toBe('a');
      expect(real().getItem(scoped('/servers/a/', PIN))).toBe('a');
      expect(store.keys().sort()).toEqual([PIN, 'code-conductor:draft:s1']);
      store.removeItem(PIN);
      expect(store.keys()).toEqual(['code-conductor:draft:s1']);
      expect(real().getItem(PIN)).toBe('main');
      expect(real().getItem(scoped('/servers/b/', PIN))).toBe('b');
    });

  it('sharing: sharedStore uses one entry for every cc on the address', async () => {
    const a = await loadAt('/servers/a/');
    a.sharedStore()!.setItem('code-conductor:theme', 'dark');
    expect(localStorage.getItem('code-conductor:theme')).toBe('dark');
    const b = await loadAt('/servers/b/');
    expect(b.sharedStore()!.getItem('code-conductor:theme')).toBe('dark');
    b.sharedStore()!.removeItem('code-conductor:theme');
    expect(localStorage.length).toBe(0);
  });

  it('sharing: the theme is the only shared key', async () => {
    const { SHARED_KEYS } = await loadAt('/');
    expect(SHARED_KEYS).toEqual(['code-conductor:theme']);
  });

  it('degradation: a page whose storage is missing or refuses to be read has null stores, and loads', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    try {
      for (const get of [() => undefined, () => { throw new DOMException('denied', 'SecurityError'); }]) {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, get });
        const m = await loadAt('/p/');
        expect(m.localStore()).toBeNull();
        expect(m.sharedStore()).toBeNull();
      }
    } finally {
      Object.defineProperty(globalThis, 'localStorage', real);
    }
  });
});

describe('the one-time copy', () => {
  it('existing data: a cc under a base path copies the unscoped entries once, in both storages, and leaves the originals', async () => {
    localStorage.setItem(PIN, 'pins');
    localStorage.setItem('cc:session-stash', 's1');
    localStorage.setItem('code-conductor:theme', 'dark');
    localStorage.setItem('someone-else', 'x');
    sessionStorage.setItem('code-conductor:view-params', 'v');
    const m = await loadAt('/p/q/');
    expect(m.localStore()!.getItem(PIN)).toBe('pins');
    expect(m.localStore()!.getItem('cc:session-stash')).toBe('s1');
    expect(m.tabStore()!.getItem('code-conductor:view-params')).toBe('v');
    expect(localStorage.getItem(PIN)).toBe('pins');
    expect(localStorage.getItem('cc:session-stash')).toBe('s1');
    expect(sessionStorage.getItem('code-conductor:view-params')).toBe('v');
    expect(m.localStore()!.keys(), 'neither the shared theme nor a foreign key is copied').not.toContain('code-conductor:theme');
    expect(m.localStore()!.keys()).not.toContain('someone-else');
  });

  it('existing data: a value the user removed after the copy does not come back on the next load', async () => {
    localStorage.setItem(PIN, 'pins');
    sessionStorage.setItem('code-conductor:view-params', 'v');
    const first = await loadAt('/p/');
    expect(first.localStore()!.getItem(PIN), 'fixture check: copied').toBe('pins');
    first.localStore()!.removeItem(PIN);
    first.tabStore()!.removeItem('code-conductor:view-params');
    const next = await loadAt('/p/');
    expect(next.localStore()!.getItem(PIN)).toBeNull();
    expect(next.tabStore()!.getItem('code-conductor:view-params')).toBeNull();
  });

  it('existing data: an entry the cc already has is not overwritten by the copy', async () => {
    localStorage.setItem(PIN, 'old');
    localStorage.setItem(scoped('/p/', PIN), 'own');
    const m = await loadAt('/p/');
    expect(m.localStore()!.getItem(PIN)).toBe('own');
  });

  it.each(['/', '/servers/x/', '/apps/main/servers/x/', '/servers/x/plugins/p/', `${serverPath('s_ab12cd34')}/`])(
    'existing data: a page at %s copies nothing and writes nothing', async (base) => {
      localStorage.setItem(PIN, 'main');
      sessionStorage.setItem('code-conductor:view-params', 'main');
      await loadAt(base);
      expect(localStorage.length).toBe(1);
      expect(sessionStorage.length).toBe(1);
    });

  it('existing data: a path that only resembles a forwarded one still copies', async () => {
    localStorage.setItem(PIN, 'pins');
    for (const base of ['/servers/', '/my-servers/x/']) {
      expect((await loadAt(base)).localStore()!.getItem(PIN), base).toBe('pins');
    }
  });

  // Two entries to copy, then the marker: the copy makes three writes, and each may be the one that fails.
  it.each([1, 2, 3])('existing data: a copy whose write %i fails warns and leaves the marker unset, and the next load copies the rest without changing what was already copied', async (failing) => {
    const names = [PIN, 'code-conductor:app-recents'];
    const marker = scoped('/p/', 'adopted');
    for (const name of names) localStorage.setItem(name, 'original');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = localStorage.setItem.bind(localStorage);
    let writes = 0;
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (++writes === failing) throw new DOMException('full', 'QuotaExceededError');
      write(k, v);
    });
    await loadAt('/p/');
    setItem.mockRestore();
    expect(writes, 'the copy stops at the failed write').toBe(failing);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(marker)).toBeNull();
    const copied = names.filter((name) => localStorage.getItem(scoped('/p/', name)) !== null);
    expect(copied).toHaveLength(failing - 1);

    for (const name of copied) localStorage.setItem(scoped('/p/', name), 'changed since');
    const { localStore } = await loadAt('/p/');
    for (const name of names) expect(localStore()!.getItem(name), name).toBe(copied.includes(name) ? 'changed since' : 'original');
    expect(localStorage.getItem(marker)).not.toBeNull();
    expect(warn, 'the second load succeeds').toHaveBeenCalledTimes(1);
  });
});

describe('forgetting a server', () => {
  const ID = 's_ab12cd34';
  const OTHER = 's_ef56gh78';
  const DRAFT = 'code-conductor:draft:sid-1';
  /** Every storage entry, for both storages. */
  const all = () => [localStorage, sessionStorage].map((s) => Object.fromEntries(Array.from({ length: s.length }, (_, i) => [s.key(i)!, s.getItem(s.key(i)!)])));

  it.each(['/', '/apps/cc/'])('removal: under %s it deletes that server\'s keys from both storages, drafts and the ccs nested under it included, and leaves every other entry byte-identical', async (base) => {
    const { forgetServer } = await loadAt(base);
    const mine = `${base}servers/${ID}/`;
    const kept = {
      [base === '/' ? DRAFT : scoped(base, DRAFT)]: 'main draft', 'code-conductor:theme': 'dark',
      [scoped(`${base}servers/${OTHER}/`, DRAFT)]: 'other draft', [scoped(`/elsewhere/servers/${ID}/`, DRAFT)]: 'another address',
      [scoped(`${base}servers/${ID}x/`, PIN)]: 'a longer id',
    };
    for (const s of [localStorage, sessionStorage]) for (const [k, v] of Object.entries(kept)) s.setItem(k, v);
    const before = all();
    for (const s of [localStorage, sessionStorage]) {
      for (const k of [scoped(mine, DRAFT), scoped(mine, PIN), scoped(`${mine}servers/${OTHER}/`, DRAFT)]) s.setItem(k, 'x');
    }
    expect(all(), 'fixture check: the server stored entries').not.toEqual(before);
    forgetServer(ID);
    expect(all()).toEqual(before);
  });

  it('removal: refuses anything but one server id, and then deletes nothing', async () => {
    const { forgetServer } = await loadAt('/');
    localStorage.setItem(scoped(`/servers/${ID}/`, DRAFT), 'x');
    for (const id of ['', 's_', '..', `${ID}/`]) expect(() => forgetServer(id)).toThrow(/not a server id/);
    expect(localStorage.length).toBe(1);
  });
});
