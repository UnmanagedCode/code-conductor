// Settings → Plugins: a plugin's details. What selecting one shows, where an action's progress and result appear, and what
// is left when a list cannot be loaded.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Call, mockFetch } from './test/fetchMock';
import { ndjsonStream } from './test/ndjson';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(), capabilities: vi.fn(() => null) }));

import { loadCapabilities } from '@shared/capabilities';
import { setTheme } from '@/app/theme';
import { pluginsStore } from './pluginsStore';
import type { InfoPage, LibraryEntry, PluginRow } from './pluginLogic';
import {
  backToList, control, details, fact, leaveAndReenter, line, lines, listed, locked, nameButton, openAt, openPlugin, queryControl, queryDetails, resizeSection, rowAction,
  servePlugins, statusText, strip, stubSectionWidth, wrap, type Project,
} from './test/pluginsHarness';

const PAGED: LibraryEntry = { id: 'paged', name: 'Paged', description: 'Has a page.', repo: 'https://example.test/paged', installed: false, installedAs: null, updateAvailable: false, infoBranch: 'info' };
const PLAIN: LibraryEntry = { id: 'plain', name: 'Plain', description: 'Has no page.', repo: 'https://example.test/plain', installed: false, installedAs: null, updateAvailable: false };
const PAGE: InfoPage = { commit: 'c1', markdown: '# Welcome\n\n![shot](images/shot.light.png)', images: ['shot.light.png', 'shot.dark.png'] };
const INFO = '/api/plugins/library/paged/info';
// The row's id and name differ from the entry's: only the project ties them.
const pluginRow = (project: string, over: Partial<PluginRow> = {}): PluginRow => ({ id: `${project}-plugin`, name: `${project} row`, project, state: 'stopped', enabled: true, hasBackend: true, localOnly: [], ...over });
const installed = (e: LibraryEntry, over: Partial<LibraryEntry> = {}): LibraryEntry => ({ ...e, installed: true, installedAs: `${e.id}-project`, ...over });
const down = (error: string) => ({ status: 500, json: { error } });
const LIBRARY_DOWN = 'Failed to load the Plugin Library: library unavailable';
const GONE = 'That plugin is no longer here.';
const PLUGINS0 = pluginsStore.get();

let library: LibraryEntry[];
let rows: PluginRow[];
let projects: Project[];
let calls: Call[];
let streams: ReturnType<typeof ndjsonStream>[];

function newStream(): Response {
  const s = ndjsonStream();
  streams.push(s);
  return s.response;
}
function serve(extra: Parameters<typeof mockFetch>[0] = {}) {
  calls = servePlugins(() => ({ rows, library, skipped: [], projects }), {
    [`GET ${INFO}`]: () => PAGE,
    'POST /api/plugins/rescan': () => ({}),
    ...Object.fromEntries(['paged', 'plain'].flatMap((id) => ['install', 'update'].map((op) => [`POST /api/plugins/library/${id}/${op}`, newStream]))),
    ...extra,
  });
}
const infoGets = () => calls.filter((c) => /\/info$/.test(c.url)).map((c) => c.url);
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.url);
async function chunk(text: string, n = 0) {
  await waitFor(() => expect(streams.length).toBeGreaterThan(n));
  await act(async () => { streams[n].push({ type: 'chunk', text }); });
}
async function finish(result: unknown, n = 0) {
  await waitFor(() => expect(streams.length).toBeGreaterThan(n));
  await act(async () => { streams[n].push(result); streams[n].end(); });
}
const INSTALL_OK = { type: 'result', ok: true, result: { postClone: null } };
const updateOk = (project: string, over = {}) => ({ type: 'result', ok: true, result: { project, postPull: null, restarted: null, ...over } });

const loaded = () => waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
async function show() {
  wrap();
  await loaded();
}
async function rescan() {
  backToList();
  fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
  await waitFor(() => expect(locked(screen.getByRole('button', { name: 'Rescan' }))).toBe(false));
}

