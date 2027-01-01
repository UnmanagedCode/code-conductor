// The theme is the one setting every cc on an address shares: another page's change
// arrives as a storage event and applies without a reload.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'code-conductor:theme';
const listeners: [string, EventListenerOrEventListenerObject][] = [];

/** The module as a page at `pathname` evaluates it; its window listeners are dropped after the test. */
async function load(pathname = '/') {
  vi.resetModules();
  (window as any).happyDOM.setURL(`http://h${pathname}`);
  const add = vi.spyOn(window, 'addEventListener');
  const m = await import('./theme');
  for (const [type, fn] of add.mock.calls) if (fn) listeners.push([type, fn]);
  add.mockRestore();
  return m;
}

/** What the browser does here when another page changes the entry: the stored value first, then the event. */
function changedElsewhere(value: string | null, key: string | null = KEY) {
  if (key === null) localStorage.clear();
  else if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
}
const dark = () => document.documentElement.classList.contains('dark');

beforeEach(() => { localStorage.clear(); document.documentElement.classList.remove('dark'); });
afterEach(() => {
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  vi.restoreAllMocks();
  (window as any).happyDOM.setURL('http://localhost:3000/');
  localStorage.clear();
  document.documentElement.classList.remove('dark');
});

describe('the shared theme', () => {
  it('live: another page\'s change applies without a reload, a return to "system" and a cleared storage included', async () => {
    const { themeStore } = await load();
    expect(themeStore.get(), 'fixture check: the system here is light').toEqual({ choice: 'system', resolved: 'light' });
    changedElsewhere('dark');
    expect(themeStore.get()).toEqual({ choice: 'dark', resolved: 'dark' });
    expect(dark()).toBe(true);
    changedElsewhere(null);
    expect(themeStore.get()).toEqual({ choice: 'system', resolved: 'light' });
    expect(dark()).toBe(false);
    changedElsewhere('dark');
    changedElsewhere(null, null);
    expect(themeStore.get()).toEqual({ choice: 'system', resolved: 'light' });
    expect(dark()).toBe(false);
  });

  it('live: a change of another entry does not re-read the theme', async () => {
    const { themeStore } = await load();
    localStorage.setItem(KEY, 'dark');
    changedElsewhere('x', 'code-conductor:sidebar-lens');
    expect(themeStore.get().choice).toBe('system');
  });

  it('shared: a cc under a base path reads and writes the same entry as the cc at the root', async () => {
    localStorage.setItem(KEY, 'dark');
    const { themeStore, setTheme } = await load('/servers/a/');
    expect(themeStore.get().choice).toBe('dark');
    setTheme('light');
    expect(localStorage.getItem(KEY)).toBe('light');
    setTheme('system');
    expect(localStorage.length).toBe(0);
  });

  it('embed: the value comes from getItem, so a page whose getItem hides the theme ignores another page\'s change', async () => {
    // The VS Code embed patches getItem this way to follow VS Code's own theme.
    const real = localStorage.getItem.bind(localStorage);
    vi.spyOn(localStorage, 'getItem').mockImplementation((k: string) => (k === KEY ? null : real(k)));
    const { themeStore } = await load();
    changedElsewhere('dark');
    expect(real(KEY), 'fixture check: the entry is stored').toBe('dark');
    expect(themeStore.get()).toEqual({ choice: 'system', resolved: 'light' });
    expect(dark()).toBe(false);
  });
});
