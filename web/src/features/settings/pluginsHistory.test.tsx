// Settings → Plugins: a plugin's page in the address and in the browser's history. One pane pushes an entry per plugin
// and every way back goes up to the list; two panes replace the address. happy-dom runs history.back() and its popstate
// synchronously.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(), capabilities: vi.fn(() => null) }));

import { loadCapabilities } from '@shared/capabilities';
import { openView, syncRoute } from '@/state/route';
import { pluginsStore } from './pluginsStore';
import type { LibraryEntry, PluginRow } from './pluginLogic';
import { backToList, control, details, listed, nameButton, openAt, queryDetails, queryRow, rowAction, servePlugins, stubSectionWidth } from './test/pluginsHarness';

const LIST = '#settings/plugins';
const plugin = (name: string, over: Partial<PluginRow> = {}): PluginRow => ({ id: name.toLowerCase(), name, project: `${name.toLowerCase()}-project`, state: 'stopped', enabled: true, hasBackend: true, localOnly: [], ...over });
const WIKI: LibraryEntry = { id: 'wiki', name: 'Wiki', repo: 'https://example.test/wiki', installed: false, installedAs: null, updateAvailable: false };
const PLUGINS0 = pluginsStore.get();
let rows: PluginRow[];
let library: LibraryEntry[];

/** Opens Settings → Plugins from a session, as a link in cc does: one pushed entry above the session's. */
async function openFromSession() {
  const view = openAt('#session=x');
  act(() => openView(LIST));
  await waitFor(() => expect(screen.queryByRole('heading', { level: 2, name: 'Plugins' })).not.toBeNull());
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  return view;
}
const scroller = () => document.querySelector('[data-settings-view] > .overflow-y-auto') as HTMLElement;
const settingsBack = () => screen.getAllByRole('button', { name: 'Back' });
const elsewhere = () => screen.queryByTestId('elsewhere');

beforeEach(() => {
  rows = [plugin('Aa'), plugin('Bb')];
  library = [WIKI];
  pluginsStore.set(PLUGINS0);
  vi.mocked(loadCapabilities).mockReset().mockResolvedValue({ remoteSystems: false, voice: false });
  servePlugins(() => ({ rows, library, skipped: [], projects: [] }), { 'POST /api/plugins/bb/start': () => ({}) });
});
afterEach(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  cleanup();
  history.replaceState(null, '', '/');
  syncRoute();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Plugins → one pane', () => {
  it.each<[string, () => void]>([
    ['the page\'s "All plugins"', backToList],
    ['Settings\' Back in the phone header', () => fireEvent.click(settingsBack()[0])],
    ['Settings\' Back beside the sections', () => fireEvent.click(settingsBack()[1])],
    ['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })],
    ['the Plugins link', () => fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: 'Plugins' }))],
    ['the browser\'s Back', () => act(() => history.back())],
  ])('selecting adds one history entry, and %s returns to the list where it was, with the focus on the row', async (_name, goBack) => {
    await openFromSession();
    const entries = history.length;
    scroller().scrollTop = 120;
    fireEvent.scroll(scroller());
    fireEvent.click(nameButton('Bb'));
    expect(history.length).toBe(entries + 1);
    expect(location.hash).toBe(`${LIST}/project/bb-project/bb`);
    expect(details('Bb')).toBeTruthy();
    expect(queryRow('Aa'), 'the list is gone while a plugin shows').toBeNull();
    expect(scroller().scrollTop, 'the page opens at its top').toBe(0);
    expect(document.activeElement).toBe(within(details('Bb')).getByRole('heading', { name: 'Bb' }));

    goBack();
    expect(location.hash).toBe(LIST);
    expect(queryDetails()).toBeNull();
    expect(scroller().scrollTop).toBe(120);
    expect(document.activeElement).toBe(nameButton('Bb'));
    expect(elsewhere()).toBeNull();
    // From the list, the same Back leaves Settings.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(elsewhere()).not.toBeNull();
  });

  it('another section opened from a plugin\'s page takes the place of the list, so one Escape there leaves Settings', async () => {
    await openFromSession();
    fireEvent.click(nameButton('Bb'));
    const archived = within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: 'Archived' });
    archived.focus();
    fireEvent.click(archived);
    expect(location.hash).toBe('#settings/archived');
    expect(document.activeElement, 'the list that was passed takes no focus').toBe(archived);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(elsewhere()).not.toBeNull();
  });

  it('a plugin opened by its address from the list also leaves the list where it was', async () => {
    await openFromSession();
    scroller().scrollTop = 120;
    fireEvent.scroll(scroller());
    act(() => { history.pushState({ ccView: 1, ccList: 1 }, '', `/${LIST}/project/bb-project/bb`); syncRoute(); });
    expect(details('Bb')).toBeTruthy();
    expect(scroller().scrollTop).toBe(0);
    backToList();
    expect(scroller().scrollTop).toBe(120);
  });

  it("a row's action opens its plugin's page", async () => {
    await openFromSession();
    fireEvent.click(rowAction('Bb')!);
    expect(details('Bb')).toBeTruthy();
    expect(location.hash).toBe(`${LIST}/project/bb-project/bb`);
    await waitFor(() => expect(control('Start').getAttribute('aria-disabled')).not.toBe('true'));
  });

  it('from a link to a plugin, Back writes the list and stays in cc', async () => {
    openAt(`${LIST}/library/wiki`);
    await waitFor(() => expect(queryDetails('Wiki')).not.toBeNull());
    const entries = history.length;
    backToList();
    expect(location.hash).toBe(LIST);
    expect(history.length).toBe(entries);
    expect(listed()).toHaveLength(3);
  });
});

