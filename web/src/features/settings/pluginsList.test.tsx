// Settings → Plugins: the list. What is in it, how each plugin is marked and grouped, its row's action, and how the
// keyboard moves through it.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { mockFetch, Call } from './test/fetchMock';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));

import { pluginsStore } from './pluginsStore';
import type { LibraryEntry, PluginRow, PluginSetup } from './pluginLogic';
import { groupNames, listed, nameButton, row, rowAction, servePlugins, statusText, stubSectionWidth, wrap } from './test/pluginsHarness';

type Row = PluginRow & { icon?: string | null; category?: string | null };
type Entry = LibraryEntry & { icon?: string; category?: string };
const plugin = (name: string, over: Partial<Row> = {}): Row => ({
  id: name.toLowerCase().replaceAll(' ', '-'), name, project: `${name.toLowerCase().replaceAll(' ', '-')}-project`, state: 'stopped', enabled: true, hasBackend: true, localOnly: [], ...over,
});
const entry = (name: string, over: Partial<Entry> = {}): Entry => {
  const id = name.toLowerCase().replaceAll(' ', '-');
  return { id, name, repo: `https://example.test/${id}`, installed: false, installedAs: null, updateAvailable: false, ...over };
};
/** The library entry `of` was installed from. */
const source = (of: Row, over: Partial<Entry> = {}): Entry => entry(of.name, { installed: true, installedAs: of.project, ...over });
const SETUP: PluginSetup = { entryId: 'x', hook: 'postPull', command: 'npm ci', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', code: 7, tail: 'npm ERR!' };
const BY_KEY = 'code-conductor:plugins-group-by';

const PLUGINS0 = pluginsStore.get();
let rows: Row[];
let library: Entry[];
let calls: Call[];

function serve(extra: Parameters<typeof mockFetch>[0] = {}) {
  calls = servePlugins(() => ({ rows, library, skipped: [], projects: [] }), extra);
}
async function show() {
  const view = wrap();
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  return view;
}
const groupBy = (name: 'Category' | 'Status') => within(screen.getByRole('group', { name: 'Group by' })).getByRole('button', { name });
const search = () => screen.getByRole('searchbox', { name: 'Search plugins' });

beforeEach(() => {
  rows = [];
  library = [];
  localStorage.removeItem(BY_KEY);
  pluginsStore.set(PLUGINS0);
  serve();
});
afterEach(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Plugins list → what is in it', () => {
  it('lists an installed plugin that is also in the library once, and an uninstalled one beside it', async () => {
    const kanban = plugin('Kanban');
    rows = [kanban];
    library = [source(kanban), entry('Wiki')];
    await show();
    expect(listed().sort()).toEqual(['Kanban', 'Wiki']);
  });

  it('without a library, the count says nothing of plugins that are not installed', async () => {
    rows = [plugin('Kanban')];
    serve({ 'GET /api/plugins/library': () => ({ status: 500, json: { error: 'library unavailable' } }) });
    await show();
    expect(document.querySelector('[data-plugins-lines]')!.firstChild!.textContent).toBe('1 installed');
  });

  it("two rows of one project, or with one id, are two items, and only one of a project's rows offers the library's Update", async () => {
    const good = plugin('Good', { id: 'good', project: 'shared' });
    const left = plugin('Leftover', { id: 'old', project: 'shared', state: 'invalid', enabled: false });
    rows = [left, good, plugin('Twin', { id: 'good', project: 'elsewhere', state: 'conflict' })];
    library = [source(good, { updateAvailable: true })];
    await show();
    expect(listed().sort()).toEqual(['Good', 'Leftover', 'Twin']);
    expect(within(screen.getByRole('region', { name: 'Plugins' })).getAllByRole('button', { name: /^Update / }).map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Update Good']);
  });

  it("gives an installed plugin its own icon and category, then the library's, then the plug under Other", async () => {
    const own = plugin('Own', { icon: 'rocket', category: 'Mine' });
    const fallback = plugin('Fallback', { icon: null, category: null, state: 'invalid' });
    const none = plugin('None');
    rows = [own, fallback, none];
    library = [source(own, { icon: 'globe', category: 'Library' }), source(fallback, { icon: 'globe', category: 'Library' }), entry('Uninstalled', { icon: 'brain', category: 'Library' })];
    await show();
    expect(listed('Mine')).toEqual(['Own']);
    expect(listed('Library')).toEqual(['Uninstalled']);
    expect(listed('Other')).toEqual(['None']);
    const icon = (name: string) => row(name).querySelector('svg')!.getAttribute('class');
    expect(icon('Own')).toContain('lucide-rocket');
    expect(icon('Fallback')).toContain('lucide-globe');
    expect(icon('Uninstalled')).toContain('lucide-brain');
    expect(icon('None')).toContain('lucide-plug');
  });
});

describe('Plugins list → status', () => {
  const ready = { state: 'ready' };
  it.each<[string, string, Partial<Row>, Partial<Entry> | null]>([
    ['running', 'running', ready, null],
    ['starting', 'starting', { state: 'starting' }, null],
    ['stopped', 'stopped', {}, null],
    ['always on', 'on', { state: 'enabled', hasBackend: false }, null],
    ['disabled', 'disabled', { state: 'disabled', enabled: false }, null],
    ['discovered', 'new', { state: 'discovered', enabled: false }, null],
    ['crashed', 'crashed', { state: 'crashed' }, null],
    ['failed', 'failed', { state: 'failed' }, null],
    ['invalid', 'invalid', { state: 'invalid' }, null],
    ['conflict', 'conflict', { state: 'conflict' }, null],
    ['incompatible', 'incompatible', { state: 'incompatible' }, null],
    ['a state cc does not know', 'molten', { state: 'molten' }, null],
    ['setup failed', 'setup failed', { ...ready, setup: SETUP }, null],
    ['setup interrupted', 'setup interrupted', { ...ready, setup: { ...SETUP, state: 'interrupted' } }, null],
    ['setup running', 'setup running', { ...ready, setup: { ...SETUP, state: 'running' } }, null],
    ['newer code', 'restart for new code', { ...ready, stale: true }, null],
    ['an update', 'update available', ready, { updateAvailable: true }],
    ['an update of a disabled plugin', 'update available', { state: 'disabled', enabled: false }, { updateAvailable: true }],
    ['a crash before an update', 'crashed', { state: 'crashed' }, { updateAvailable: true }],
  ])('%s reads "%s" as text', async (_name, label, over, from) => {
    const p = plugin('Subject', over);
    rows = [p];
    library = from ? [source(p, from)] : [];
    await show();
    expect(statusText('Subject')).toBe(label);
  });

  it('a plugin that is not installed, and one installed without a manifest, say so', async () => {
    library = [entry('Wiki'), entry('Ghost', { installed: true, installedAs: 'ghost' })];
    await show();
    expect(statusText('Wiki')).toBe('not installed');
    expect(statusText('Ghost')).toBe('no plugin found');
    expect(listed('Needs attention')).toEqual(['Ghost']);
  });
});

describe('Plugins list → groups', () => {
  const broken = plugin('Broken', { state: 'crashed', category: 'Alpha' });
  const ATTENTION: Row[] = [
    broken,
    plugin('Half', { state: 'ready', setup: SETUP, category: 'Alpha' }),
    plugin('Stale', { state: 'ready', stale: true, category: 'Alpha' }),
    plugin('Behind', { state: 'disabled', enabled: false, category: 'Alpha' }),
  ];

  it('a plugin that needs attention is in that group, first, and in no other, in both views', async () => {
    rows = [plugin('Fine', { state: 'ready', category: 'Alpha' }), ...ATTENTION];
    library = [source(ATTENTION[3], { updateAvailable: true })];
    await show();
    for (const view of ['Category', 'Status'] as const) {
      fireEvent.click(groupBy(view));
      expect(groupNames()[0], view).toBe('Needs attention');
      expect(listed('Needs attention'), view).toEqual(['Behind', 'Broken', 'Half', 'Stale']);
      expect(listed(), view).toHaveLength(5);
    }
  });

  it('by category: installed before uninstalled, one group for two spellings, Other last', async () => {
    rows = [plugin('Zed', { category: 'plan' }), plugin('Loose'), plugin('Tool', { category: 'Review' })];
    library = [entry('Abc', { category: 'Plan' }), entry('Aaa', { category: 'other' })];
    await show();
    expect(groupNames()).toEqual(['plan', 'Review', 'Other']);
    expect(listed('plan')).toEqual(['Zed', 'Abc']);
    expect(listed('Other')).toEqual(['Loose', 'Aaa']);
  });

  it('by status: the groups in their order, and none that is empty', async () => {
    rows = [
      plugin('Off', { state: 'disabled', enabled: false }), plugin('New', { state: 'discovered', enabled: false }),
      plugin('Conv', { state: 'enabled', hasBackend: false }), plugin('Idle'), plugin('Live', { state: 'ready' }), plugin('Booting', { state: 'starting' }),
    ];
    library = [entry('Wiki')];
    await show();
    fireEvent.click(groupBy('Status'));
    expect(groupNames()).toEqual(['Running', 'Stopped', 'Always on', 'Not enabled', 'Not installed']);
    expect(listed('Running')).toEqual(['Booting', 'Live']);
    expect(listed('Not enabled')).toEqual(['New', 'Off']);
  });

  it('Group by is kept in this browser for this cc, and a stored value it does not know reads as Category', async () => {
    rows = [plugin('Idle')];
    await show();
    expect(groupBy('Category').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(groupBy('Status'));
    cleanup();
    await show();
    expect(groupBy('Status').getAttribute('aria-pressed')).toBe('true');
    expect(groupBy('Category').getAttribute('aria-pressed')).toBe('false');
    // Tests run at the root path, where a cc's own key is its plain name.
    expect(localStorage.getItem(BY_KEY)).toBe('status');

    localStorage.setItem(BY_KEY, 'colour');
    cleanup();
    await show();
    expect(groupBy('Category').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Plugins list → the row action', () => {
  const HOOK = { postPull: 'npm ci' };
  it.each<[string, string | null, Partial<Row> | null, Partial<Entry> | null]>([
    ['not installed', 'Install', null, {}],
    ['stopped', 'Start', {}, null],
    ['crashed', 'Start', { state: 'crashed' }, null],
    ['running', 'Stop', { state: 'ready' }, null],
    ['starting', 'Stop', { state: 'starting' }, null],
    ['running older code', 'Restart', { state: 'ready', stale: true }, null],
    ['behind, running older code', 'Update', { state: 'ready', stale: true }, { updateAvailable: true }],
    ['setup failed, behind', 'Run setup again', { state: 'ready', setup: SETUP }, { ...HOOK, updateAvailable: true }],
    ['setup failed, with no command left', 'Stop', { state: 'ready', setup: SETUP }, {}],
    ['setup running elsewhere', null, { state: 'ready', setup: { ...SETUP, state: 'running' } }, { ...HOOK, updateAvailable: true }],
    ['disabled', 'Enable', { state: 'disabled', enabled: false }, null],
    ['new', 'Enable', { state: 'discovered', enabled: false }, null],
    ['backendless', null, { state: 'enabled', hasBackend: false }, null],
    ['on another system', null, { system: 'box', localOnly: ['PLUGIN_BACKEND_LOCAL_ONLY'] }, null],
    ['broken', null, { state: 'invalid' }, null],
    ['broken, behind', 'Update', { state: 'invalid' }, { updateAvailable: true }],
  ])('%s: %s', async (_name, label, over, from) => {
    const p = plugin('Subject', over ?? {});
    rows = over ? [p] : [];
    library = from ? [over ? source(p, from) : entry('Subject', from)] : [];
    await show();
    expect(nameButton('Subject')).toBeTruthy();
    expect(within(row('Subject')).getAllByRole('button').slice(1).map((b) => b.getAttribute('aria-label'))).toEqual(label ? [`${label} Subject`] : []);
  });
});

describe('Plugins list → search', () => {
  beforeEach(() => {
    rows = [plugin('Kanban', { id: 'board' }), plugin('Wiki', { project: 'wiki-home' })];
    library = [source(rows[0], { description: 'Cards in columns.' }), entry('Share', { description: 'Send a snippet.' })];
  });

  it.each([
    ['a name', 'KANB', ['Kanban']],
    ['an id', 'board', ['Kanban']],
    ['the description of an installed plugin', 'columns', ['Kanban']],
    ['the description of an uninstalled plugin', 'snippet', ['Share']],
    ['blank', '  ', ['Kanban', 'Share', 'Wiki']],
  ])('finds %s', async (_name, text, found) => {
    await show();
    fireEvent.change(search(), { target: { value: text } });
    expect(listed().sort()).toEqual(found);
  });

  it('with no match says so, and Clear search brings the list back with the focus in the box', async () => {
    await show();
    fireEvent.change(search(), { target: { value: 'zzz' } });
    expect(screen.getByText('No plugins match "zzz".')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(listed()).toHaveLength(3);
    expect(document.activeElement).toBe(search());
  });
});

describe('Plugins list → keyboard', () => {
  beforeEach(() => { rows = [plugin('Aa'), plugin('Bb'), plugin('Cc')]; });
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  const tabStops = () => within(screen.getByRole('region', { name: 'Plugins' })).getAllByRole('listitem')
    .filter((li) => within(li).getAllByRole('button').every((b) => b.tabIndex === 0)).map((li) => li.querySelector('button')!.textContent);

  it('the arrows, Home and End move between rows, and only the current row is in the tab order', async () => {
    await show();
    nameButton('Aa').focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(nameButton('Bb'));
    expect(tabStops()).toEqual(['Bb']);
    press('End');
    expect(document.activeElement).toBe(nameButton('Cc'));
    press('ArrowDown');
    expect(document.activeElement, 'the last row holds').toBe(nameButton('Cc'));
    press('ArrowUp');
    expect(document.activeElement).toBe(nameButton('Bb'));
    rowAction('Bb')!.focus();
    press('Home');
    expect(document.activeElement, 'from a row action too').toBe(nameButton('Aa'));
    expect(location.hash, 'moving selects nothing').toBe('#settings/plugins');
  });

  it('when the search hides the current row, the first row left is the tab stop', async () => {
    await show();
    act(() => nameButton('Aa').focus());
    press('End');
    expect(tabStops()).toEqual(['Cc']);
    fireEvent.change(search(), { target: { value: 'b' } });
    expect(tabStops()).toEqual(['Bb']);
  });

  it('a row whose action moves it to another group keeps the focus, on its action while it has one, else on its name', async () => {
    stubSectionWidth(1000);
    rows = [plugin('Aa', { state: 'ready', stale: true }), plugin('Bb', { state: 'invalid' })];
    library = [source(rows[1], { updateAvailable: true })];
    serve({
      'POST /api/plugins/aa/restart': () => { rows = [{ ...rows[0], stale: false }, rows[1]]; return {}; },
      'POST /api/plugins/library/bb/update': () => { rows = [rows[0], plugin('Bb', { state: 'enabled', hasBackend: false })]; library = [source(rows[1])]; return { project: 'bb-project', postPull: null, restarted: null }; },
    });
    await show();
    act(() => rowAction('Aa')!.focus());
    fireEvent.click(rowAction('Aa')!);
    await waitFor(() => expect(listed('Needs attention')).toEqual(['Bb']));
    expect(document.activeElement).toBe(rowAction('Aa'));

    act(() => rowAction('Bb')!.focus());
    fireEvent.click(rowAction('Bb')!);
    await waitFor(() => expect(groupNames()).toEqual(['Other']));
    expect(rowAction('Bb')).toBeNull();
    expect(document.activeElement).toBe(nameButton('Bb'));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });
});