beforeEach(() => {
  library = [PAGED, PLAIN];
  rows = [];
  projects = [];
  streams = [];
  pluginsStore.set(PLUGINS0);
  vi.mocked(loadCapabilities).mockReset().mockResolvedValue({ remoteSystems: false, voice: false });
  setTheme('light');
  serve();
});
afterEach(async () => {
  await act(async () => {
    for (const s of streams) { try { s.end(); } catch { /* already ended */ } }
    await new Promise((r) => setTimeout(r, 0));
  });
  cleanup();
  setTheme('system');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Plugins → details', () => {
  it('selecting a plugin shows its description, controls, info page and facts, with no dialog', async () => {
    library = [installed(PAGED)];
    rows = [pluginRow('paged-project', {
      state: 'ready', version: '1.2.3', gitHead: 'abcdef0123', port: 4321, manifestSource: { type: 'worktree', name: 'wt' },
      conventions: [{ name: 'Tidy', description: 'Keep it tidy.', hasScaffold: true }], roles: [{}], playbooks: [{}, {}],
    })];
    await show();
    fireEvent.click(nameButton('paged-project row'));
    const el = within(details('paged-project row'));
    expect(el.getByText('Has a page.')).toBeTruthy();
    for (const name of ['Stop', 'Disable']) expect(el.getByRole('button', { name })).toBeTruthy();
    expect(el.getByRole('switch', { name: 'Auto-start paged-project row' })).toBeTruthy();
    expect(await el.findByRole('heading', { name: 'Welcome' })).toBeTruthy();
    expect(fact('Version')!.textContent).toContain('1.2.3');
    expect(fact('Version')!.textContent).toContain('Up to date');
    expect(fact('Port')!.textContent).toBe('4321');
    expect(fact('Project')!.textContent).toContain('paged-project');
    expect(fact('Project')!.textContent).toContain('found in worktree wt');
    expect(within(fact('Runs from')!).getByLabelText('Active version of paged-project row')).toBeTruthy();
    expect(fact('Runs from')!.textContent).toContain('running main @ abcdef0');
    for (const text of ['1 project convention', '1 role', '2 playbooks', 'Tidy · setup steps', 'Keep it tidy.']) expect(el.getByText(text)).toBeTruthy();
    expect(el.getByRole('link').getAttribute('href')).toBe('https://example.test/paged');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says everything that needs attention, not only the first reason', async () => {
    library = [installed(PLAIN, { updateAvailable: true })];
    rows = [pluginRow('plain-project', { state: 'ready', stale: true })];
    await show();
    const el = within(openPlugin('plain-project row'));
    for (const text of ['running', 'restart for new code', 'update available']) expect(el.getByText(text), text).toBeTruthy();
    for (const name of ['Update', 'Restart', 'Stop', 'Disable']) expect(el.getByRole('button', { name }), name).toBeTruthy();
  });
});