describe('Plugins → one pane, opened by its address', () => {
  const heading = () => within(details('Wiki')).getByRole('heading', { name: 'Wiki' });
  /** Opens the address while the library is still on its way; returns what lets it in. */
  function openLoading() {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const held = new ReadableStream<Uint8Array>({ start: (c) => { body = c; } });
    servePlugins(() => ({ rows, library, skipped: [], projects: [] }), { 'GET /api/plugins/library': () => new Response(held) });
    openAt(`${LIST}/library/wiki`);
    return () => { body.enqueue(new TextEncoder().encode(JSON.stringify({ entries: library, skipped: [] }))); body.close(); };
  }

  it('the name heading gets the focus once the plugin is found', async () => {
    const arrive = openLoading();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'All plugins' })).not.toBeNull());
    expect(queryDetails()).toBeNull();
    arrive();
    await waitFor(() => expect(queryDetails('Wiki')).not.toBeNull());
    expect(document.activeElement).toBe(heading());
  });

  it.each<[string, () => HTMLElement]>([
    ['outside the page', () => within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: 'Archived' })],
    ['on "All plugins"', () => screen.getByRole('button', { name: 'All plugins' })],
  ])('the focus stays where the user put it while the plugin loaded: %s', async (_name, where) => {
    const arrive = openLoading();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'All plugins' })).not.toBeNull());
    const el = where();
    el.focus();
    arrive();
    await waitFor(() => expect(queryDetails('Wiki')).not.toBeNull());
    expect(document.activeElement).toBe(el);
  });
});

describe('Plugins → two panes', () => {
  it('selecting replaces the address, and Back leaves Settings', async () => {
    stubSectionWidth(1000);
    await openFromSession();
    const entries = history.length;
    fireEvent.click(nameButton('Bb'));
    expect(location.hash).toBe(`${LIST}/project/bb-project/bb`);
    expect(details('Bb')).toBeTruthy();
    expect(history.length).toBe(entries);
    expect(screen.queryByRole('button', { name: 'All plugins' })).toBeNull();
    act(() => history.back());
    expect(elsewhere()).not.toBeNull();
  });
});

describe('Plugins → addresses', () => {
  it.each<[string, PluginRow]>([
    ['a project with a slash, a percent sign and spaces', plugin('Odd', { id: 'a/b', project: 'my 100%/proj' })],
    ['a plugin without an id', plugin('Nameless', { id: null as unknown as string, project: 'broken', state: 'invalid' })],
  ])('%s: the address a selection writes opens the same plugin', async (_name, p) => {
    rows = [plugin('Aa'), p];
    await openFromSession();
    fireEvent.click(nameButton(p.name));
    const address = location.hash;
    expect(address).not.toBe(LIST);
    cleanup();
    openAt(address);
    await waitFor(() => expect(queryDetails(p.name)).not.toBeNull());
    expect(location.hash).toBe(address);
  });

  it.each([
    ['an id the project no longer uses', `${LIST}/project/bb-project/old-id`, 'Bb', `${LIST}/project/bb-project/bb`],
    ['the library address of an installed plugin', `${LIST}/library/bb-entry`, 'Bb', `${LIST}/project/bb-project/bb`],
  ])('%s opens the plugin, under its own address', async (_name, address, name, own) => {
    library = [{ ...WIKI, id: 'bb-entry', name: 'Bb entry', installed: true, installedAs: 'bb-project' }];
    openAt(address);
    await waitFor(() => expect(queryDetails(name)).not.toBeNull());
    await waitFor(() => expect(location.hash).toBe(own));
  });

  it.each([
    ['a bad escape', `${LIST}/project/%E0%A4%A/x`],
    ['an unknown plugin', `${LIST}/library/nope`],
    ['a form that names nothing', `${LIST}/whatever`],
    ['a project form without a project', `${LIST}/project`],
    ['a project form with an empty project', `${LIST}/project/`],
    ['a project form with an empty id', `${LIST}/project/bb-project/`],
    ['a library form without an entry', `${LIST}/library`],
    ['a library form with an empty entry', `${LIST}/library/`],
    ['an empty first segment', `${LIST}//project/bb-project/bb`],
  ])('%s shows the list and says the plugin is not there', async (_name, address) => {
    openAt(address);
    // One wait for all three: the details show the same message for a moment before the redirect.
    await waitFor(() => {
      expect(location.hash).toBe(LIST);
      expect(listed()).toHaveLength(3);
      expect(screen.queryByText('That plugin is no longer here.')).not.toBeNull();
    });
  });
});
