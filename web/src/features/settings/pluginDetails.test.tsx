// Settings → Plugins → Details: what the dialog shows for an entry's info page, that the card's actions work from it in
// every state, and that an installed plugin's row opens the same dialog.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Call, mockFetch } from './test/fetchMock';
import { ndjsonStream } from './test/ndjson';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));

import { setTheme } from '@/app/theme';
import { pluginsStore } from './PluginsSection';
import type { InfoPage, LibraryEntry, PluginRow } from './pluginLogic';
import { servePlugins, showTab, wrap } from './test/pluginsHarness';

const PAGED: LibraryEntry = { id: 'paged', name: 'Paged', description: 'Has a page.', repo: 'https://example.test/paged', installed: false, installedAs: null, updateAvailable: false, infoBranch: 'info' };
const PLAIN: LibraryEntry = { id: 'plain', name: 'Plain', description: 'Has no page.', repo: 'https://example.test/plain', installed: false, installedAs: null, updateAvailable: false };
const PAGE: InfoPage = { commit: 'c1', markdown: '# Welcome\n\n![shot](images/shot.light.png)', images: ['shot.light.png', 'shot.dark.png'] };
const INFO = '/api/plugins/library/paged/info';
const PLUGINS0 = pluginsStore.get();

let library: LibraryEntry[];
let rows: PluginRow[];
let calls: Call[];
let streams: ReturnType<typeof ndjsonStream>[];

function newStream(): Response {
  const s = ndjsonStream();
  streams.push(s);
  return s.response;
}
function serve(extra: Parameters<typeof mockFetch>[0] = {}) {
  calls = servePlugins(() => ({ rows, library, skipped: [], projects: [] }), {
    [`GET ${INFO}`]: () => PAGE,
    ...Object.fromEntries(['paged', 'plain'].flatMap((id) => ['install', 'update'].map((op) => [`POST /api/plugins/library/${id}/${op}`, newStream]))),
    ...extra,
  });
}
const infoGets = () => calls.filter((c) => /\/info$/.test(c.url)).map((c) => c.url);
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.url);
async function finish(result: unknown) {
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  await act(async () => { streams[0].push(result); streams[0].end(); });
}

async function openLibrary() {
  wrap();
  showTab('library');
  await waitFor(() => expect(document.querySelector('[data-entry]')).not.toBeNull());
}
const card = (id: string) => document.querySelector(`[data-entry="${id}"]`) as HTMLElement;
const detailsButton = (id: string) => within(card(id)).getByRole('button', { name: `Details of ${library.find((e) => e.id === id)!.name}` });
const openDetails = (id: string) => { const b = detailsButton(id); b.focus(); fireEvent.click(b); };
const dialog = () => screen.getByRole('dialog');
const inDialog = (name: string) => within(dialog()).getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => {
  library = [PAGED, PLAIN];
  rows = [];
  streams = [];
  pluginsStore.set(PLUGINS0);
  setTheme('light');
  serve();
});
afterEach(async () => {
  await act(async () => {
    for (const s of streams) { try { s.end(); } catch { /* already ended */ } }
    await new Promise((r) => setTimeout(r, 0));
  });
  setTheme('system');
  vi.unstubAllGlobals();
});

