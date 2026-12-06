// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// The Apps menu as the app mounts it: sections by category, the filter and its keyboard, pins and recents.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/features/session/SessionView', () => ({ SessionView: () => <div data-view="session" /> }));
vi.mock('@/features/views/CommitsView', () => ({ CommitsView: () => <div data-view="commits" /> }));
vi.mock('@/features/dialogs/DialogsHost', () => ({ DialogsHost: () => null }));

import { COARSE_QUERY, WIDE_QUERY } from '@/lib/useMediaQuery';
import { settle } from '@/test/settle';
import { APP_PINS_STORAGE_KEY, appPrefsStore, readAppPrefs } from './appPrefs';
import { RECENT_APPS_SHOWN } from './appMenu';
import { checkedApps, endHost, entryId, mountApp, net, openSwitcher, pickApp, resetHost, switcherEntries } from './test/pluginHost';

type Media = { wide: boolean; coarse: boolean };
/** A fake matchMedia: the two queries the menu reads follow `m`; any other falls through to the page's own. */
function stubMedia(m: Media) {
  const real = window.matchMedia.bind(window);
  vi.stubGlobal('matchMedia', (query: string) => {
    if (query !== WIDE_QUERY && query !== COARSE_QUERY) return real(query);
    return { media: query, matches: query === WIDE_QUERY ? m.wide : m.coarse, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true };
  });
}

beforeEach(() => { resetHost(); stubMedia({ wide: true, coarse: false }); });
afterEach(() => endHost());

const app = (id: string, name: string, extra: object = {}) => ({ id, name, enabled: true, hasFrontend: true, ...extra });
const CATALOG = [
  app('plan', 'Plan', { category: 'planning', icon: 'target' }),
  app('gantt', 'Gantt', { category: 'Planning' }),
  app('rev', 'Review', { category: 'Review', icon: null }),
  app('wiki', 'Wiki'),
  app('zed', 'Zed', { category: 'Zeta' }),
];

const filter = () => screen.getByRole('textbox', { name: 'Filter apps' }) as HTMLInputElement;
const group = (menu: HTMLElement, name: string) => within(menu).getByRole('group', { name });
const groupNames = (menu: HTMLElement) => within(menu).queryAllByRole('group').map((g) => g.getAttribute('aria-labelledby') ? g.ownerDocument.getElementById(g.getAttribute('aria-labelledby')!)!.textContent : null);
const appIds = (el: HTMLElement) => switcherEntries(el).map(entryId);
const active = () => document.activeElement as HTMLElement | null;
const entry = (id: string) => document.querySelector<HTMLElement>(`[data-app-id="${id}"]`)!;
async function type(value: string) { await act(async () => { fireEvent.change(filter(), { target: { value } }); }); await settle(); }
async function key(el: HTMLElement, k: string, init: object = {}) { await act(async () => { fireEvent.keyDown(el, { key: k, ...init }); }); await settle(); }
async function click(el: HTMLElement) { await act(async () => { fireEvent.click(el); }); await settle(); }

describe('sections', () => {
  it('renders groups named by their header, in order, each holding its entries, with uncategorised apps under Other last', async () => {
    // Invariant: I2
    net.catalog = CATALOG;
    await mountApp();
    const menu = await openSwitcher();
    expect(groupNames(menu).filter(Boolean)).toEqual(['Planning', 'Review', 'Zeta', 'Other']);
    expect(appIds(group(menu, 'Planning'))).toEqual(['gantt', 'plan']);
    expect(appIds(group(menu, 'Other'))).toEqual(['wiki']);
  });

  it('shows no group header when no app has a category and nothing is pinned or recent, entries in label order', async () => {
    // Invariant: I2
    net.catalog = [app('b', 'Bravo'), app('a', 'Alpha')];
    await mountApp();
    const menu = await openSwitcher();
    expect(groupNames(menu).filter(Boolean)).toEqual([]);
    expect(appIds(menu)).toEqual(['conductor', 'a', 'b']);
  });

  it('shows the plug for a categorised app without an icon and its own icon for one with', async () => {
    // Invariant: I3
    net.catalog = CATALOG;
    await mountApp();
    const menu = await openSwitcher();
    const svg = (id: string) => entry(id).querySelector('svg.lucide')!.getAttribute('class');
    expect(svg('gantt')).toContain('lucide-plug');
    expect(svg('rev'), 'a null icon, as the server sends for an unknown name').toContain('lucide-plug');
    expect(svg('plan')).toContain('lucide-target');
    expect(within(menu).getAllByRole('menuitemradio').length).toBe(CATALOG.length + 1);
  });

  it('keeps Conductor first, outside every named group, with every section populated and while the filter matches nothing', async () => {
    // Invariant: I6
    net.catalog = CATALOG;
    localStorage.setItem(APP_PINS_STORAGE_KEY, JSON.stringify(['wiki']));
    appPrefsStore.set(readAppPrefs());
    await mountApp();
    await pickApp('plan');
    const menu = await openSwitcher();
    expect(groupNames(menu).filter(Boolean).slice(0, 2), 'fixture check: Pinned and Recent exist').toEqual(['Pinned', 'Recent']);
    expect(switcherEntries(menu)[0].getAttribute('data-app-id')).toBeNull();
    expect(entryId(switcherEntries(menu)[0])).toBe('conductor');
    expect(switcherEntries(menu)[0].closest('[role="group"][aria-labelledby]')).toBeNull();
    await type('zzz');
    expect(entryId(switcherEntries(menu)[0])).toBe('conductor');
    expect(screen.getByText('No matching apps')).toBeTruthy();
  });
});