describe('Plugins → details: the info page', () => {
  it('is asked for when its plugin is selected, and not before', async () => {
    await show();
    expect(listed()).toEqual(['Paged', 'Plain']);
    expect(infoGets()).toEqual([]);
    expect(await within(openPlugin('Paged')).findByRole('heading', { name: 'Welcome' })).toBeTruthy();
    expect(infoGets()).toEqual([INFO]);
  });

  it('a plugin without one shows its description, repo link and "No info page yet", and asks for nothing', async () => {
    await show();
    const el = within(openPlugin('Plain'));
    expect(el.getByText('Has no page.')).toBeTruthy();
    expect(el.getByText('No info page yet')).toBeTruthy();
    expect(el.getByRole('link').getAttribute('href')).toBe('https://example.test/plain');
    expect(infoGets()).toEqual([]);
  });

  it('a repo no browser can open shows as text, not a link', async () => {
    library = [{ ...PLAIN, repo: 'catalog:plain.bundle' }];
    await show();
    const el = within(openPlugin('Plain'));
    expect(el.getByText('catalog:plain.bundle')).toBeTruthy();
    expect(el.queryByRole('link')).toBeNull();
  });

  it("one that cannot be read shows the server's message", async () => {
    serve({ [`GET ${INFO}`]: () => ({ status: 502, json: { error: "could not reach the plugin's repo: no route", code: 'PLUGIN_INFO_UNREACHABLE' } }) });
    await show();
    const text = await within(openPlugin('Paged')).findByText("could not reach the plugin's repo: no route");
    expect(text.closest('[role="status"]')?.getAttribute('data-tone')).toBe('error');
  });

  it('a themed image follows the theme while it shows', async () => {
    await show();
    openPlugin('Paged');
    const src = () => within(details()).getByRole('img', { name: 'shot' }).getAttribute('src');
    await waitFor(() => expect(src()).toBe(`${INFO}/images/shot.light.png?v=c1`));
    act(() => setTheme('dark'));
    expect(src()).toBe(`${INFO}/images/shot.dark.png?v=c1`);
    expect(infoGets()).toHaveLength(1);
  });

  it("an answer that arrives after another plugin was selected is not shown in that plugin's details", async () => {
    library = [PAGED, { ...PLAIN, infoBranch: 'info' }];
    let release!: (r: Response) => void;
    const held = new Promise<Response>((r) => { release = r; });
    serve({ 'GET /api/plugins/library/plain/info': () => ({ commit: 'c2', markdown: '# Second', images: [] }) });
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo, init?: RequestInit) => (String(input) === INFO ? held : answer(input, init)));
    await show();
    openPlugin('Paged');
    openPlugin('Plain');
    await within(details()).findByRole('heading', { name: 'Second' });
    await act(async () => { release(new Response(JSON.stringify(PAGE), { headers: { 'content-type': 'application/json' } })); await new Promise((r) => setTimeout(r, 0)); });
    expect(within(details()).queryByRole('heading', { name: 'Welcome' })).toBeNull();
    expect(within(details()).getByRole('heading', { name: 'Second' })).toBeTruthy();
  });
});

