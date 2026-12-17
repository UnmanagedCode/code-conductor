import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ndjsonStream } from './test/ndjson';
import { leaveAndReenter, openAt, servePlugins, showTab, switchTo, wrap, type Project, type Skip } from './test/pluginsHarness';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(), capabilities: vi.fn(() => null) }));

import { loadCapabilities } from '@shared/capabilities';
import { pluginsStore } from './PluginsSection';
import type { LibraryEntry, PluginRow } from './pluginLogic';

type Stream = ReturnType<typeof ndjsonStream>;

const SHARE: LibraryEntry = { id: 'code-share', name: 'Code Share', description: 'Share code snippets.', repo: 'https://example.test/code-share', installed: false, installedAs: null, updateAvailable: false };
const UP_TO_DATE: LibraryEntry = { ...SHARE, installed: true, installedAs: 'code-share', updateAvailable: false };
const BEHIND: LibraryEntry = { id: 'behind', name: 'Behind', repo: 'https://example.test/behind', installed: true, installedAs: 'behind', updateAvailable: true };
const CAUGHT_UP: LibraryEntry = { ...BEHIND, updateAvailable: false };
const CURRENT: LibraryEntry = { id: 'current', name: 'Current', repo: 'https://example.test/current', installed: true, installedAs: 'current', updateAvailable: false };
const WIDGET: LibraryEntry = { id: 'tool-x', name: 'Widget', description: 'Pastes things', repo: 'https://example.test/tool-x', installed: false, installedAs: null, updateAvailable: false };
const PL: PluginRow = { id: 'pl', name: 'Pl', project: 'pl', state: 'stopped', enabled: true, hasBackend: true, localOnly: [] };
const WIDGET_ROW: PluginRow = { id: 'tool-x', name: 'Widget', project: 'other', state: 'stopped', enabled: true, hasBackend: true, localOnly: [] };
const OFF: PluginRow = { id: 'off', name: 'Off', project: 'off', state: 'stopped', enabled: false, hasBackend: true, localOnly: [] };

let rows: PluginRow[];
let library: LibraryEntry[];
let skipped: Skip[];
let projects: Project[];
let streams: Stream[];
let calls: ReturnType<typeof servePlugins>;
const STORE0 = pluginsStore.get();

function newStream(): Response {
  const s = ndjsonStream();
  streams.push(s);
  return s.response;
}
function serve(extra: Parameters<typeof servePlugins>[1] = {}) {
  streams = [];
  calls = servePlugins(() => ({ rows, library, skipped, projects }), {
    'POST /api/plugins/library/code-share/install': newStream,
    'POST /api/plugins/library/behind/update': newStream,
    'POST /api/plugins/rescan': () => ({ ok: true }),
    ...extra,
  });
}
const streamAt = async (n: number): Promise<Stream> => { await waitFor(() => expect(streams.length).toBeGreaterThan(n)); return streams[n]; };
const finish = (s: Stream) => act(async () => { s.push({ type: 'result', ok: true, result: { id: 'x', postClone: null, project: 'p', postPull: null, restarted: null } }); s.end(); });

const entry = (id: string) => document.querySelector(`[data-entry="${id}"]`) as HTMLElement | null;
const entryIds = () => Array.from(document.querySelectorAll('[data-entry]')).map((e) => e.getAttribute('data-entry'));
const libLine = () => (Array.from(screen.getByTestId('library-list').parentElement!.children).find((el) => el.getAttribute('role') === 'status') as HTMLElement | undefined)?.textContent ?? '';
const rowIds = () => Array.from(document.querySelectorAll('[data-plugin]')).map((e) => e.getAttribute('data-plugin'));
const installedLine = () => (Array.from(screen.getByTestId('plugin-list').parentElement!.children).find((el) => el.getAttribute('role') === 'status') as HTMLElement | undefined)?.textContent ?? '';
const installedFilter = () => screen.getByRole('searchbox', { name: 'Filter installed' }) as HTMLInputElement;
const typeInstalled = (q: string) => fireEvent.change(installedFilter(), { target: { value: q } });
const installedEmpty = () => document.querySelector('[data-installed-empty]') as HTMLElement | null;
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const filterInput = () => screen.getByRole('searchbox', { name: 'Filter library' }) as HTMLInputElement;
const showInstalledSwitch = () => screen.getByRole('switch', { name: 'Show installed' });
const typeQuery = (q: string) => fireEvent.change(filterInput(), { target: { value: q } });
const empty = () => document.querySelector('[data-library-empty]') as HTMLElement | null;
const gets = (url: string) => calls.filter((c) => c.method === 'GET' && c.url === url).length;
const loaded = () => waitFor(() => expect(screen.getByRole('tab', { name: /^Library\s*\d/ })).toBeTruthy());