describe('the filter', () => {
  it('takes focus on open with a fine pointer', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    await openSwitcher();
    expect(active()).toBe(filter());
  });

  it('does not take focus with a coarse pointer even on a wide viewport', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    stubMedia({ wide: true, coarse: true });
    await mountApp();
    const menu = await openSwitcher();
    expect(active()).not.toBe(filter());
    expect(menu.contains(active()), 'focus is inside the menu').toBe(true);
  });

  it('takes focus with a fine pointer even on a narrow viewport: pointer type decides, not width', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    stubMedia({ wide: false, coarse: false });
    await mountApp();
    await openSwitcher();
    expect(active()).toBe(filter());
  });

  it('narrows across groups, drops empty groups, matches an id alone, and says when nothing matches', async () => {
    // Invariant: I4
    net.catalog = [...CATALOG, app('hidden-id', 'Plain')];
    await mountApp();
    const menu = await openSwitcher();
    await type('re');
    expect(groupNames(menu).filter(Boolean)).toEqual(['Review']);
    expect(screen.queryByText('No matching apps'), 'a matching query shows no notice').toBeNull();
    await type('hidden');
    expect(appIds(menu).slice(1), 'only the id matches').toEqual(['hidden-id']);
    await type('qqq');
    expect(appIds(menu)).toEqual(['conductor']);
    expect(screen.getByText('No matching apps')).toBeTruthy();
  });

  it('keeps focus in the filter while typing a letter that starts an entry\'s label', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    await openSwitcher();
    await key(filter(), 'w');
    await type('w');
    expect(active()).toBe(filter());
    expect(filter().value).toBe('w');
  });

  it('keeps focus in the filter when the mouse moves over or leaves an entry', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    await openSwitcher();
    for (const id of ['wiki', 'conductor']) {
      const el = id === 'conductor' ? switcherEntries(screen.getByRole('menu'))[0] : entry(id);
      await act(async () => { fireEvent.pointerMove(el, { pointerType: 'mouse' }); });
      expect(active(), `move over ${id}`).toBe(filter());
      await act(async () => { fireEvent.pointerLeave(el, { pointerType: 'mouse' }); });
      expect(active(), `leave ${id}`).toBe(filter());
    }
  });

  it('moves with the arrow keys: down from the filter to the first match, down to the next app, up from Conductor back to the filter', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    const menu = await openSwitcher();
    await key(filter(), 'ArrowDown');
    expect(entryId(active()!), 'the first app').toBe('gantt');
    await key(active()!, 'ArrowDown');
    expect(entryId(active()!)).toBe('plan');
    await type('qqq');
    await act(async () => { filter().focus(); });
    await key(filter(), 'ArrowDown');
    expect(active(), 'no match: Conductor').toBe(switcherEntries(menu)[0]);
    await key(active()!, 'ArrowUp');
    expect(active()).toBe(filter());
  });

  it('opens a focused entry on Enter, the first match on Enter in the filter, and does nothing on Enter with no match', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    await openSwitcher();
    await act(async () => { entry('rev').focus(); });
    await key(entry('rev'), 'Enter');
    expect(location.hash).toBe('#plugin/rev/');
    expect(screen.queryByRole('menu')).toBeNull();

    await openSwitcher();
    await type('wik');
    await key(filter(), 'Enter');
    expect(location.hash).toBe('#plugin/wiki/');
    expect(screen.queryByRole('menu')).toBeNull();

    await openSwitcher();
    await type('qqq');
    await key(filter(), 'Enter');
    expect(location.hash, 'unchanged').toBe('#plugin/wiki/');
    expect(screen.queryByRole('menu')).not.toBeNull();
  });

  it('closes on Escape in the filter, and starts empty with every entry back on reopen', async () => {
    // Invariant: I4
    net.catalog = CATALOG;
    await mountApp();
    await openSwitcher();
    await type('wik');
    await key(filter(), 'Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    const menu = await openSwitcher();
    expect(filter().value).toBe('');
    expect(appIds(menu).length).toBe(CATALOG.length + 1);
  });
});