describe('Plugins → Details: the page', () => {
  it("each card's Details button carries its plugin's name", async () => {
    await openLibrary();
    expect(screen.getAllByRole('button', { name: /^Details/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Details of Paged', 'Details of Plain']);
  });

  it('asks for no page until Details is clicked, then shows it', async () => {
    await openLibrary();
    expect(infoGets()).toEqual([]);
    openDetails('paged');
    expect(await within(dialog()).findByRole('heading', { name: 'Welcome' })).toBeTruthy();
    expect(infoGets()).toEqual([INFO]);
  });

  it('an entry without a page shows its description, repo link and "No info page yet", and asks for nothing', async () => {
    await openLibrary();
    openDetails('plain');
    expect(within(dialog()).getByText('Has no page.')).toBeTruthy();
    expect(within(dialog()).getByText('No info page yet')).toBeTruthy();
    expect(within(dialog()).getByRole('link').getAttribute('href')).toBe('https://example.test/plain');
    expect(infoGets()).toEqual([]);
  });

  it('a repo no browser can open shows as text, not a link', async () => {
    library = [{ ...PLAIN, repo: 'catalog:plain.bundle' }];
    await openLibrary();
    openDetails('plain');
    expect(within(dialog()).getByText('catalog:plain.bundle')).toBeTruthy();
    expect(within(dialog()).queryByRole('link')).toBeNull();
  });

  it("a page that cannot be read shows the server's message", async () => {
    serve({ [`GET ${INFO}`]: () => ({ status: 502, json: { error: "could not reach the plugin's repo: no route", code: 'PLUGIN_INFO_UNREACHABLE' } }) });
    await openLibrary();
    openDetails('paged');
    const line = await within(dialog()).findByText("could not reach the plugin's repo: no route");
    expect(line.closest('[role="status"]')?.getAttribute('data-tone')).toBe('error');
  });

  it('a themed image follows the theme while the dialog is open', async () => {
    await openLibrary();
    openDetails('paged');
    const src = () => within(dialog()).getByRole('img', { name: 'shot' }).getAttribute('src');
    await waitFor(() => expect(src()).toBe(`${INFO}/images/shot.light.png?v=c1`));
    act(() => setTheme('dark'));
    expect(src()).toBe(`${INFO}/images/shot.dark.png?v=c1`);
    expect(infoGets()).toHaveLength(1);
  });

  it("an answer that arrives after the dialog moved on is not shown in the next entry's", async () => {
    library = [PAGED, { ...PLAIN, infoBranch: 'info' }];
    let release!: (r: Response) => void;
    const held = new Promise<Response>((r) => { release = r; });
    serve({ 'GET /api/plugins/library/plain/info': () => ({ commit: 'c2', markdown: '# Second', images: [] }) });
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo, init?: RequestInit) => (String(input) === INFO ? held : answer(input, init)));
    await openLibrary();
    openDetails('paged');
    fireEvent.click(inDialog('Close'));
    openDetails('plain');
    await within(dialog()).findByRole('heading', { name: 'Second' });
    await act(async () => { release(new Response(JSON.stringify(PAGE), { headers: { 'content-type': 'application/json' } })); await new Promise((r) => setTimeout(r, 0)); });
    expect(within(dialog()).queryByRole('heading', { name: 'Welcome' })).toBeNull();
    expect(within(dialog()).getByRole('heading', { name: 'Second' })).toBeTruthy();
  });
});

describe('Plugins → Details: focus', () => {
  // The keys that scroll act on the focused scroller, so it must be the element that holds the page.
  it.each([['a page', 'paged', 'Welcome'], ['no page', 'plain', 'No info page yet']])('opens on the part that scrolls: %s', async (_name, id, text) => {
    await openLibrary();
    openDetails(id);
    const body = (await within(dialog()).findByText(text)).closest('[data-details-body]');
    expect(body).not.toBeNull();
    expect(document.activeElement).toBe(body);
  });

  it('returns to the card\'s Details button on close', async () => {
    await openLibrary();
    openDetails('paged');
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(document.activeElement).toBe(detailsButton('paged')));
  });

  it('goes to Show installed when the install took the card out of the list', async () => {
    await openLibrary();
    openDetails('paged');
    fireEvent.click(inDialog('Install'));
    library = [{ ...PAGED, installed: true, installedAs: 'paged' }, PLAIN];
    await finish({ type: 'result', ok: true, result: { postClone: null } });
    await within(dialog()).findByText('installed as paged · up to date');
    expect(card('paged')).toBeNull();
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('switch', { name: 'Show installed' })));
  });
});