beforeEach(() => {
  rows = [PL];
  library = [SHARE];
  skipped = [];
  projects = [];
  pluginsStore.set(STORE0);
  vi.mocked(loadCapabilities).mockReset().mockResolvedValue({ remoteSystems: false, voice: false });
  serve();
});
afterEach(async () => {
  await act(async () => {
    for (const s of streams) { try { s.end(); } catch { /* already ended */ } }
    await new Promise((r) => setTimeout(r, 0));
  });
  vi.unstubAllGlobals();
});

describe('Plugins → tabs', () => {
  // The tabs show exactly one section at a time, each with its own header actions.
  it('shows Installed first, and one list with its own header actions per tab', async () => {
    wrap();
    await screen.findByTestId('plugin-list');
    expect(tab(/^Installed/).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('library-list')).toBeNull();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Update all/ })).toBeNull();

    showTab('library');
    await screen.findByTestId('library-list');
    expect(tab(/^Library/).getAttribute('aria-selected')).toBe('true');
    expect(tab(/^Installed/).getAttribute('aria-selected')).toBe('false');
    expect(screen.queryByTestId('plugin-list')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rescan' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Update all/ })).toBeTruthy();
  });

  // The labels carry the unfiltered counts: installed plugins, and library entries not yet installed.
  it('labels carry the installed-plugin and not-installed counts, follow a reload, and ignore the filter', async () => {
    rows = [PL, OFF];
    library = [SHARE, CURRENT];
    wrap();
    await waitFor(() => expect(tab(/^Installed/).textContent).toMatch(/Installed\s*2$/));
    expect(tab(/^Library/).textContent).toMatch(/Library\s*1$/);

    rows = [PL];
    library = [SHARE, WIDGET, CURRENT];
    fireEvent.click(await screen.findByRole('button', { name: 'Rescan' }));
    await waitFor(() => expect(tab(/^Installed/).textContent).toMatch(/Installed\s*1$/));
    expect(tab(/^Library/).textContent).toMatch(/Library\s*2$/);

    showTab('library');
    typeQuery('nothing matches this');
    expect(entryIds()).toEqual([]);
    expect(tab(/^Library/).textContent).toMatch(/Library\s*2$/);
    expect(tab(/^Installed/).textContent).toMatch(/Installed\s*1$/);
  });

  // The persistence decision: the module store keeps the tab, query and toggle across a section switch and a Settings reopen.
  it('keeps the selected tab, the query and Show installed across a section switch and a Settings reopen', async () => {
    library = [SHARE, CURRENT];
    openAt('#settings/plugins');
    await loaded();
    showTab('library');
    typeQuery('cur');
    fireEvent.click(showInstalledSwitch());
    await waitFor(() => expect(entryIds()).toEqual(['current']));

    const expectKept = async () => {
      await waitFor(() => expect(gets('/api/plugins/library')).toBeGreaterThan(0));
      await screen.findByTestId('library-list');
      expect(tab(/^Library/).getAttribute('aria-selected')).toBe('true');
      expect(filterInput().value).toBe('cur');
      expect(showInstalledSwitch().getAttribute('aria-checked')).toBe('true');
      await waitFor(() => expect(entryIds()).toEqual(['current']));
    };
    await switchTo('archived');
    await switchTo('plugins');
    await expectKept();
    await leaveAndReenter('plugins');
    await expectKept();
  });
});