describe('pins and recents', () => {
  it('pins through the button and unpins again, keeping the menu open', async () => {
    // Invariant: I5
    net.catalog = CATALOG;
    await mountApp();
    const menu = await openSwitcher();
    const pin = () => menu.querySelector<HTMLButtonElement>('[data-app-pin="wiki"]')!;
    expect(pin().getAttribute('aria-label')).toBe('Pin Wiki');
    await click(pin());
    expect(screen.queryByRole('menu'), 'still open').not.toBeNull();
    expect(appIds(group(menu, 'Pinned'))).toEqual(['wiki']);
    expect(pin().getAttribute('aria-pressed')).toBe('true');
    expect(pin().getAttribute('aria-label')).toBe('Unpin Wiki');
    await click(pin());
    expect(groupNames(menu)).not.toContain('Pinned');
    expect(appIds(menu)).toContain('wiki');
  });

  it('pins the focused entry on Alt+P and leaves focus on it in Pinned', async () => {
    // Invariant: I5
    net.catalog = CATALOG;
    await mountApp();
    const menu = await openSwitcher();
    await act(async () => { entry('zed').focus(); });
    await key(entry('zed'), 'p', { code: 'KeyP', altKey: true });
    expect(appIds(group(menu, 'Pinned'))).toEqual(['zed']);
    expect(active()).toBe(entry('zed'));
    expect(group(menu, 'Pinned').contains(active())).toBe(true);
  });

  it('shows an app pinned in storage before the reload under Pinned', async () => {
    // Invariant: I5
    net.catalog = CATALOG;
    localStorage.setItem(APP_PINS_STORAGE_KEY, JSON.stringify(['zed', 'ghost']));
    appPrefsStore.set(readAppPrefs());
    await mountApp();
    const menu = await openSwitcher();
    expect(appIds(group(menu, 'Pinned'))).toEqual(['zed']);
  });

  it('lists a picked app first under Recent and out of its group, newest first, capped, and records nothing for the current app', async () => {
    // Invariant: I5
    net.catalog = CATALOG;
    await mountApp();
    await pickApp('wiki');
    let menu = await openSwitcher();
    expect(appIds(group(menu, 'Recent'))).toEqual(['wiki']);
    expect(menu.querySelectorAll('[data-app-id="wiki"]').length).toBe(1);
    await pickApp('wiki');
    expect(appPrefsStore.get().recents, 're-picking the current app').toEqual(['wiki']);
    for (const id of ['rev', 'plan', 'zed']) await pickApp(id);
    menu = await openSwitcher();
    expect(appIds(group(menu, 'Recent'))).toEqual(['zed', 'plan', 'rev'].slice(0, RECENT_APPS_SHOWN));
    expect(appIds(group(menu, 'Recent')).length).toBe(RECENT_APPS_SHOWN);
  });

  it('checks exactly one entry and lists every app exactly once after picks', async () => {
    // Invariant: I5, I6
    net.catalog = CATALOG;
    await mountApp();
    for (const id of ['wiki', 'rev']) await pickApp(id);
    const menu = await openSwitcher();
    expect(checkedApps(menu)).toEqual(['rev']);
    const ids = appIds(menu).filter((i) => i !== 'conductor').sort();
    expect(ids).toEqual(CATALOG.map((a) => a.id).sort());
  });
});