describe('Plugins → Details: the actions', () => {
  const STATES: [string, LibraryEntry, Parameters<typeof mockFetch>[0], RegExp][] = [
    ['no page', PLAIN, {}, /No info page yet/],
    ['failed', PAGED, { [`GET ${INFO}`]: () => ({ status: 404, json: { error: 'no branch' } }) }, /no branch/],
    ['loaded', PAGED, {}, /Welcome/],
  ];

  it.each(STATES)('Install works from the dialog: %s', async (_name, entry, routes, body) => {
    library = [entry];
    serve(routes);
    await openLibrary();
    openDetails(entry.id);
    await within(dialog()).findByText(body);
    fireEvent.click(inDialog('Install'));
    await waitFor(() => expect(posts()).toEqual([`/api/plugins/library/${entry.id}/install`]));
  });

  it.each(STATES)('Update works from the dialog of an installed entry: %s', async (_name, entry, routes, body) => {
    library = [{ ...entry, installed: true, installedAs: entry.id, updateAvailable: true }];
    serve(routes);
    await openLibrary();
    openDetails(entry.id);
    await within(dialog()).findByText(body);
    fireEvent.click(inDialog('Update'));
    await waitFor(() => expect(posts()).toEqual([`/api/plugins/library/${entry.id}/update`]));
  });

  it('stays open on the installed entry after an install that drops it from the list, without asking for the page again', async () => {
    await openLibrary();
    openDetails('paged');
    await within(dialog()).findByText('Welcome');
    fireEvent.click(inDialog('Install'));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => { streams[0].push({ type: 'chunk', text: 'Cloning into paged' }); });
    expect(within(dialog()).getByText('Cloning into paged')).toBeTruthy();

    library = [{ ...PAGED, installed: true, installedAs: 'paged' }, PLAIN];
    await finish({ type: 'result', ok: true, result: { postClone: null } });
    await within(dialog()).findByText('installed as paged · up to date');
    expect(within(dialog()).getByText(/^Installed Paged/)).toBeTruthy();
    expect(card('paged')).toBeNull();
    expect(within(dialog()).getByText('Welcome')).toBeTruthy();
    expect(infoGets()).toEqual([INFO]);
  });

  it("a failed install's message shows in the dialog, and not in the next dialog opened", async () => {
    await openLibrary();
    openDetails('paged');
    fireEvent.click(inDialog('Install'));
    await finish({ type: 'result', ok: false, error: 'git clone failed' });
    await within(dialog()).findByText(/Installing Paged failed: git clone failed/);
    fireEvent.click(inDialog('Close'));
    openDetails('plain');
    expect(within(dialog()).queryByText(/git clone failed/)).toBeNull();
  });

  it('Details opens while another entry is installing, with that dialog\'s Install locked', async () => {
    await openLibrary();
    fireEvent.click(within(card('plain')).getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(streams).toHaveLength(1));
    openDetails('paged');
    await within(dialog()).findByText('Welcome');
    expect(inDialog('Install').disabled).toBe(true);
  });
});

