// The Apps menu's per-browser pins and recents: what is read back, and what each change writes.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PINS = 'code-conductor:app-pins';
const RECENTS = 'code-conductor:app-recents';
async function fresh() {
  vi.resetModules();
  const prefs = await import('./appPrefs');
  const menu = await import('./appMenu');
  return { prefs, menu };
}

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe('reading the stored prefs', () => {
  it('reads unparseable JSON, a non-array and non-string entries as empty or filtered, per key', async () => {
    // Invariant: I5
    localStorage.setItem(PINS, '{not json');
    localStorage.setItem(RECENTS, JSON.stringify(['a', 3, '', null, 'b']));
    const { prefs } = await fresh();
    expect(prefs.readAppPrefs()).toEqual({ pins: [], recents: ['a', 'b'] });
    localStorage.setItem(PINS, JSON.stringify({ a: 1 }));
    localStorage.setItem(RECENTS, 'null');
    expect(prefs.readAppPrefs()).toEqual({ pins: [], recents: [] });
    localStorage.clear();
    expect(prefs.readAppPrefs()).toEqual({ pins: [], recents: [] });
  });
});

describe('togglePin', () => {
  it('adds and removes the id, writes the pins key, and removes the key when the last pin goes', async () => {
    // Invariant: I5
    const { prefs } = await fresh();
    prefs.togglePin('x');
    prefs.togglePin('y');
    expect(prefs.appPrefsStore.get().pins).toEqual(['x', 'y']);
    expect(JSON.parse(localStorage.getItem(PINS)!)).toEqual(['x', 'y']);
    const remove = vi.spyOn(localStorage, 'removeItem');
    prefs.togglePin('x');
    expect(JSON.parse(localStorage.getItem(PINS)!)).toEqual(['y']);
    prefs.togglePin('y');
    expect(remove).toHaveBeenCalledWith(PINS);
    expect(localStorage.getItem(PINS)).toBeNull();
  });

  it('survives a reload: the pin reads back from storage', async () => {
    // Invariant: I5
    const { prefs } = await fresh();
    prefs.togglePin('x');
    expect(prefs.readAppPrefs().pins).toEqual(['x']);
    expect((await fresh()).prefs.appPrefsStore.get().pins).toEqual(['x']);
  });

  it('pinning a recent app removes it from recents', async () => {
    // Invariant: I5
    const { prefs } = await fresh();
    prefs.recordRecentApp('a');
    prefs.recordRecentApp('b');
    prefs.togglePin('a');
    expect(prefs.appPrefsStore.get().recents).toEqual(['b']);
    expect(JSON.parse(localStorage.getItem(RECENTS)!)).toEqual(['b']);
  });
});

describe('recordRecentApp', () => {
  it('moves the id to the front, drops duplicates and caps the list', async () => {
    // Invariant: I5
    const { prefs, menu } = await fresh();
    for (const id of ['a', 'b', 'c', 'd']) prefs.recordRecentApp(id);
    expect(prefs.appPrefsStore.get().recents).toEqual(['d', 'c', 'b', 'a'].slice(0, menu.RECENT_APPS_SHOWN));
    prefs.recordRecentApp('b');
    const list = prefs.appPrefsStore.get().recents;
    expect(list[0]).toBe('b');
    expect(new Set(list).size).toBe(list.length);
    expect(list.length).toBeLessThanOrEqual(menu.RECENT_APPS_SHOWN);
    expect(JSON.parse(localStorage.getItem(RECENTS)!)).toEqual(list);
  });

  it('does not record a pinned app', async () => {
    // Invariant: I5
    const { prefs } = await fresh();
    prefs.togglePin('p');
    prefs.recordRecentApp('p');
    expect(prefs.appPrefsStore.get().recents).toEqual([]);
    expect(localStorage.getItem(RECENTS)).toBeNull();
  });
});
