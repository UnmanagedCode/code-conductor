// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// The app switcher with no sidebar (focus mode: a `?focus=<sid>` page, or a
// headless run or replay, whose server names the session): the plugin column
// reads the catalog, so the bar's switcher works; with the column hidden or in
// the rail the top-level session's title is the one switcher, and a conducted
// worker's title stays plain beside its Back-to-owner chip. Every test runs
// under both focus sources. Every switcher copy is counted in the DOM, CSS-hidden
// ones included, since happy-dom applies no stylesheet.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, within } from '@testing-library/react';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/conversation/ConversationView', () => ({ ConversationView: () => <div data-conversation-stub /> }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/features/dialogs/DialogsHost', () => ({ DialogsHost: () => null }));

import { setFocus, setPageFocus, type HealthFocus } from '@shared/focus';
import { onViewOnlyRefusal, setUiMode } from '@shared/viewOnly';
import { CONDUCT_PROJECT } from '@shared/conductors';
import { appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import { settle } from '@/test/settle';
import {
  ACTIVE, checkedApps, closeSwitcher, column, columnButtons, DOCK_CATALOG, emitWidth, endHost, entryId, go, keepRow, mountApp, net,
  openSwitcher, pickApp, plainRow, pressColumn, resetHost, stubResizeObserver, switcher, switcherEntries,
} from './test/pluginHost';
import { DOCK_PANEL_MIN_WIDTH, DOCK_TRANSCRIPT_MIN_WIDTH } from './dockLayout';
import { dockStore, readDockState, setDockCollapsed } from './dock';

const SID = ACTIVE.sessionId!;
const ANCHOR = `#session=${SID}`;
const FOCUSED = `/?focus=${SID}`;
const TITLE = 'A top-level session with a title';

const sessionHeader = () => document.querySelector<HTMLElement>('[data-session-header]');
/** The real session view is on screen: its header is mounted and no `[hidden]` ancestor hides it. */
const headerShown = () => { const h = sessionHeader(); return h !== null && h.closest('[hidden]') === null; };
const headerH1 = () => sessionHeader()?.querySelector('h1') ?? null;
/** The trigger inside the session header's heading, or null. */
const titleSwitcher = () => headerH1()?.querySelector<HTMLElement>('[data-app-switcher]') ?? null;
/** Where each switcher trigger sits: the plugin column's bar, the session header, or a sidebar copy. */
const placement = () => [...document.querySelectorAll<HTMLElement>('[data-app-switcher]')].map((el) => (
  el.closest('[data-view="plugin"] header') ? 'pane'
    : el.closest('[data-session-header]') ? 'header'
      : el.closest('[data-sidebar]') ? 'sidebar' : 'elsewhere'
));
const sidebars = () => document.querySelectorAll('[data-sidebar]').length;
const mode = () => column()!.dataset.dockMode;
const reads = () => net.calls.filter((c) => c === 'GET /api/plugins').length;
const happyDOM = () => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;

/** The open menu's entries, by id, and the checked ones; closes it again. */
async function menuNow(): Promise<{ entries: string[]; checked: string[] }> {
  const menu = await openSwitcher();
  const out = { entries: switcherEntries(menu).map(entryId), checked: checkedApps(menu) };
  await closeSwitcher();
  return out;
}

const SOURCES: [string, (f: HealthFocus | null) => void][] = [
  ['page focus (?focus=<sid>)', setPageFocus],
  ['server focus (a headless run or replay)', setFocus],
];

describe.each(SOURCES)('%s', (_source, focusOn) => {
  beforeEach(() => {
    localStorage.clear();
    dockStore.set(readDockState());
    setDockCollapsed(false);
    resetHost(`${FOCUSED}${ANCHOR}`);
    appStore.set({ instances: [{ ...ACTIVE, title: TITLE }] });
    net.catalog = DOCK_CATALOG;
    net.status = { alpha: plainRow(), beta: keepRow() };
    focusOn({ sessionId: SID });
  });
  afterEach(async () => {
    // Unmount before the focus clears: a still-mounted App would mount the sidebar, whose read would outlive the stubbed fetch.
    cleanup();
    setFocus(null);
    setPageFocus(null);
    setUiMode('full');
    await go(ANCHOR);
    await endHost();
  });

  it('focus mode reads the catalog once at boot, with no sidebar mounted', async () => {
    // Invariant: the plugin column alone reads /api/plugins, once, so the catalog is listed where no sidebar mounts.
    await mountApp();
    expect(sidebars(), 'fixture check: no sidebar').toBe(0);
    expect(reads()).toBe(1);
  });

  it('focus mode, a plugin\'s full view: the bar holds the one switcher, offering Conductor and every app', async () => {
    // Invariant (the plugin-bar bug): sidebarless, the bar's switcher is a working dropdown, and a listed plugin's full view offers Dock to side and Collapse on desktop.
    resetHost(`${FOCUSED}#plugin/alpha/`);
    net.catalog = DOCK_CATALOG;
    net.status = { alpha: plainRow(), beta: keepRow() };
    await mountApp();
    expect(mode(), 'fixture check: full').toBe('full');
    expect(placement()).toEqual(['pane']);
    expect(columnButtons()).toEqual(['Dock to side', 'Switch app', 'Collapse plugin dock']);
    expect(await menuNow()).toEqual({ entries: ['conductor', 'alpha', 'beta'], checked: ['alpha'] });
  });

  it('focus mode on a session: the title is the one switcher, Conductor checked', async () => {
    // Invariant: with the column hidden and no sidebar, the switcher sits inside the session header's h1, reading the session title.
    await mountApp();
    expect(placement()).toEqual(['header']);
    expect(titleSwitcher(), 'inside [data-session-header] h1').not.toBeNull();
    expect(titleSwitcher()!.textContent).toBe(TITLE);
    expect(await menuNow()).toEqual({ entries: ['conductor', 'alpha', 'beta'], checked: ['conductor'] });
  });

  it('desktop focus: a title pick opens the full view by default; with split remembered it docks beside the session, whose title goes plain while the bar holds the switcher', async () => {
    // Invariant: a title pick follows selectApp (full by default, split once remembered), and exactly one switcher shows throughout.
    await mountApp();
    await pickApp('alpha');
    expect(location.hash, 'full view').toBe('#plugin/alpha/');
    expect(mode()).toBe('full');
    expect(placement(), 'full: the bar\'s').toEqual(['pane']);
    expect(sessionHeader(), 'full: the plugin route renders no session header').toBeNull();
    await pressColumn('Dock to side');
    expect(mode(), 'docked').toBe('split');
    expect(headerShown(), 'beside the session').toBe(true);
    expect(placement(), 'split: the bar\'s').toEqual(['pane']);
    expect(headerH1()?.textContent, 'split: the title stays').toBe(TITLE);
    expect(titleSwitcher(), 'split: the title is plain').toBeNull();
    await pickApp('conductor');
    expect(mode(), 'Conductor ends the dock').toBe('hidden');
    expect(placement(), 'back on the title').toEqual(['header']);
    await pickApp('beta');
    expect(location.hash, 'split remembered: still the session').toBe(ANCHOR);
    expect(mode()).toBe('split');
    expect(headerShown()).toBe(true);
    expect(placement()).toEqual(['pane']);
  });

  it('desktop focus: in the rail the title holds the switcher and its Conductor ends the dock', async () => {
    // Invariant: the rail has no switcher, so the title is the one; it checks the docked plugin, and its Conductor closes the dock.
    // Invariant: with a plugin current (docked in the rail) the heading and its trigger are still named by the session title, never the plugin's label.
    await mountApp();
    await pickApp('alpha');
    await pressColumn('Dock to side');
    await pressColumn('Collapse plugin dock');
    expect(mode(), 'fixture check: rail').toBe('rail');
    expect(placement()).toEqual(['header']);
    // Exact-string name queries: each matches only an element whose full accessible name is the session title.
    const h1 = within(sessionHeader()!).getByRole('heading', { level: 1, name: TITLE });
    expect(within(h1).getByRole('button', { name: TITLE }), 'the trigger is named by the session title, not the docked plugin').toBe(titleSwitcher());
    expect((await menuNow()).checked).toEqual(['alpha']);
    await pickApp('conductor');
    expect(dockStore.get().id, 'the dock is closed').toBeNull();
    expect(mode()).toBe('hidden');
    expect(placement()).toEqual(['header']);
  });

  it('desktop focus: a split too narrow to fit keeps the switcher in the bar and the hidden header\'s title plain', async () => {
    // Invariant: a forced-full split is a pane slot, so the header (hidden, still mounted) renders no switcher: exactly one.
    stubResizeObserver();
    await mountApp();
    emitWidth(1100);
    await pickApp('alpha');
    await pressColumn('Dock to side');
    expect(mode(), 'fixture check: split').toBe('split');
    emitWidth(DOCK_PANEL_MIN_WIDTH + DOCK_TRANSCRIPT_MIN_WIDTH - 1);
    await settle();
    expect(mode(), 'fixture check: shown full').toBe('full');
    expect(location.hash, 'fixture check: still the session').toBe(ANCHOR);
    expect(placement()).toEqual(['pane']);
    expect(headerH1(), 'fixture check: the header is mounted').not.toBeNull();
    expect(titleSwitcher()).toBeNull();
  });

  it('focus mode with nothing listed: the title is a plain heading and no switcher exists', async () => {
    // Invariant (control): with no app listed the header renders today's plain h1.
    net.catalog = [];
    await mountApp();
    expect(placement()).toEqual([]);
    expect(headerH1()?.textContent).toBe(TITLE);
    expect(headerH1()!.querySelector('button')).toBeNull();
  });

  it('focus mode on a conducted worker: the title stays a plain heading beside its Back-to-owner chip, and the switcher shows again on a top-level session', async () => {
    // Invariant: only a top-level session's title is the switcher; a worker keeps its plain h1 and its own way up (the owner chip).
    const conductor: Instance = { id: 'c1', project: CONDUCT_PROJECT, status: 'idle', sessionId: 'sess-c', mode: 'default', title: 'The conductor' };
    const worker: Instance = { ...ACTIVE, title: TITLE, conducted: true, callerInstanceId: 'c1', rootSessionId: 'sess-c', parentSessionId: 'sess-c' };
    appStore.set({ instances: [worker, conductor] });
    await mountApp();
    expect(headerH1()?.textContent, 'fixture check: the worker is shown').toBe(TITLE);
    expect(screen.getByRole('button', { name: /^Back to / }), 'the Back-to-owner chip').toBeTruthy();
    expect(reads(), 'fixture check: the catalog was read').toBe(1);
    expect(placement(), 'a worker: no switcher').toEqual([]);
    expect(headerH1()!.querySelector('button')).toBeNull();
    await act(async () => { appStore.set({ activeId: 'c1' }); });
    await settle();
    expect(headerH1()?.textContent, 'fixture check: the conductor is shown').toBe('The conductor');
    expect(placement(), 'a top-level session: the title is the switcher').toEqual(['header']);
  });

  it.each(['view', 'interact'] as const)('under --ui %s the title switcher opens a stopped plugin (its start is POSTed) and Conductor returns, with no view-only refusal', async (ui) => {
    // Invariant: the switcher is navigation, not a mutation: every request it makes is on the view-only allowlist.
    setUiMode(ui);
    const refusals: unknown[] = [];
    const off = onViewOnlyRefusal((e) => refusals.push(e));
    try {
      net.status = { alpha: plainRow({ state: 'stopped' }), beta: keepRow() };
      await mountApp();
      expect(placement(), 'offered').toEqual(['header']);
      await pickApp('alpha');
      expect(location.hash).toBe('#plugin/alpha/');
      expect(net.calls).toContain('POST /api/plugins/alpha/start');
      await pickApp('conductor');
      expect(location.hash).toBe(ANCHOR);
      expect(placement()).toEqual(['header']);
      expect(refusals).toEqual([]);
    } finally { off(); }
  });

  describe('below md', () => {
    let prev = { width: 0, height: 0 };
    beforeEach(() => {
      prev = { width: window.innerWidth, height: window.innerHeight };
      happyDOM().setViewport({ width: 412, height: 915 });
    });
    afterEach(() => { happyDOM().setViewport(prev); });

    it('below md in focus a title pick replaces the session full-width; Close plugin, and separately the bar\'s Conductor, return to the session with the title switcher back', async () => {
      // Invariant: below md a way back always exists, and the bar holds exactly Switch app and Close plugin (no Open sidebar).
      await mountApp();
      expect(placement(), 'on the session').toEqual(['header']);
      await pickApp('alpha');
      expect(location.hash).toBe('#plugin/alpha/');
      expect(sessionHeader(), 'the full view replaces the session').toBeNull();
      expect(columnButtons()).toEqual(['Switch app', 'Close plugin']);
      await pressColumn('Close plugin');
      expect(location.hash, 'Close plugin returns').toBe(ANCHOR);
      expect(placement()).toEqual(['header']);
      await pickApp('beta');
      expect(location.hash).toBe('#plugin/beta/');
      await pickApp('conductor');
      expect(location.hash, 'the bar\'s Conductor returns').toBe(ANCHOR);
      expect(placement()).toEqual(['header']);
      expect(switcher()).toBe(titleSwitcher());
    });
  });
});

describe('with a sidebar', () => {
  beforeEach(() => {
    localStorage.clear();
    dockStore.set(readDockState());
    setDockCollapsed(false);
    resetHost(`/${ANCHOR}`);
    appStore.set({ instances: [{ ...ACTIVE, title: TITLE }] });
    net.catalog = DOCK_CATALOG;
    net.status = { alpha: plainRow(), beta: keepRow() };
  });
  afterEach(async () => {
    await go(ANCHOR);
    await endHost();
  });

  it('control: with a sidebar the session title is never a switcher; the sidebar holds the Apps button', async () => {
    // Invariant (non-goal guard): the `header` slot exists only without a sidebar; with one, the sidebar's Apps button is the entry point and the title a plain heading.
    await mountApp();
    expect(placement()).toEqual(['sidebar']);
    expect(headerH1()?.textContent).toBe(TITLE);
    expect(headerH1()!.querySelector('button')).toBeNull();
  });
});