describe('Plugins → Library filter', () => {
  // The text filter's fields and normalization, end to end.
  it('filters by name, description and id, case-insensitively, and clearing restores every entry', async () => {
    library = [SHARE, WIDGET, CURRENT];
    wrap();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['code-share', 'tool-x']));
    typeQuery('CODE SHARE');
    expect(entryIds()).toEqual(['code-share']);
    typeQuery('pastes');
    expect(entryIds()).toEqual(['tool-x']);
    typeQuery('tool-x');
    expect(entryIds()).toEqual(['tool-x']);
    typeQuery('');
    expect(entryIds()).toEqual(['code-share', 'tool-x']);
  });

  // Show installed defaults OFF and hides only up-to-date installed entries; the status line says how many are hidden.
  it('Show installed starts off, hides only up-to-date installed entries and says so on the status line', async () => {
    library = [SHARE, BEHIND, CURRENT];
    wrap();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['code-share', 'behind']));
    expect(showInstalledSwitch().getAttribute('aria-checked')).toBe('false');
    expect(entry('current')).toBeNull();
    expect(libLine()).toContain('showing 2 of 3');

    fireEvent.click(showInstalledSwitch());
    expect(entryIds()).toEqual(['code-share', 'behind', 'current']);
    expect(libLine()).not.toContain('showing');
    expect(libLine()).toMatch(/^3 in library/);
  });

  // The status line's filter wording, reached through the search box with Show installed on, so the query alone hides entries.
  it('names how many entries a query hides on the status line, with Show installed on', async () => {
    library = [SHARE, BEHIND, CURRENT];
    wrap();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['code-share', 'behind']));
    fireEvent.click(showInstalledSwitch());
    expect(libLine()).toBe('3 in library · 2 installed');
    typeQuery('be');
    expect(entryIds()).toEqual(['behind']);
    expect(libLine()).toBe('3 in library · 2 installed · showing 1 of 3');
    typeQuery('');
    expect(libLine()).toBe('3 in library · 2 installed');
  });

  // The busy-entry exception: the entry an action runs on stays while it runs, then leaves once it is up to date.
  it('keeps the entry an update runs on visible while it runs, then hides it once up to date', async () => {
    library = [BEHIND, CURRENT];
    openAt('#settings/plugins');
    await loaded();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['behind']));
    fireEvent.click(within(entry('behind')!).getByRole('button', { name: 'Update' }));
    const s = await streamAt(0);

    // A reload mid-run already finds Behind up to date.
    library = [CAUGHT_UP, CURRENT];
    await switchTo('archived');
    await switchTo('plugins');
    await waitFor(() => expect(gets('/api/plugins/library')).toBe(2));
    await waitFor(() => expect(within(entry('behind')!).getByRole('button', { name: 'Updating…' })).toBeTruthy());
    expect(entry('current')).toBeNull();

    await finish(s);
    await waitFor(() => expect(entry('behind')).toBeNull());
    expect(libLine()).toContain('showing 0 of 2');
  });

  // The install note: the just-installed, up-to-date entry leaves the view, so the line says where it went.
  it('an install that lands up to date leaves the Library view and the status line names where it went', async () => {
    library = [SHARE];
    wrap();
    showTab('library');
    await waitFor(() => expect(entry('code-share')).not.toBeNull());
    fireEvent.click(within(entry('code-share')!).getByRole('button', { name: 'Install' }));
    const s = await streamAt(0);
    library = [UP_TO_DATE];
    await finish(s);
    await waitFor(() => expect(entry('code-share')).toBeNull());
    expect(libLine()).toBe('Installed Code Share; it is now under Installed');
  });

  // The empty states offer the way out and leave the grid mounted without a status role.
  it('says every library plugin is installed and up to date, and Show installed lists them', async () => {
    library = [CURRENT, UP_TO_DATE];
    wrap();
    showTab('library');
    await waitFor(() => expect(empty()?.getAttribute('data-library-empty')).toBe('all-installed'));
    expect(screen.getByTestId('library-list')).toBeTruthy();
    expect(empty()!.getAttribute('role')).toBeNull();
    fireEvent.click(within(empty()!).getByRole('button', { name: 'Show installed' }));
    expect(entryIds()).toEqual(['current', 'code-share']);
    expect(empty()).toBeNull();
    fireEvent.click(showInstalledSwitch());
    expect(empty()?.getAttribute('data-library-empty')).toBe('all-installed');

  });

  it('a query that matches nothing says so and Clear search restores the list', async () => {
    library = [SHARE, CURRENT];
    wrap();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['code-share']));
    typeQuery('zzz');
    expect(empty()?.getAttribute('data-library-empty')).toBe('no-match');
    expect(within(empty()!).queryByRole('button', { name: 'Show installed' })).toBeNull();
    fireEvent.click(within(empty()!).getByRole('button', { name: 'Clear search' }));
    expect(filterInput().value).toBe('');
    expect(entryIds()).toEqual(['code-share']);
    expect(empty()).toBeNull();
  });

  it('a no-match list offers Show installed when a hidden installed entry matches', async () => {
    library = [SHARE, CURRENT];
    wrap();
    showTab('library');
    await waitFor(() => expect(entryIds()).toEqual(['code-share']));
    typeQuery('current');
    expect(empty()?.getAttribute('data-library-empty')).toBe('no-match');
    fireEvent.click(within(empty()!).getByRole('button', { name: 'Show installed' }));
    expect(entryIds()).toEqual(['current']);
    expect(empty()).toBeNull();
  });

  it('an empty library shows no empty-state block, only its status line', async () => {
    library = [];
    wrap();
    showTab('library');
    await waitFor(() => expect(libLine()).toBe('No library entries.'));
    expect(empty()).toBeNull();
  });
});