describe('Plugins → Details on the Installed tab', () => {
  // The row's id and name differ from the entry's: only the project ties them.
  const row = (project: string, over: Partial<PluginRow> = {}): PluginRow => ({ id: `${project}-plugin`, name: `${project} row`, project, state: 'stopped', enabled: true, hasBackend: true, ...over });
  const installed = (e: LibraryEntry, over: Partial<LibraryEntry> = {}): LibraryEntry => ({ ...e, installed: true, installedAs: `${e.id}-project`, ...over });
  const rowCard = (project: string) => document.querySelector(`[data-plugin="${project}-plugin"]`) as HTMLElement;
  const rowDetails = (project: string) => within(rowCard(project)).queryByRole('button', { name: /^Details of/ });
  const openRow = (project: string) => { const b = rowDetails(project)!; b.focus(); fireEvent.click(b); };
  /** Opens the section on its first tab; the Library tab is never shown. */
  async function openInstalled() {
    wrap();
    await waitFor(() => expect(document.querySelector('[data-plugin]')).not.toBeNull());
    expect(document.querySelector('[data-entry]')).toBeNull();
  }

  beforeEach(() => {
    library = [installed(PAGED), installed(PLAIN)];
    rows = [row('paged-project'), row('plain-project')];
  });

  it("opens the entry's page, with nothing to install, without the Library tab having been shown", async () => {
    await openInstalled();
    expect(infoGets()).toEqual([]);
    openRow('paged-project');
    expect(await within(dialog()).findByRole('heading', { name: 'Welcome' })).toBeTruthy();
    expect(within(dialog()).getByRole('heading', { name: 'Paged' })).toBeTruthy();
    expect(within(dialog()).getByText('installed as paged-project · up to date')).toBeTruthy();
    expect(within(dialog()).queryByRole('button', { name: /Install/ })).toBeNull();
    expect(infoGets()).toEqual([INFO]);
  });

  it('an entry without a page says so and links the repo; an offline repo shows as text', async () => {
    library = [installed(PLAIN), installed(PAGED, { infoBranch: undefined, repo: 'catalog:paged.bundle' })];
    await openInstalled();
    openRow('plain-project');
    expect(within(dialog()).getByText('No info page yet')).toBeTruthy();
    expect(within(dialog()).getByRole('link').getAttribute('href')).toBe('https://example.test/plain');
    fireEvent.click(inDialog('Close'));
    openRow('paged-project');
    expect(within(dialog()).getByText('No info page yet')).toBeTruthy();
    expect(within(dialog()).getByText('catalog:paged.bundle')).toBeTruthy();
    expect(infoGets()).toEqual([]);
  });

  it('only a row whose project an entry is installed as has the button, whatever the state of the plugin', async () => {
    library = [installed(PAGED), PLAIN];
    // `plain` is an entry's id and name, but that entry is not installed.
    rows = [row('paged-project', { state: 'invalid' }), row('plain', { name: 'Plain' }), row('own-project')];
    await openInstalled();
    expect(rowDetails('paged-project')).not.toBeNull();
    expect(rowDetails('plain')).toBeNull();
    expect(rowDetails('own-project')).toBeNull();
  });

  it('Update runs from the dialog when the plugin is behind', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    await waitFor(() => expect(posts()).toEqual(['/api/plugins/library/paged/update']));
  });

  it("returns focus to the row's button on close, also after an update from the dialog", async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    library = [installed(PAGED)];
    await finish({ type: 'result', ok: true, result: { project: 'paged-project', postPull: null, restarted: null } });
    await within(dialog()).findByText('installed as paged-project · up to date');
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(document.activeElement).toBe(rowDetails('paged-project')));
  });

  it('a library that cannot be loaded leaves the rows and their controls, without Details', async () => {
    serve({
      'GET /api/plugins/library': () => ({ status: 500, json: { error: 'library unavailable' } }),
      'POST /api/plugins/paged-project-plugin/start': () => ({}),
    });
    await openInstalled();
    expect(screen.queryByRole('button', { name: /^Details of/ })).toBeNull();
    // One line says so, where a failed load has always been reported.
    expect(screen.getAllByText(/library unavailable/)).toHaveLength(1);
    fireEvent.click(within(rowCard('paged-project')).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts()).toEqual(['/api/plugins/paged-project-plugin/start']));
  });

  const installedLine = () => screen.getByTestId('plugin-list').parentElement!.querySelector(':scope > [role="status"]')?.textContent ?? '';
  const libraryLine = () => screen.getByTestId('library-list').parentElement!.querySelector(':scope > [role="status"]')?.textContent ?? '';

  it.each([
    ['a failed pull', { type: 'result', ok: false, error: 'git pull failed' }, /^Updating Paged failed: git pull failed$/],
    ['a failed post-update command', { type: 'result', ok: true, result: { project: 'paged-project', postPull: { ran: true, ok: false, tail: 't' }, restarted: null } }, /^Updated Paged, but its post-update command failed/],
  ])('an update reports on both tabs after the dialog is closed: %s', async (_name, result, outcome) => {
    library = [installed(PAGED, { updateAvailable: true })];
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(installedLine()).toBe('Updating Paged…'));
    await finish(result);
    await waitFor(() => expect(installedLine()).toMatch(outcome));
    showTab('library');
    expect(libraryLine()).toMatch(outcome);
  });

  it('a clean update leaves no progress line on the Installed tab', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(installedLine()).toBe('Updating Paged…'));
    await finish({ type: 'result', ok: true, result: { project: 'paged-project', postPull: null, restarted: null } });
    await waitFor(() => expect(installedLine()).toBe('2 plugins'));
  });

  it('when the library fails to load after an update, the open dialog keeps its page and shows the outcome and the error', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    let down = false;
    serve({ 'GET /api/plugins/library': () => (down ? { status: 500, json: { error: 'library unavailable' } } : { entries: library, skipped: [] }) });
    await openInstalled();
    openRow('paged-project');
    await within(dialog()).findByText('Welcome');
    fireEvent.click(inDialog('Update'));
    down = true;
    await finish({ type: 'result', ok: true, result: { project: 'paged-project', postPull: null, restarted: null } });
    await within(dialog()).findByText('Updated Paged');
    expect(within(dialog()).getByText('Failed to load the Plugin Library: library unavailable')).toBeTruthy();
    expect(within(dialog()).getByText('Welcome')).toBeTruthy();

    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(document.activeElement).toBe(rowDetails('paged-project')));
    expect(installedLine()).toBe('Updated Paged');
  });

  it('focus goes to the Installed tab when the row is gone by the time the dialog closes', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    library = [installed(PAGED)];
    rows = [];
    await finish({ type: 'result', ok: true, result: { project: 'paged-project', postPull: null, restarted: null } });
    await within(dialog()).findByText('installed as paged-project · up to date');
    expect(rowCard('paged-project')).toBeNull();
    fireEvent.click(inDialog('Close'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('tab', { name: /^Installed/ })));
  });

  it('a dialog that closed because the library lost its entry stays closed when a later load brings the entry back', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    serve({ 'POST /api/plugins/rescan': () => ({ ok: true }) });
    await openInstalled();
    openRow('paged-project');
    fireEvent.click(inDialog('Update'));
    library = [];
    await finish({ type: 'result', ok: true, result: { project: 'paged-project', postPull: null, restarted: null } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    library = [installed(PAGED)];
    fireEvent.click(await screen.findByRole('button', { name: 'Rescan' }));
    await waitFor(() => expect(rowDetails('paged-project')).not.toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