describe('Plugins → details: actions and their results', () => {
  const STATES: [string, LibraryEntry, Parameters<typeof mockFetch>[0], RegExp][] = [
    ['no page', PLAIN, {}, /No info page yet/],
    ['failed', PAGED, { [`GET ${INFO}`]: () => ({ status: 404, json: { error: 'no branch' } }) }, /no branch/],
    ['loaded', PAGED, {}, /Welcome/],
  ];

  it.each(STATES)('Install works whatever became of the info page: %s', async (_name, entry, routes, body) => {
    library = [entry];
    serve(routes);
    await show();
    await within(openPlugin(entry.name)).findByText(body);
    fireEvent.click(control('Install'));
    await waitFor(() => expect(posts()).toEqual([`/api/plugins/library/${entry.id}/install`]));
  });

  it.each(STATES)('Update works whatever became of the info page: %s', async (_name, entry, routes, body) => {
    library = [installed(entry, { updateAvailable: true })];
    rows = [pluginRow(`${entry.id}-project`)];
    serve(routes);
    await show();
    await within(openPlugin(`${entry.id}-project row`)).findByText(body);
    fireEvent.click(control('Update'));
    await waitFor(() => expect(posts()).toEqual([`/api/plugins/library/${entry.id}/update`]));
  });

  it("a row's action selects its plugin; progress, live output and result show in its details and nowhere else", async () => {
    stubSectionWidth(1000);
    await show();
    fireEvent.click(rowAction('Plain')!);
    await waitFor(() => expect(strip().text).toBe('Installing Plain…'));
    expect(details('Plain')).toBeTruthy();
    await chunk('Cloning into plain');
    expect(strip().output).toContain('Cloning into plain');
    expect(line()).not.toMatch(/Plain/);
    openPlugin('Paged');
    expect(strip().text).toBe('');
    expect(locked(control('Install')), 'one action at a time').toBe(true);

    await finish({ type: 'result', ok: false, error: 'git clone failed', tail: 'fatal: no route' });
    expect(strip().text, 'the result is not shown at another plugin').toBe('');
    expect(line()).not.toMatch(/clone/);
    openPlugin('Plain');
    expect(strip()).toEqual({ text: 'Installing Plain failed: git clone failed', tone: 'error', output: 'fatal: no route' });
  });

  it('a failure without output of its own keeps the live output; a success drops it', async () => {
    await show();
    openPlugin('Plain');
    fireEvent.click(control('Install'));
    await chunk('Cloning into plain');
    await finish({ type: 'result', ok: false, error: 'git clone failed' });
    await waitFor(() => expect(strip().output).toBe('Cloning into plain'));

    fireEvent.click(control('Install'));
    await chunk('Cloning again', 1);
    library = [PAGED, installed(PLAIN)];
    rows = [pluginRow('plain-project')];
    await finish(INSTALL_OK, 1);
    await waitFor(() => expect(strip()).toEqual({ text: 'Installed Plain', tone: 'ok', output: '' }));
  });

  it('a result with output survives reopening Settings and one without does not; an action on another plugin leaves an error in place', async () => {
    library = [PAGED, PLAIN];
    rows = [pluginRow('idle')];
    serve({ 'POST /api/plugins/idle-plugin/start': () => down('port taken'), 'POST /api/plugins/idle-plugin/disable': () => ({}) });
    openAt('#settings/plugins');
    await loaded();
    openPlugin('Plain');
    fireEvent.click(control('Install'));
    await finish({ type: 'result', ok: false, error: 'git clone failed', tail: 'fatal: no route' });
    openPlugin('idle row');
    fireEvent.click(control('Start'));
    await waitFor(() => expect(strip().text).toMatch(/port taken/));
    openPlugin('Plain');
    expect(strip().text, 'kept by the other plugin\'s action').toMatch(/git clone failed/);

    await leaveAndReenter('plugins');
    await loaded();
    openPlugin('Plain');
    expect(strip()).toEqual({ text: 'Installing Plain failed: git clone failed', tone: 'error', output: 'fatal: no route' });
    openPlugin('idle row');
    expect(strip().text).toBe('');
  });

  it('Update all puts each failure and its output at its own plugin, and the summary on the list line', async () => {
    library = [installed(PAGED, { updateAvailable: true }), installed(PLAIN, { updateAvailable: true })];
    rows = [pluginRow('paged-project'), pluginRow('plain-project')];
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Update all (2)' }));
    await finish({ type: 'result', ok: false, error: 'git pull failed', tail: 'fatal: diverged' });
    await finish(updateOk('plain-project', { postPull: { ran: true, ok: false, tail: 'npm ERR! plain' } }), 1);
    await waitFor(() => expect(line()).toMatch(/^Updated 1 of 2 plugins — Paged failed: git pull failed; Updated Plain, but its setup failed/));
    expect(listed(), 'the list stays').toHaveLength(2);
    openPlugin('paged-project row');
    expect(strip()).toEqual({ text: 'Updating Paged failed: git pull failed', tone: 'error', output: 'fatal: diverged' });
    openPlugin('plain-project row');
    expect(strip().text).toMatch(/^Updated Plain, but its setup failed/);
    expect(strip().output).toBe('npm ERR! plain');
  });

  it('installing keeps the pane: the page is asked for once and stays, and the address becomes the installed plugin\'s', async () => {
    await show();
    await within(openPlugin('Paged')).findByText('Welcome');
    expect(location.hash).toBe('#settings/plugins/library/paged');
    const pane = details();
    fireEvent.click(control('Install'));
    await chunk('Cloning into paged');
    library = [installed(PAGED), PLAIN];
    rows = [pluginRow('paged-project')];
    await finish(INSTALL_OK);
    await waitFor(() => expect(location.hash).toBe('#settings/plugins/project/paged-project/paged-project-plugin'));
    expect(details('paged-project row')).toBe(pane);
    expect(strip().text).toBe('Installed Paged');
    expect(within(pane).getByText('Welcome')).toBeTruthy();
    expect(infoGets()).toEqual([INFO]);
    expect(queryControl('Install')).toBeNull();
    expect(control('Start')).toBeTruthy();
  });

  it.each<[string, () => HTMLElement]>([
    ['the info page', () => within(details()).getByRole('link', { name: 'guide' })],
    ['the facts', () => details().querySelector<HTMLElement>(`aside a[href="${PAGED.repo}"]`)!],
  ])('an install puts the facts before the info page and keeps what is in both, with the focus in %s', async (_name, where) => {
    serve({ [`GET ${INFO}`]: () => ({ ...PAGE, markdown: 'Read the [guide](https://example.test/guide).' }) });
    await show();
    openPlugin('Paged');
    const guide = await within(details()).findByRole('link', { name: 'guide' });
    const facts = within(details()).getByRole('complementary');
    const factsFirst = () => !!(facts.compareDocumentPosition(guide) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(factsFirst(), 'not installed: the info page is first').toBe(false);
    fireEvent.click(control('Install'));
    const focused = where();
    focused.focus();
    library = [installed(PAGED), PLAIN];
    rows = [pluginRow('paged-project')];
    await finish(INSTALL_OK);
    await waitFor(() => expect(queryDetails('paged-project row')).not.toBeNull());
    expect(facts.isConnected && guide.isConnected, 'both are still the same').toBe(true);
    expect(factsFirst(), 'installed: the facts are first').toBe(true);
    expect(document.activeElement).toBe(focused);
    expect(infoGets()).toEqual([INFO]);
  });

  it.each<[string, string, Partial<PluginRow>, string, 'ok' | 'muted' | 'error']>([
    ['Start that came up', 'Start', { state: 'ready' }, 'Started', 'ok'],
    ['Start that did not', 'Start', { state: 'crashed' }, 'Now crashed', 'error'],
    ['Start still going', 'Start', { state: 'starting' }, 'Now starting', 'muted'],
    ['Disable', 'Disable', { state: 'disabled', enabled: false }, 'Disabled', 'ok'],
  ])('%s says what the plugin is now', async (_name, name, after, text, tone) => {
    rows = [pluginRow('idle')];
    const answer = () => { rows = [pluginRow('idle', after)]; return {}; };
    serve({ 'POST /api/plugins/idle-plugin/start': answer, 'POST /api/plugins/idle-plugin/disable': answer });
    await show();
    openPlugin('idle row');
    fireEvent.click(control(name));
    await waitFor(() => expect(strip()).toMatchObject({ text, tone }));
  });
});

describe('Plugins → a list that does not load', () => {
  it('without the library a plugin can still be stopped, disabled and switched to another version, and the details say why the rest is missing', async () => {
    rows = [pluginRow('live', { state: 'ready' })];
    projects = [{ name: 'live', worktrees: [{ worktreeName: 'wt' }] }];
    serve({
      'GET /api/plugins/library': () => down('library unavailable'),
      ...Object.fromEntries(['stop', 'disable', 'version'].map((op) => [`POST /api/plugins/live-plugin/${op}`, () => ({})])),
    });
    await show();
    expect(lines().map((l) => l.textContent)).toContain(LIBRARY_DOWN);
    openPlugin('live row');
    expect(screen.getAllByText(LIBRARY_DOWN)).toHaveLength(1);
    fireEvent.click(control('Stop'));
    await waitFor(() => expect(locked(control('Stop'))).toBe(false));
    fireEvent.change(within(details()).getByLabelText('Active version of live row'), { target: { value: 'worktree:wt' } });
    await waitFor(() => expect(locked(control('Stop'))).toBe(false));
    fireEvent.click(control('Disable'));
    await waitFor(() => expect(posts()).toEqual(['stop', 'version', 'disable'].map((op) => `/api/plugins/live-plugin/${op}`)));
  });

  it('without the plugins an installed entry reads "state unknown", needs attention, and offers Update and its setup', async () => {
    library = [installed(PLAIN, { updateAvailable: true, postPull: 'npm ci' }), PAGED];
    serve({ 'GET /api/plugins': () => down('plugins unavailable') });
    await show();
    expect(statusText('Plain')).toBe('state unknown');
    expect(listed('Needs attention')).toEqual(['Plain']);
    openPlugin('Plain');
    expect(control('Update')).toBeTruthy();
    expect(control('Run setup again')).toBeTruthy();
  });

  it('a library that fails after an update leaves the page, the result and the error in the details', async () => {
    library = [installed(PAGED, { updateAvailable: true })];
    rows = [pluginRow('paged-project')];
    let isDown = false;
    serve({ 'GET /api/plugins/library': () => (isDown ? down('library unavailable') : { entries: library, skipped: [] }) });
    await show();
    await within(openPlugin('paged-project row')).findByText('Welcome');
    fireEvent.click(control('Update'));
    isDown = true;
    await finish(updateOk('paged-project'));
    await waitFor(() => expect(strip().text).toBe('Updated Paged'));
    expect(within(document.body).getByText(LIBRARY_DOWN)).toBeTruthy();
    expect(within(details()).getByText('Welcome')).toBeTruthy();
  });

  it('a link to a library plugin says that the library could not be loaded', async () => {
    serve({ 'GET /api/plugins/library': () => down('library unavailable') });
    openAt('#settings/plugins/library/paged');
    await waitFor(() => expect(screen.queryByText(/library could not be loaded/)).not.toBeNull());
    expect(screen.queryByText(GONE)).toBeNull();
  });
});

describe('Plugins → a plugin that disappears', () => {
  beforeEach(() => { rows = [pluginRow('one'), pluginRow('two')]; library = []; });

  it('one pane: the list comes back with a sentence saying so', async () => {
    serve({ 'POST /api/plugins/two-plugin/disable': () => { rows = [pluginRow('one')]; return {}; } });
    await show();
    openPlugin('two row');
    fireEvent.click(control('Disable'));
    await waitFor(() => expect(line()).toBe(GONE));
    expect(queryDetails()).toBeNull();
    expect(listed()).toEqual(['one row']);
    expect(location.hash).toBe('#settings/plugins');
  });

  it('two panes: the details say so, and no other plugin is selected', async () => {
    stubSectionWidth(1000);
    await show();
    openPlugin('two row');
    rows = [pluginRow('one')];
    await rescan();
    await waitFor(() => expect(screen.queryByText(GONE)).not.toBeNull());
    expect(queryDetails()).toBeNull();
    expect(nameButton('one row').getAttribute('aria-current')).toBeNull();
  });
});

describe('Plugins → two panes', () => {
  beforeEach(() => stubSectionWidth(1000));

  it('the first plugin shows without being written to the address, and stays when an action reorders the list', async () => {
    library = [];
    rows = [pluginRow('bb'), pluginRow('aa')];
    await show();
    expect(details('aa row')).toBeTruthy();
    expect(nameButton('aa row').getAttribute('aria-current')).toBe('true');
    expect(location.hash).toBe('#settings/plugins');
    rows = [pluginRow('aa'), pluginRow('bb', { state: 'crashed' })];
    await rescan();
    await waitFor(() => expect(listed()[0]).toBe('bb row'));
    expect(details('aa row')).toBeTruthy();
  });

  it('a search that hides the selected plugin leaves its details open', async () => {
    await show();
    openPlugin('Plain');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search plugins' }), { target: { value: 'paged' } });
    expect(listed()).toEqual(['Paged']);
    expect(details('Plain')).toBeTruthy();
  });

  it('the page follows the width it gets: narrower, the selected plugin shows alone; wider, beside the list again', async () => {
    await show();
    openPlugin('Plain');
    resizeSection(700);
    expect(details('Plain')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Plugins' })).toBeNull();
    resizeSection(1000);
    expect(details('Plain')).toBeTruthy();
    expect(listed()).toHaveLength(2);
  });
});

describe('Plugins → the width crosses the two-pane limit', () => {
  const LOG = 'listening on 41000';
  const FAILED = { entryId: 'paged', hook: 'postPull', command: 'npm ci', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', code: 7, tail: 'npm ERR!' } as const;
  const heading = (name: string) => within(details(name)).getByRole('heading', { name });
  const listScroller = () => screen.getByRole('region', { name: 'Plugins' }).querySelector<HTMLElement>('.overflow-y-auto')!;
  const NAME = 'paged-project row';
  beforeEach(async () => {
    stubSectionWidth(1000);
    library = [installed(PAGED), PLAIN];
    rows = [pluginRow('aa'), pluginRow('paged-project', { setup: FAILED })];
    serve({ 'GET /api/plugins/paged-project-plugin/log': () => ({ text: LOG, exists: true }) });
    await show();
    openPlugin(NAME);
    await waitFor(() => expect(within(details()).queryByRole('heading', { name: 'Welcome' })).not.toBeNull());
  });

  it('the details stay as they are both ways: the loaded page, what is open and the focus', async () => {
    const log = control('Log');
    fireEvent.click(log);
    await waitFor(() => expect(details().textContent).toContain(LOG));
    const setup = within(details()).getByText('Setup output').closest('details')!;
    setup.open = true;
    log.focus();
    for (const width of [700, 1000]) {
      resizeSection(width);
      expect(document.activeElement, `the focus at ${width}px`).toBe(log);
      expect(details().textContent, `the log at ${width}px`).toContain(LOG);
      expect(within(details()).getByText('Setup output').closest('details')!.open, `the setup output at ${width}px`).toBe(true);
      expect(within(details()).queryByRole('heading', { name: 'Welcome' }), `the info page at ${width}px`).not.toBeNull();
    }
    expect(infoGets()).toEqual([INFO]);
  });

  it.each<[string, () => HTMLElement]>([
    ['the list', () => nameButton('aa row')],
    ['the page header', () => screen.getByRole('button', { name: 'Rescan' })],
    ['the details as a whole', () => screen.getByRole('region', { name: `Details of ${NAME}` })],
  ])('narrower, the name heading takes over the focus from %s', (_name, where) => {
    where().focus();
    resizeSection(700);
    expect(document.activeElement).toBe(heading(NAME));
  });

  it("wider, the plugin's row takes over the focus from \"All plugins\"", () => {
    resizeSection(700);
    screen.getByRole('button', { name: 'All plugins' }).focus();
    resizeSection(1000);
    expect(document.activeElement).toBe(nameButton(NAME));
  });

  it('a focus that is nowhere in the page is left alone', () => {
    expect(document.activeElement).toBe(document.body);
    resizeSection(700);
    expect(document.activeElement).toBe(document.body);
    resizeSection(1000);
    expect(document.activeElement).toBe(document.body);
  });

  it('the list comes back beside the details where it was scrolled', () => {
    listScroller().scrollTop = 120;
    resizeSection(700);
    expect(screen.queryByRole('region', { name: 'Plugins' })).toBeNull();
    resizeSection(1000);
    expect(listScroller().scrollTop).toBe(120);
  });
});

describe('Plugins → the width crosses the two-pane limit with nothing chosen', () => {
  it("the list stays, and takes over the focus from the first plugin's details on that plugin's row", async () => {
    stubSectionWidth(1000);
    await show();
    const row = nameButton('Paged');
    control('Install').focus();
    resizeSection(700);
    expect(nameButton('Paged')).toBe(row);
    expect(document.activeElement).toBe(row);
    resizeSection(1000);
    expect(document.activeElement).toBe(row);
  });
});