describe('Plugins → Installed filter', () => {
  // Pins the field set (name, id), the normalisation, the status wording, and that the tab chip ignores the filter.
  it('filters installed plugins by name and id, case-insensitively, names the hidden count on the status line, and clearing restores every row', async () => {
    rows = [PL, OFF, WIDGET_ROW];
    wrap();
    await waitFor(() => expect(rowIds()).toEqual(['pl', 'off', 'tool-x']));
    expect(installedLine()).toBe('3 plugins');
    typeInstalled('WIDGET');
    expect(rowIds()).toEqual(['tool-x']);
    expect(installedLine()).toBe('3 plugins · showing 1 of 3');
    expect(tab(/^Installed/).textContent).toMatch(/Installed\s*3$/);
    typeInstalled('  tool-x ');
    expect(rowIds()).toEqual(['tool-x']);
    typeInstalled('other'); // the project is not searched
    expect(rowIds()).toEqual([]);
    typeInstalled('');
    expect(rowIds()).toEqual(['pl', 'off', 'tool-x']);
    expect(installedLine()).toBe('3 plugins');
  });

  // Pins the no-match state (a non-status notice, grid stays mounted) and its way out.
  it('a query matching no installed plugin says so, and Clear search restores the list', async () => {
    rows = [PL, WIDGET_ROW];
    wrap();
    await waitFor(() => expect(rowIds()).toEqual(['pl', 'tool-x']));
    typeInstalled('zzz');
    expect(rowIds()).toEqual([]);
    const block = installedEmpty()!;
    expect(block.getAttribute('data-installed-empty')).toBe('no-match');
    expect(block.textContent).toContain('zzz');
    expect(block.getAttribute('role')).toBeNull();
    expect(screen.getByTestId('plugin-list')).toBeTruthy();
    fireEvent.click(within(block).getByRole('button', { name: 'Clear search' }));
    expect(installedFilter().value).toBe('');
    expect(rowIds()).toEqual(['pl', 'tool-x']);
    expect(installedEmpty()).toBeNull();
  });

  // Pins that an action note owns the status line unchanged: the filter's `showing X of N` suffix never rides on it.
  it('an action note shows on the status line without the showing suffix while the filter hides rows', async () => {
    rows = [PL, WIDGET_ROW];
    let release!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { release = () => { c.enqueue(new TextEncoder().encode('{"ok":true}')); c.close(); }; } });
    serve({ 'POST /api/plugins/rescan': () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) });
    wrap();
    await waitFor(() => expect(rowIds()).toEqual(['pl', 'tool-x']));
    typeInstalled('wid');
    expect(installedLine()).toBe('2 plugins · showing 1 of 2');
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    await waitFor(() => expect(installedLine()).toBe('Rescanning…'));
    expect(rowIds()).toEqual(['tool-x']);
    await act(async () => release());
    await waitFor(() => expect(installedLine()).toBe('2 plugins · showing 1 of 2'));
  });

  // Pins that the block appears only when the filter emptied the list.
  it('no installed plugins shows no empty-state block, only its status line', async () => {
    rows = [];
    wrap();
    await waitFor(() => expect(installedLine()).toMatch(/^No plugins found\./));
    expect(installedEmpty()).toBeNull();
  });

  // Pins per-pane independence and that both queries persist in the module store.
  it('the Installed and Library queries are independent and both survive a section switch and a Settings reopen', async () => {
    rows = [PL, WIDGET_ROW];
    library = [SHARE, WIDGET];
    openAt('#settings/plugins');
    await loaded();
    typeInstalled('wid');
    expect(rowIds()).toEqual(['tool-x']);
    showTab('library');
    await screen.findByTestId('library-list');
    expect(filterInput().value).toBe('');
    expect(entryIds()).toEqual(['code-share', 'tool-x']);
    typeQuery('share');
    expect(entryIds()).toEqual(['code-share']);

    const expectKept = async () => {
      await waitFor(() => expect(filterInput().value).toBe('share'));
      showTab('installed');
      await screen.findByTestId('plugin-list');
      expect(installedFilter().value).toBe('wid');
      expect(rowIds()).toEqual(['tool-x']);
      showTab('library');
    };
    await switchTo('archived');
    await switchTo('plugins');
    await expectKept();
    await leaveAndReenter('plugins');
    await expectKept();
  });
});

describe('Plugins → grid cards', () => {
  // No card content is lost by the grid: every installed-row control and every library-entry control still renders inside its list.
  it('renders each card’s controls inside its grid', async () => {
    const exit = { pid: 1, startedAt: new Date(0).toISOString(), at: new Date(0).toISOString(), how: 'exit' as const, code: 3, signal: null, stopRequested: false, lastAliveAt: null };
    rows = [{ ...PL, exits: [exit] }];
    library = [SHARE, BEHIND];
    wrap();
    const list = await screen.findByTestId('plugin-list');
    const row = await waitFor(() => { const r = list.querySelector('[data-plugin="pl"]') as HTMLElement; expect(r).toBeTruthy(); return r; });
    for (const name of ['Start', 'Disable', 'Backend log']) expect(within(row).getByRole('button', { name })).toBeTruthy();
    expect(within(row).getByLabelText('Active version of Pl')).toBeTruthy();
    expect(within(row).getByRole('switch', { name: 'Auto-start Pl' })).toBeTruthy();
    expect(row.textContent).toContain('Last exit:');

    showTab('library');
    const grid = await screen.findByTestId('library-list');
    await waitFor(() => expect(grid.querySelector('[data-entry="code-share"]')).toBeTruthy());
    expect(within(grid.querySelector('[data-entry="code-share"]') as HTMLElement).getByRole('button', { name: 'Install' })).toBeTruthy();
    const behind = grid.querySelector('[data-entry="behind"]') as HTMLElement;
    expect(within(behind).getByRole('button', { name: 'Update' })).toBeTruthy();
    expect(behind.textContent).toContain('installed as behind');
  });

  // The one-action guard is the store's, not a tab's: an install running on Library keeps the Installed controls locked.
  it('an install running on the Library tab keeps the Installed controls disabled until it lands', async () => {
    rows = [PL];
    library = [SHARE];
    wrap();
    showTab('library');
    await waitFor(() => expect(entry('code-share')).not.toBeNull());
    fireEvent.click(within(entry('code-share')!).getByRole('button', { name: 'Install' }));
    const s = await streamAt(0);

    showTab('installed');
    await screen.findByTestId('plugin-list');
    expect((screen.getByRole('button', { name: 'Rescan' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true);

    library = [UP_TO_DATE];
    await finish(s);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Rescan' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
