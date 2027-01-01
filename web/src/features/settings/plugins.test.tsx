import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Skip, Project } from './test/pluginsHarness';
import { mockFetch, type Call } from './test/fetchMock';
import { ndjsonStream } from './test/ndjson';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(), capabilities: vi.fn(() => null) }));

import { loadCapabilities } from '@shared/capabilities';
import { loadPlugins, pluginsStore } from './pluginsStore';
import type { LibraryEntry, PluginRow } from './pluginLogic';
import { pluginsChangeStore, pluginsChangedSignal } from './pluginsSignal';
import {
  control, details, fact, leaveAndReenter, line, lineTone, lines, listed, locked, openAt, openPlugin, queryControl, queryRow, rowAction, servePlugins, statusText, strip,
  stubSectionWidth, switchTo, wrap,
} from './test/pluginsHarness';

type Stream = ReturnType<typeof ndjsonStream>;
type Final = { type: 'result'; ok: true; result: Record<string, unknown> } | { type: 'result'; ok: false; error: string; tail?: string };
type Held = { response: Response; release: (json: unknown) => void };

const SHARE: LibraryEntry = { id: 'code-share', name: 'Code Share', description: 'Share code snippets.', repo: 'https://example.test/code-share', installed: false, installedAs: null, updateAvailable: false };
const INSTALLED: LibraryEntry = { ...SHARE, installed: true, installedAs: 'code-share', updateAvailable: true };
const UP_TO_DATE: LibraryEntry = { ...INSTALLED, updateAvailable: false };
// Uninstalled, beside Code Share: its Install must lock while another entry's action runs.
const OTHER: LibraryEntry = { id: 'other', name: 'Other', repo: 'https://example.test/other', installed: false, installedAs: null, updateAvailable: false };
// Installed and behind: its Update must lock while Code Share's runs.
const BEHIND: LibraryEntry = { id: 'behind', name: 'Behind', repo: 'https://example.test/behind', installed: true, installedAs: 'behind', updateAvailable: true };
const CURRENT: LibraryEntry = { id: 'current', name: 'Current', repo: 'https://example.test/current', installed: true, installedAs: 'current', updateAvailable: false };
// An enabled, stopped backend plugin (Start, the version select, auto-start, Disable) and a disabled one (Enable): every control of an installed plugin.
const PL: PluginRow = { id: 'pl', name: 'Pl', project: 'pl', state: 'stopped', enabled: true, hasBackend: true, localOnly: [] };
const OFF: PluginRow = { id: 'off', name: 'Off', project: 'off', state: 'disabled', enabled: false, hasBackend: true, localOnly: [] };
// Code Share's plugin once it is installed.
const SHARE_ROW: PluginRow = { id: 'code-share', name: 'Code Share', project: 'code-share', state: 'enabled', enabled: true, hasBackend: false, localOnly: [] };
// Two plugins in the updated project and one elsewhere: an update names exactly the first two.
const SHARE_A: PluginRow = { id: 'share-a', name: 'Share A', project: 'code-share', state: 'ready', enabled: true, hasBackend: false, localOnly: [] };
const SHARE_B: PluginRow = { ...SHARE_A, id: 'share-b', name: 'Share B' };
const ELSEWHERE: PluginRow = { ...SHARE_A, id: 'elsewhere', name: 'Elsewhere', project: 'other' };
// A running, stale backend plugin whose project has one worktree: the version select's subject.
const KA: PluginRow = { id: 'ka', name: 'KA', project: 'kaproj', state: 'ready', stale: true, enabled: true, hasBackend: true, localOnly: [] };

let rows: PluginRow[];
let library: LibraryEntry[];
let skipped: Skip[];
let projects: Project[];
let calls: Call[];
let streams: Stream[];
let helds: Held[];
const PLUGINS0 = pluginsStore.get();

/** A streamed install/update answer the test feeds; recorded in `streams` in POST order. */
function newStream(): Response {
  const s = ndjsonStream();
  streams.push(s);
  return s.response;
}

/** A JSON answer the test holds: its body arrives only on `release`. */
function heldJson(status = 200): Held {
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;
  const response = new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }), { status, headers: { 'content-type': 'application/json' } });
  const held: Held = { response, release: (json) => { if (done) return; done = true; controller.enqueue(enc.encode(JSON.stringify(json))); controller.close(); } };
  helds.push(held);
  return held;
}

/** Routes the section GETs, Archived, Code Share's install and update streams, plus a test's own routes. */
function serve(extra: Parameters<typeof mockFetch>[0] = {}) {
  streams = [];
  calls = servePlugins(() => ({ rows, library, skipped, projects }), {
    'POST /api/plugins/library/code-share/install': newStream,
    'POST /api/plugins/library/code-share/update': newStream,
    ...extra,
  });
}

async function streamAt(n: number): Promise<Stream> {
  await waitFor(() => expect(streams.length).toBeGreaterThan(n));
  return streams[n];
}
async function feed(s: Stream, text: string) {
  await act(async () => { s.push({ type: 'chunk', text }); });
}
async function finish(s: Stream, final: Final | null) {
  await act(async () => { if (final) s.push(final); s.end(); });
}
const ok = (result: Record<string, unknown>): Final => ({ type: 'result', ok: true, result });
const failed = (error: string, tail?: string): Final => ({ type: 'result', ok: false, error, ...(tail ? { tail } : {}) });

const gets = (url: '/api/plugins' | '/api/plugins/library') => calls.filter((c) => c.method === 'GET' && c.url === url).length;
const posts = (url: string) => calls.filter((c) => c.method === 'POST' && c.url === url);
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const texts = () => lines().map((l) => l.textContent);
const LIBRARY_DOWN = 'Failed to load the Plugin Library: library unavailable';
/** What a plugin's row offers, or null when it offers nothing. */
const offers = (name: string) => rowAction(name)?.textContent?.trim() ?? null;
const clickRow = (name: string) => fireEvent.click(rowAction(name)!);
const shows = (name: string) => waitFor(() => expect(queryRow(name)).not.toBeNull());
const idle = () => waitFor(() => expect(button('Rescan').disabled).toBe(false));
const label = (el: Element) => el.getAttribute('aria-label') ?? (el.textContent ?? '').trim();
/** The action buttons the details shown offer; the log viewer's own toggles are none. */
const controls = () => within(details()).queryAllByRole('button').map(label).filter((t) => t !== 'Log' && t !== 'Previous run');
const versionSelect = (name: string) => screen.queryByLabelText(`Active version of ${name}`) as HTMLSelectElement | null;
/** Every plugin control on the page that takes a click, opening each plugin in turn; one in the details as "<plugin>: <control>". */
function unlocked(): Set<string> {
  const free = (scope: Element) => Array.from(scope.querySelectorAll<HTMLElement>('button, select')).filter((el) => !el.hasAttribute('data-plugin-name') && !locked(el)).map(label);
  const page = document.querySelector('[data-plugins-page]')!;
  const out = new Set(free(page.firstElementChild!));
  for (const name of listed()) {
    for (const c of Array.from(screen.getByRole('region', { name: 'Plugins' }).querySelectorAll('ul')).flatMap(free)) out.add(c);
    for (const c of free(openPlugin(name))) if (c !== 'Log') out.add(`${name}: ${c}`);
  }
  return out;
}

beforeEach(() => {
  rows = [];
  library = [SHARE];
  skipped = [];
  projects = [];
  helds = [];
  pluginsStore.set(PLUGINS0);
  // The list and the details side by side.
  stubSectionWidth(1000);
  vi.mocked(loadCapabilities).mockReset().mockResolvedValue({ remoteSystems: false, voice: false });
  serve();
});
afterEach(async () => {
  // A red run can stop mid-action: end what it left open so the action settles before the next test.
  await act(async () => {
    for (const s of streams) { try { s.end(); } catch { /* already ended */ } }
    for (const h of helds) h.release({});
    await new Promise((r) => setTimeout(r, 0));
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const INSTALL_OK = ok({ id: 'code-share', name: 'code-share', postClone: null });
const updated = (project: string, over: Record<string, unknown> = {}): Final => ok({ id: project, name: project, project, postPull: null, restarted: null, ...over });
const FAILED_HOOK = (tail: string) => ({ ran: true, ok: false, code: 1, tail });
const PASSED_HOOK = (tail: string) => ({ ran: true, ok: true, code: 0, tail });

describe('Plugins → hook warnings', () => {
  /** Installs Code Share from its row; the server then lists it as installed. */
  async function install(postClone: unknown) {
    wrap();
    await shows('Code Share');
    clickRow('Code Share');
    const s = await streamAt(0);
    library = [INSTALLED];
    rows = [SHARE_ROW];
    await finish(s, ok({ id: 'code-share', name: 'code-share', postClone }));
    await waitFor(() => expect(offers('Code Share')).toBe('Update'));
  }
  async function update(over: Record<string, unknown>) {
    library = [INSTALLED];
    rows = [SHARE_ROW];
    wrap();
    await shows('Code Share');
    clickRow('Code Share');
    const s = await streamAt(0);
    library = [UP_TO_DATE];
    await finish(s, updated('code-share', over));
    await waitFor(() => expect(fact('Version')!.textContent).toContain('Up to date'));
  }

  // A failed post-install command does not fail the install: the plugin is installed while its details warn, error-toned, with the command output.
  it('an install whose post-install command failed still installs, and warns with the command output', async () => {
    await install(FAILED_HOOK('npm ERR! boom'));
    expect(strip()).toEqual({ text: expect.stringMatching(/Code Share.*setup failed/), tone: 'error', output: 'npm ERR! boom' });
  });

  it('an install whose post-install command ran and passed shows no warning and no command output', async () => {
    await install(PASSED_HOOK('added 12 packages'));
    expect(strip()).toEqual({ text: 'Installed Code Share', tone: 'ok', output: '' });
  });

  // A failed post-update command with no restart outcome warns about the command alone, with its output, and never claims the old version is still running.
  it('an update whose post-update command failed still updates, and warns with the command output without claiming the old version is still running', async () => {
    await update({ postPull: FAILED_HOOK('npm ERR! boom again') });
    expect(strip()).toEqual({ text: expect.stringMatching(/Code Share.*setup failed/), tone: 'error', output: 'npm ERR! boom again' });
    expect(strip().text).not.toMatch(/old version/);
  });

  it('an update whose backend restart failed still updates, and warns with the restart error', async () => {
    await update({ postPull: PASSED_HOOK('fine'), restarted: { ids: ['code-share'], ok: false, error: 'boom' } });
    expect(strip()).toEqual({ text: expect.stringMatching(/Code Share.*restarting.*boom/), tone: 'error', output: '' });
  });

  it('an update whose post-update command and restart both failed reports the command, not the restart', async () => {
    await update({ postPull: FAILED_HOOK('npm ERR! boom'), restarted: { ids: [], ok: false, error: 'restart boom' } });
    expect(strip()).toMatchObject({ text: expect.stringMatching(/Code Share.*setup failed/), output: 'npm ERR! boom' });
    expect(strip().text).not.toContain('restart boom');
  });

  // A restart the server skipped (its wire value a string) says the old version still runs, with the command output.
  it('an update whose restart was skipped after a failed post-update command says the old version still runs, with the command output', async () => {
    await update({ postPull: FAILED_HOOK('npm ERR! boom'), restarted: { skipped: 'postPull-failed' } });
    // The sentence is the contract here: it is the only text telling the user the old version is still running.
    expect(strip()).toEqual({ text: 'Updated Code Share, but its setup failed, so it is still running the old version (use Run setup again)', tone: 'error', output: 'npm ERR! boom' });
  });
});

describe('Plugins → manifest warnings', () => {
  const row = (id: string, over: Partial<PluginRow>): PluginRow => ({ ...PL, id, name: id, project: id, ...over });

  it('a plugin with warnings shows them on one line in its details, and one with none shows no such line', async () => {
    rows = [row('warned', { warnings: ['w1', 'w2'] }), row('clean', { warnings: [] })];
    wrap();
    await shows('warned');
    expect(within(openPlugin('warned')).getByText('w1; w2')).toBeTruthy();
    expect(within(openPlugin('clean')).queryByRole('status')).toBeNull();
  });
});

describe('Plugins → library', () => {
  // A field dropped from an entry that is otherwise kept is said beside the skipped drop-ins, on the same error-toned line.
  it('a Library notice shows under the list line, with the skipped drop-ins or without', async () => {
    const notices = ['/srv/lib/x.json: infoBranch "a b" is not a valid branch name'];
    serve({ 'GET /api/plugins/library': () => ({ entries: library, skipped, notices }) });
    const { unmount } = wrap();
    await waitFor(() => expect(texts()).toContain(notices[0]));
    expect(lines().find((l) => l.textContent === notices[0])!.dataset.tone).toBe('error');
    unmount();
    skipped = [{ dir: '/srv/lib', file: 'broken.json', reason: 'bad' }];
    wrap();
    await waitFor(() => expect(texts().find((t) => t!.includes('/srv/lib/broken.json (bad)'))).toContain(notices[0]));
  });

  // Each skipped drop-in is named by dir/file (telling identical basenames apart) and a skipped directory by itself, on an error-toned line.
  it('a skipped library drop-in is named by directory and file, and a skipped directory by itself', async () => {
    skipped = [
      { dir: '/a', file: 'broken.json', reason: 'unexpected token' },
      { dir: '/b', file: 'broken.json', reason: 'unexpected token' },
      { dir: '/mnt/gone', file: null, reason: 'library dir unreadable: ENOENT' },
    ];
    wrap();
    const skips = () => lines().find((l) => /^Skipped 3\b/.test(l.textContent ?? ''));
    await waitFor(() => expect(skips()).toBeTruthy());
    for (const part of ['/a/broken.json', '/b/broken.json', '/mnt/gone', 'unexpected token', 'ENOENT']) expect(skips()!.textContent).toContain(part);
    expect(skips()!.dataset.tone).toBe('error');
  });

  // While an install streams, its progress shows in the row and the details and every other plugin control is disabled; after it, the plugin is installed, the change is announced with no ids, and the guard is free.
  it('Install shows progress and locks every other plugin control, then announces the change and frees the guard', async () => {
    rows = [PL, OFF];
    library = [SHARE, OTHER];
    wrap();
    await shows('Code Share');
    const v0 = pluginsChangedSignal.version();
    clickRow('Code Share');
    const s = await streamAt(0);
    await feed(s, 'Cloning into code-share...\n');
    expect(offers('Code Share')).toBe('Installing…');
    expect(strip()).toEqual({ text: 'Installing Code Share…', tone: 'muted', output: 'Cloning into code-share...\n' });
    expect(unlocked()).toEqual(new Set());

    library = [INSTALLED, OTHER];
    rows = [PL, OFF, SHARE_ROW];
    await finish(s, INSTALL_OK);
    await waitFor(() => expect(offers('Code Share')).toBe('Update'));
    openPlugin('Code Share');
    expect(strip()).toEqual({ text: 'Installed Code Share', tone: 'ok', output: '' });
    expect(posts('/api/plugins/library/code-share/install').length).toBe(1);
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toBeUndefined();
    expect(unlocked()).toEqual(new Set([
      'Update all (1)', 'Rescan', 'Update Code Share', 'Start Pl', 'Enable Off', 'Install Other',
      'Code Share: Update', 'Code Share: Disable', 'Pl: Start', 'Pl: Disable', 'Pl: Active version of Pl', 'Pl: Auto-start Pl', 'Off: Enable', 'Other: Install',
    ]));

    clickRow('Code Share');
    const s1 = await streamAt(1);
    library = [UP_TO_DATE, OTHER];
    await finish(s1, updated('code-share'));
    await waitFor(() => expect(offers('Code Share')).toBeNull());
  });

  // A plain-JSON refusal and a streamed failure both show the server's error and output and keep the plugin installable; a retry clears them and installs.
  it("a refused or failed install shows the server's error and output and keeps the plugin installable, and a retry clears the output and installs", async () => {
    let attempt = 0;
    serve({ 'POST /api/plugins/library/code-share/install': () => (attempt++ === 0 ? { status: 409, json: { error: 'library entry busy', tail: 'lock held' } } : newStream()) });
    wrap();
    await shows('Code Share');
    clickRow('Code Share');
    await waitFor(() => expect(strip()).toEqual({ text: 'Installing Code Share failed: library entry busy', tone: 'error', output: 'lock held' }));
    expect(locked(control('Install'))).toBe(false);

    fireEvent.click(control('Install'));
    const s = await streamAt(0);
    expect(strip().output).toBe('');
    await feed(s, 'Cloning into code-share...\n');
    await finish(s, failed('clone failed', 'fatal: boom'));
    await waitFor(() => expect(strip()).toEqual({ text: 'Installing Code Share failed: clone failed', tone: 'error', output: 'fatal: boom' }));
    expect(statusText('Code Share')).toBe('not installed');
    expect(controls()).toEqual(['Install']);

    fireEvent.click(control('Install'));
    const s1 = await streamAt(1);
    library = [INSTALLED];
    rows = [SHARE_ROW];
    await finish(s1, INSTALL_OK);
    await waitFor(() => expect(strip()).toEqual({ text: 'Installed Code Share', tone: 'ok', output: '' }));
    expect(posts('/api/plugins/library/code-share/install').length).toBe(3);
  });

  it('a library plugin offers Install until installed, Update while behind its origin, and neither once up to date', async () => {
    library = [SHARE, BEHIND, CURRENT];
    rows = [BEHIND_A, { ...SHARE_ROW, id: 'current', name: 'Current', project: 'current' }];
    wrap();
    await shows('Code Share');
    openPlugin('Code Share');
    expect(controls()).toEqual(['Install']);
    openPlugin('Behind A');
    expect(controls()).toEqual(['Update', 'Disable']);
    expect(fact('Version')!.textContent).not.toContain('Up to date');
    openPlugin('Current');
    expect(controls()).toEqual(['Disable']);
    expect(fact('Version')!.textContent).toContain('Up to date');
  });

  // While an update streams its progress shows and the others lock; after it the list reloads once, the plugin reads up to date, and the change names every plugin of the updated project and no other.
  it('Update shows progress, then refreshes the list once and names every plugin of the updated project', async () => {
    rows = [SHARE_A, SHARE_B, ELSEWHERE];
    library = [INSTALLED, BEHIND];
    wrap();
    await shows('Share A');
    const g = gets('/api/plugins/library');
    clickRow('Share A');
    const s = await streamAt(0);
    await feed(s, 'Updating code-share...\n');
    expect(offers('Share A')).toBe('Updating…');
    expect(strip()).toEqual({ text: 'Updating Code Share…', tone: 'muted', output: 'Updating code-share...\n' });
    expect(unlocked()).toEqual(new Set());

    library = [UP_TO_DATE, BEHIND];
    openPlugin('Share A');
    await finish(s, updated('code-share'));
    await waitFor(() => expect(fact('Version')!.textContent).toContain('Up to date'));
    expect(offers('Share A')).toBeNull();
    expect(strip()).toEqual({ text: 'Updated Code Share', tone: 'ok', output: '' });
    expect(locked(rowAction('Behind')!)).toBe(false);
    await waitFor(() => expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'update', ids: ['share-a', 'share-b'] }));
    expect(gets('/api/plugins/library')).toBe(g + 1);
  });

  // A failed update shows the error and pull output, keeps Update offered, and neither reloads nor announces; a stream ending without a result fails the same way, with what had streamed.
  it('a failed update shows the error and pull output and keeps Update offered, reloading and announcing nothing; a stream that ends without a result fails too', async () => {
    library = [INSTALLED];
    wrap();
    await shows('Code Share');
    const v0 = pluginsChangedSignal.version();
    const g = gets('/api/plugins/library');
    clickRow('Code Share');
    const s = await streamAt(0);
    await feed(s, 'Updating code-share...\n');
    await finish(s, failed('git pull failed', 'fatal: diverged'));
    await waitFor(() => expect(strip()).toEqual({ text: 'Updating Code Share failed: git pull failed', tone: 'error', output: 'fatal: diverged' }));
    expect(locked(control('Update'))).toBe(false);
    expect(gets('/api/plugins/library')).toBe(g);
    expect(pluginsChangedSignal.version()).toBe(v0);

    fireEvent.click(control('Update'));
    const s1 = await streamAt(1);
    await feed(s1, 'x\n');
    await finish(s1, null);
    await waitFor(() => expect(strip()).toEqual({ text: expect.stringMatching(/Code Share.*stream ended unexpectedly/), tone: 'error', output: 'x\n' }));
  });

  // The version select offers main and each named worktree, reads main for a vanished worktree, posts the chosen checkout, and reports {action:'version', ids}.
  it("a version switch posts the chosen checkout, reports {action:'version', ids}, and an active worktree that no longer exists reads main", async () => {
    rows = [{ ...KA, activeVersion: { type: 'worktree', name: 'gone' } }];
    projects = [{ name: 'kaproj', worktrees: [{ worktreeName: 'wt' }, {}] }];
    serve({ 'POST /api/plugins/ka/version': () => ({ ok: true }) });
    wrap();
    await shows('KA');
    openPlugin('KA');
    const sel = versionSelect('KA')!;
    expect(Array.from(sel.options).map((o) => o.value)).toEqual(['main', 'worktree:wt']);
    expect(sel.value).toBe('main');

    rows = [{ ...KA, activeVersion: { type: 'worktree', name: 'wt' } }];
    fireEvent.change(sel, { target: { value: 'worktree:wt' } });
    await waitFor(() => expect(strip()).toMatchObject({ text: 'Now runs from worktree wt', tone: 'ok' }));
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'version', ids: ['ka'] });
    expect(versionSelect('KA')!.value).toBe('worktree:wt');
    expect(versionSelect('KA')!.title, 'the whole name, which a narrow select cuts off').toContain('worktree wt');
    await idle();

    rows = [{ ...KA, activeVersion: { type: 'main' } }];
    fireEvent.change(versionSelect('KA')!, { target: { value: 'main' } });
    await waitFor(() => expect(versionSelect('KA')!.value).toBe('main'));
    expect(posts('/api/plugins/ka/version').map((c) => c.body)).toEqual([{ type: 'worktree', name: 'wt' }, { type: 'main' }]);
  });

  it('a plugin action still runs after a single Update ends, whether the update failed or succeeded', async () => {
    library = [INSTALLED];
    serve({ 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Code Share');

    clickRow('Code Share');
    await finish(await streamAt(0), failed('git pull failed'));
    await waitFor(() => expect(strip().text).toMatch(/git pull failed/));
    fireEvent.click(button('Rescan'));
    expect(posts('/api/plugins/rescan').length).toBe(1);
    await idle();

    clickRow('Code Share');
    const s = await streamAt(1);
    library = [UP_TO_DATE];
    await finish(s, updated('code-share'));
    await waitFor(() => expect(strip().text).toBe('Updated Code Share'));
    fireEvent.click(button('Rescan'));
    expect(posts('/api/plugins/rescan').length).toBe(2);
    await idle();
  });

  it('an empty library is said on the list line, beside the plugins there are', async () => {
    rows = [PL];
    library = [];
    wrap();
    await waitFor(() => expect(line()).toMatch(/no library entries/i));
    expect(lineTone()).toBe('muted');
    expect(listed()).toEqual(['Pl']);
  });
});

describe('Plugins → state across remounts', () => {
  async function startInstall() {
    openAt('#settings/plugins');
    await shows('Code Share');
    clickRow('Code Share');
    return streamAt(0);
  }
  /** Comes back to Plugins, whose `n`th load has then been asked for, and opens Code Share. */
  async function back(go: () => Promise<void>, n: number) {
    await go();
    await waitFor(() => expect(gets('/api/plugins/library')).toBe(n));
    await shows('Code Share');
    openPlugin('Code Share');
  }
  const acrossSections = async () => { await switchTo('archived'); await switchTo('plugins'); };
  const reopened = () => leaveAndReenter('plugins');

  it.each([['a section switch', acrossSections], ['Settings being reopened', reopened]])("an install's progress and live output survive %s while it streams, and its result lands in the details shown", async (_name, go) => {
    const s = await startInstall();
    await feed(s, 'Cloning into code-share...\n');
    await back(go, 2);
    expect(locked(control('Installing…'))).toBe(true);
    expect(strip()).toEqual({ text: 'Installing Code Share…', tone: 'muted', output: 'Cloning into code-share...\n' });
    library = [INSTALLED];
    rows = [SHARE_ROW];
    await finish(s, ok({ id: 'code-share', name: 'code-share', postClone: FAILED_HOOK('npm ERR! boom') }));
    await waitFor(() => expect(strip()).toEqual({ text: expect.stringMatching(/Code Share.*setup failed/), tone: 'error', output: 'npm ERR! boom' }));
    expect(offers('Code Share')).toBe('Update');
  });

  it("a refused install's message and output survive a section switch and reopening Settings", async () => {
    const s = await startInstall();
    await feed(s, 'Cloning into code-share...\n');
    await finish(s, failed('clone failed', 'fatal: boom'));
    const refused = { text: 'Installing Code Share failed: clone failed', tone: 'error', output: 'fatal: boom' };
    await waitFor(() => expect(strip()).toEqual(refused));
    await back(acrossSections, 2);
    expect(locked(control('Install'))).toBe(false);
    expect(strip()).toEqual(refused);
    await back(reopened, 3);
    expect(strip()).toEqual(refused);
  });

  it("a refused plugin action's message survives a section switch, and reopening Settings drops it", async () => {
    rows = [OFF];
    serve({ 'POST /api/plugins/off/enable': () => ({ status: 500, json: { error: 'enable boom' } }) });
    openAt('#settings/plugins');
    await shows('Off');
    clickRow('Off');
    await waitFor(() => expect(strip()).toMatchObject({ text: 'Enabling Off failed: enable boom', tone: 'error' }));

    rows = [OFF, PL];
    await acrossSections();
    await shows('Pl');
    openPlugin('Off');
    expect(strip()).toMatchObject({ text: 'Enabling Off failed: enable boom', tone: 'error' });

    await reopened();
    await shows('Off');
    openPlugin('Off');
    expect(strip().text).toBe('');
  });

  // A plugin action still in flight after a section switch keeps the one-action guard: a second action starts nothing until the first ends.
  it('a plugin action still in flight after a section switch blocks a second one until it ends', async () => {
    rows = [PL];
    const h = heldJson();
    serve({ 'POST /api/plugins/rescan': () => h.response, 'POST /api/plugins/pl/start': () => ({ ok: true }) });
    openAt('#settings/plugins');
    await shows('Pl');
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(line()).toMatch(/^Rescanning/));
    await acrossSections();
    await waitFor(() => expect(gets('/api/plugins')).toBe(2));
    expect(button('Rescanning…').disabled).toBe(true);
    expect(rowAction('Pl')!.disabled).toBe(true);
    clickRow('Pl');
    expect(posts('/api/plugins/pl/start').length).toBe(0);
    expect(line()).toMatch(/^Rescanning/);

    await act(async () => h.release({ ok: true }));
    await idle();
    expect(line()).toMatch(/^1 installed/);
    clickRow('Pl');
    expect(posts('/api/plugins/pl/start').length).toBe(1);
    await idle();
  });
});

describe('Plugins → reloads', () => {
  const libraryRoutes = () => {
    const state = { down: false };
    return [state, { 'GET /api/plugins/library': () => (state.down ? { status: 500, json: { error: 'library unavailable' } } : { entries: library, skipped }) }] as const;
  };

  it("a rescan leaves a plugin's failure in place; the plugin's own next action replaces it", async () => {
    library = [INSTALLED];
    serve({ 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Code Share');
    clickRow('Code Share');
    await finish(await streamAt(0), failed('git pull failed', 'fatal: diverged'));
    await waitFor(() => expect(strip().output).toBe('fatal: diverged'));

    const g = gets('/api/plugins/library');
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(gets('/api/plugins/library')).toBe(g + 1));
    await idle();
    expect(strip()).toEqual({ text: 'Updating Code Share failed: git pull failed', tone: 'error', output: 'fatal: diverged' });

    clickRow('Code Share');
    await streamAt(1);
    expect(strip()).toEqual({ text: 'Updating Code Share…', tone: 'muted', output: '' });
  });

  it('a reload that fails after an action says so under the list line and leaves no progress behind', async () => {
    rows = [PL];
    const [lib, routes] = libraryRoutes();
    serve({ ...routes, 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Code Share');
    const g = gets('/api/plugins/library');

    lib.down = true;
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(texts()).toEqual([expect.stringMatching(/^1 installed/), LIBRARY_DOWN]));
    expect(lines()[1].dataset.tone).toBe('error');

    await idle();
    clickRow('Code Share');
    await finish(await streamAt(0), INSTALL_OK);
    await waitFor(() => expect(strip()).toEqual({ text: 'Installed Code Share', tone: 'ok', output: '' }));
    expect(gets('/api/plugins/library')).toBe(g + 2);
    expect(offers('Code Share')).toBe('Install');
    expect(texts()).toEqual([expect.stringMatching(/^1 installed/), LIBRARY_DOWN]);
  });

  it("a library reload that fails keeps the last library and shows beside an action's result; the next load clears the error alone", async () => {
    rows = [BEHIND_A];
    library = [BEHIND];
    const [lib, routes] = libraryRoutes();
    serve({ ...routes, 'POST /api/plugins/library/behind/update': newStream });
    const view = wrap();
    await shows('Behind A');
    clickRow('Behind A');
    lib.down = true;
    await finish(await streamAt(0), updated('behind', { restarted: { ok: false, error: 'port taken' } }));
    const result = { text: 'Updated Behind, but restarting it failed: port taken', tone: 'error', output: '' };
    await waitFor(() => expect(texts()).toContain(LIBRARY_DOWN));
    expect(strip()).toEqual(result);
    expect(offers('Behind A')).toBe('Update');

    // A remount's load keeps action notes.
    lib.down = false;
    view.unmount();
    wrap();
    await waitFor(() => expect(texts()).toEqual([expect.stringMatching(/^1 installed/)]));
    openPlugin('Behind A');
    expect(strip()).toEqual(result);
  });

  it.each([
    ['the library alone', false, [LIBRARY_DOWN]],
    ['the plugin list too', true, ['Failed to load plugins: plugins unavailable', LIBRARY_DOWN]],
  ])('a first load that fails for %s ends Loading… with the error', async (_name, rowsDown, shown) => {
    const down = (error: string) => ({ status: 500, json: { error } });
    serve({
      'GET /api/plugins/library': () => down('library unavailable'),
      ...(rowsDown ? { 'GET /api/plugins': () => down('plugins unavailable') } : {}),
    });
    wrap();
    await waitFor(() => expect(texts()).toEqual(shown));
    expect(lines().map((l) => l.dataset.tone)).toEqual(shown.map(() => 'error'));
  });
});

// Behind after its update: Behind's server state once an update landed.
const CAUGHT_UP: LibraryEntry = { ...BEHIND, updateAvailable: false };
// Flagged behind but not installed: it shows Install, so Update all neither counts nor updates it.
const STRAY: LibraryEntry = { id: 'stray', name: 'Stray', repo: 'https://example.test/stray', installed: false, installedAs: null, updateAvailable: true };
// The plugin of Behind's project: an update of Behind names it.
const BEHIND_A: PluginRow = { ...SHARE_A, id: 'behind-a', name: 'Behind A', project: 'behind' };
// The local-only note's subjects: a plugin here, one on a system declaring both capabilities,
// a conventions-only one on a system, and a disabled one on a system that still carries a code.
const HERE: PluginRow = { ...PL, id: 'here', name: 'Here', project: 'here', system: 'local' };
const BOTH: PluginRow = { ...PL, id: 'both', name: 'Both', project: 'both', system: 'prod-box', localOnly: ['PLUGIN_BACKEND_LOCAL_ONLY', 'PLUGIN_DIR_LOCAL_ONLY'] };
const CONV: PluginRow = { id: 'conv', name: 'Conv', project: 'conv', state: 'stopped', enabled: true, hasBackend: false, system: 'prod-box', localOnly: [] };
const OFF_THERE: PluginRow = { ...OFF, id: 'off-there', name: 'Off There', project: 'off-there', system: 'prod-box', localOnly: ['PLUGIN_BACKEND_LOCAL_ONLY'] };

/** Update all, whatever its label: `Update all (N)` or `Updating i/n…`; null when it is not offered. */
const queryUpdateAll = () => screen.queryByTitle('Update every installed plugin that has a newer version, one at a time') as HTMLButtonElement | null;
const updateAllButton = () => { const b = queryUpdateAll(); expect(b, 'Update all').not.toBeNull(); return b!; };
/** The index of the first recorded POST to `url`; -1 if none. */
const postIndex = (url: string) => calls.findIndex((c) => c.method === 'POST' && c.url === url);
/** The indexes of the library GETs recorded after call `from`. */
const libraryGetsAfter = (from: number) => calls.flatMap((c, i) => (i > from && c.method === 'GET' && c.url === '/api/plugins/library' ? [i] : []));

describe('Plugins → overlapping loads', () => {
  const OLD: PluginRow = { ...PL, name: 'Old answer' };
  const NEW: PluginRow = { ...PL, name: 'New answer' };
  const shownRow = () => pluginsStore.get().rows?.map((r) => r.name) ?? null;

  /** Two overlapping loads; each holds its rows answer until the test releases it. */
  function startTwo(laterStatus = 200) {
    const answers: Held[] = [];
    serve({ 'GET /api/plugins': () => { const h = heldJson(answers.length ? laterStatus : 200); answers.push(h); return h.response; } });
    const first = loadPlugins();
    const second = loadPlugins();
    return { first, second, answers };
  }

  it('the load started last decides, whichever answer lands first', async () => {
    const late = startTwo();
    await act(async () => { late.answers[1].release({ rows: [NEW], notices: [] }); await late.second; });
    expect(shownRow(), 'fixture check: the later load is applied').toEqual(['New answer']);
    let returned: PluginRow[] | null = null;
    await act(async () => { late.answers[0].release({ rows: [OLD], notices: [] }); returned = await late.first; });
    expect(shownRow()).toEqual(['New answer']);
    // Invariant: a dropped load answers what the store holds, which is what its caller acts on.
    expect(returned!.map((r) => r.name)).toEqual(['New answer']);

    pluginsStore.set(PLUGINS0);
    const inOrder = startTwo();
    await act(async () => { inOrder.answers[0].release({ rows: [OLD], notices: [] }); await inOrder.first; });
    await act(async () => { inOrder.answers[1].release({ rows: [NEW], notices: [] }); await inOrder.second; });
    expect(shownRow()).toEqual(['New answer']);
  });

  it('a later load that failed still decides: the older answer changes neither the rows nor the error', async () => {
    pluginsStore.set({ rows: [PL] });
    const { first, second, answers } = startTwo(500);
    await act(async () => { answers[1].release({ error: 'store unreadable' }); await second; });
    expect(pluginsStore.get().loadError.rows, 'fixture check: the later load failed').toContain('store unreadable');
    await act(async () => { answers[0].release({ rows: [OLD], notices: [] }); await first; });
    expect(shownRow()).toEqual(['Pl']);
    expect(pluginsStore.get().loadError.rows).toContain('store unreadable');
  });
});

describe('Plugins → Update all', () => {
  const BEHIND_UPDATE = { 'POST /api/plugins/library/behind/update': newStream };

  // Update all counts exactly the plugins that offer their own Update: an up-to-date one and an uninstalled one flagged behind leave nothing to offer.
  it('Update all is hidden when no installed library plugin is behind its origin', async () => {
    library = [CURRENT, OTHER, STRAY];
    wrap();
    await shows('Stray');
    expect(offers('Stray')).toBe('Install');
    expect(offers('Current')).toBeNull();
    expect(queryUpdateAll()).toBeNull();
  });

  // One at a time in list order, with its progress in the header and on the list line; then it reloads the list exactly once, summarises muted and announces one change naming every plugin of the updated projects.
  it('Update all updates each plugin behind its origin one at a time, then reloads the list once and announces one change', async () => {
    rows = [SHARE_A, BEHIND_A, ELSEWHERE];
    library = [INSTALLED, CURRENT, STRAY, BEHIND];
    serve(BEHIND_UPDATE);
    wrap();
    await shows('Share A');
    expect(updateAllButton().textContent).toMatch(/\(2\)/);
    expect(updateAllButton().disabled).toBe(false);
    const v0 = pluginsChangedSignal.version();
    const g = gets('/api/plugins/library');

    fireEvent.click(updateAllButton());
    const s0 = await streamAt(0);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/1\/2/));
    expect(updateAllButton().disabled).toBe(true);
    expect(line()).toMatch(/Updating Code Share.*1\/2/);
    expect(lineTone()).toBe('muted');
    expect(offers('Share A')).toBe('Updating…');
    expect(offers('Behind A')).toBe('Update');
    expect(posts('/api/plugins/library/behind/update').length).toBe(0);
    await feed(s0, 'Updating code-share...\n');
    openPlugin('Share A');
    expect(strip()).toEqual({ text: 'Updating Code Share…', tone: 'muted', output: 'Updating code-share...\n' });

    await finish(s0, updated('code-share'));
    const s1 = await streamAt(1);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/2\/2/));
    expect(line()).toMatch(/Updating Behind.*2\/2/);
    expect(offers('Behind A')).toBe('Updating…');
    expect(offers('Share A')).toBe('Update');
    expect(gets('/api/plugins/library')).toBe(g);

    library = [UP_TO_DATE, CURRENT, STRAY, CAUGHT_UP];
    await finish(s1, updated('behind'));
    await waitFor(() => expect(line()).toMatch(/Updated 2 of 2/));
    expect(lineTone()).toBe('muted');
    for (const name of ['Share A', 'Behind A']) {
      openPlugin(name);
      expect(fact('Version')!.textContent).toContain('Up to date');
      expect(strip().output).toBe('');
    }
    expect(queryUpdateAll()).toBeNull();
    const reloads = libraryGetsAfter(postIndex('/api/plugins/library/code-share/update'));
    expect(reloads.length).toBe(1);
    expect(reloads[0]).toBeGreaterThan(postIndex('/api/plugins/library/behind/update'));
    expect(posts('/api/plugins/library/stray/update').length).toBe(0);
    expect(posts('/api/plugins/library/current/update').length).toBe(0);
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'update', ids: ['share-a', 'behind-a'] });
  });

  // A failed update does not stop the run: the summary counts only the updates that landed and names the failure beside the other plugin's warning; each output is at its own plugin; the failed one stays offered; only the updated project's plugins are announced. A run with nothing landing announces nothing, says "plugin" for one, and clears the previous output at its start.
  it('Update all continues past a failed update and names it in the summary beside a warning, with each output at its plugin', async () => {
    rows = [SHARE_A, BEHIND_A, ELSEWHERE];
    library = [INSTALLED, BEHIND];
    serve(BEHIND_UPDATE);
    wrap();
    await shows('Share A');
    const v0 = pluginsChangedSignal.version();

    fireEvent.click(updateAllButton());
    await finish(await streamAt(0), failed('git pull failed', 'fatal: diverged'));
    const s1 = await streamAt(1);
    library = [INSTALLED, CAUGHT_UP];
    await finish(s1, updated('behind', { postPull: FAILED_HOOK('npm ERR! behind') }));
    await waitFor(() => expect(line()).toMatch(/Updated 1 of 2/));
    for (const part of ['Code Share', 'git pull failed', 'Behind', 'setup failed']) expect(line()).toContain(part);
    expect(lineTone()).toBe('error');
    openPlugin('Share A');
    expect(strip().output).toBe('fatal: diverged');
    openPlugin('Behind A');
    expect(strip().output).toBe('npm ERR! behind');
    expect(updateAllButton().textContent).toMatch(/\(1\)/);
    expect(updateAllButton().disabled).toBe(false);
    expect(offers('Share A')).toBe('Update');
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'update', ids: ['behind-a'] });

    openPlugin('Share A');
    fireEvent.click(updateAllButton());
    const s2 = await streamAt(2);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/1\/1/));
    expect(strip().output).toBe('');
    await finish(s2, failed('git pull failed'));
    await waitFor(() => expect(line()).toMatch(/Updated 0 of 1 plugin .*Code Share.*git pull failed/));
    expect(lineTone()).toBe('error');
    expect(strip().output).toBe('');
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(updateAllButton().textContent).toMatch(/\(1\)/);
  });

  // A soft warning is not a failure: both updates count, the summary lists each warning in the single-update wording, only a warning with output shows output, and every updated plugin is announced.
  it('Update all reports a post-update warning per plugin without counting it as a failure', async () => {
    rows = [SHARE_A, BEHIND_A, ELSEWHERE];
    library = [INSTALLED, BEHIND];
    serve(BEHIND_UPDATE);
    wrap();
    await shows('Share A');
    const v0 = pluginsChangedSignal.version();

    fireEvent.click(updateAllButton());
    await finish(await streamAt(0), updated('code-share', { postPull: FAILED_HOOK('npm ERR! share') }));
    const s1 = await streamAt(1);
    library = [UP_TO_DATE, CAUGHT_UP];
    await finish(s1, updated('behind', { postPull: PASSED_HOOK('added 3 packages'), restarted: { ids: ['behind-a'], ok: false, error: 'boom' } }));
    await waitFor(() => expect(line()).toMatch(/Updated 2 of 2/));
    expect(line()).toMatch(/Code Share.*setup failed/);
    expect(line()).toMatch(/Behind.*restarting.*boom/);
    expect(lineTone()).toBe('error');
    openPlugin('Share A');
    expect(strip()).toMatchObject({ tone: 'error', output: 'npm ERR! share' });
    openPlugin('Behind A');
    expect(strip()).toMatchObject({ tone: 'error', output: '' });
    expect(queryUpdateAll()).toBeNull();
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'update', ids: ['share-a', 'behind-a'] });
  });

  it('other plugin actions are locked while Update all runs, and free once it ends', async () => {
    rows = [PL, OFF];
    library = [INSTALLED, BEHIND, OTHER];
    serve(BEHIND_UPDATE);
    wrap();
    await shows('Pl');
    fireEvent.click(updateAllButton());
    const s0 = await streamAt(0);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/1\/2/));
    expect(unlocked()).toEqual(new Set());

    await finish(s0, updated('code-share'));
    const s1 = await streamAt(1);
    library = [UP_TO_DATE, CAUGHT_UP, OTHER];
    await finish(s1, updated('behind'));
    await waitFor(() => expect(line()).toMatch(/Updated 2 of 2/));
    expect(unlocked()).toEqual(new Set([
      'Rescan', 'Start Pl', 'Enable Off', 'Install Other', 'Pl: Start', 'Pl: Disable', 'Pl: Active version of Pl', 'Pl: Auto-start Pl', 'Off: Enable', 'Other: Install',
    ]));
  });

  // A section switch or a reopened Settings mid-run reloads the lists but re-arms neither Update all nor any plugin; the progress line and the live output stay, and the run lands in the section shown.
  it('a reload during Update all keeps it and every plugin locked, with its progress line and live output', async () => {
    library = [INSTALLED, BEHIND];
    serve(BEHIND_UPDATE);
    openAt('#settings/plugins');
    await shows('Code Share');
    fireEvent.click(updateAllButton());
    const s0 = await streamAt(0);
    await feed(s0, 'Updating code-share...\n');

    const expectRunning = async (loads: number) => {
      await waitFor(() => expect(gets('/api/plugins/library')).toBe(loads));
      await shows('Code Share');
      expect(updateAllButton().textContent).toMatch(/1\/2/);
      expect(unlocked()).toEqual(new Set());
      expect(line()).toMatch(/Updating Code Share.*1\/2/);
      openPlugin('Code Share');
      expect(strip().output).toContain('Updating code-share...');
    };
    await switchTo('archived');
    await switchTo('plugins');
    await expectRunning(2);
    await leaveAndReenter('plugins');
    await expectRunning(3);

    await finish(s0, updated('code-share'));
    const s1 = await streamAt(1);
    library = [UP_TO_DATE, CAUGHT_UP];
    await finish(s1, updated('behind'));
    await waitFor(() => expect(line()).toMatch(/Updated 2 of 2/));
    expect(queryUpdateAll()).toBeNull();
  });

  // Update all starts nothing while another action holds the guard, a single Update's or Rescan's; once the action ends it runs.
  it('Update all starts no update while another plugin action is in flight', async () => {
    rows = [PL];
    library = [INSTALLED, BEHIND];
    const h = heldJson();
    serve({ ...BEHIND_UPDATE, 'POST /api/plugins/rescan': () => h.response });
    wrap();
    await shows('Code Share');

    clickRow('Code Share');
    const s0 = await streamAt(0);
    await waitFor(() => expect(offers('Code Share')).toBe('Updating…'));
    expect(updateAllButton().textContent).toMatch(/\(2\)/);
    expect(updateAllButton().disabled).toBe(true);
    library = [UP_TO_DATE, BEHIND];
    await finish(s0, updated('code-share'));
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/\(1\)/));
    await idle();
    expect(posts('/api/plugins/library/behind/update').length).toBe(0);

    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(line()).toMatch(/^Rescanning/));
    expect(updateAllButton().disabled).toBe(true);
    fireEvent.click(updateAllButton());
    await act(async () => {});
    expect(posts('/api/plugins/library/behind/update').length).toBe(0);
    expect(updateAllButton().textContent).toMatch(/\(1\)/);

    await act(async () => h.release({ ok: true }));
    await idle();
    fireEvent.click(updateAllButton());
    const s1 = await streamAt(1);
    library = [UP_TO_DATE, CAUGHT_UP];
    await finish(s1, updated('behind'));
    await waitFor(() => expect(line()).toMatch(/Updated 1 of 1/));
  });

  // A closing reload that fails leaves the pre-run list: Update all re-arms for both, the load's error shows under the summary, and the change still names the updated projects' plugins from the rows already loaded.
  it('Update all re-arms its button when the reload after the run fails', async () => {
    rows = [SHARE_A, BEHIND_A, ELSEWHERE];
    library = [INSTALLED, BEHIND];
    let libraryDown = false;
    serve({ ...BEHIND_UPDATE, 'GET /api/plugins/library': () => (libraryDown ? { status: 500, json: { error: 'library unavailable' } } : { entries: library, skipped }) });
    wrap();
    await shows('Share A');
    libraryDown = true;
    fireEvent.click(updateAllButton());
    await finish(await streamAt(0), updated('code-share'));
    await finish(await streamAt(1), updated('behind'));
    await waitFor(() => expect(texts()).toEqual([expect.stringMatching(/^Updated 2 of 2/), LIBRARY_DOWN]));
    expect(updateAllButton().textContent).toMatch(/\(2\)/);
    expect(updateAllButton().disabled).toBe(false);
    expect(offers('Share A')).toBe('Update');
    expect(offers('Behind A')).toBe('Update');
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'update', ids: ['share-a', 'behind-a'] });
  });

  it('Update all goes when a reload finds the library empty', async () => {
    rows = [PL];
    library = [INSTALLED, BEHIND];
    serve({ 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Code Share');
    expect(updateAllButton().textContent).toMatch(/\(2\)/);
    library = [];
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(line()).toMatch(/no library entries/i));
    expect(queryUpdateAll()).toBeNull();
  });

  // Update all holds the guard across its closing reload: with no plugin's update running any more, every control stays locked until that reload lands.
  it('Update all keeps every plugin control locked through its closing reload', async () => {
    rows = [PL];
    library = [INSTALLED, BEHIND, OTHER];
    const h = heldJson();
    let holdNext = false;
    serve({
      ...BEHIND_UPDATE,
      'GET /api/plugins/library': () => {
        if (!holdNext) return { entries: library, skipped };
        holdNext = false;
        return h.response;
      },
    });
    wrap();
    await shows('Code Share');
    const g = gets('/api/plugins/library');
    fireEvent.click(updateAllButton());
    await finish(await streamAt(0), updated('code-share'));
    const s1 = await streamAt(1);
    holdNext = true;
    library = [UP_TO_DATE, CAUGHT_UP, OTHER];
    await finish(s1, updated('behind'));
    await waitFor(() => expect(gets('/api/plugins/library')).toBe(g + 1));
    // Positive control: no plugin's own update runs any more, so only Update all's own hold can lock anything now.
    await waitFor(() => expect(offers('Behind')).toBe('Update'));
    expect(updateAllButton().textContent).toMatch(/2\/2/);
    expect(unlocked()).toEqual(new Set());

    await act(async () => h.release({ entries: library, skipped: [] }));
    await waitFor(() => expect(line()).toMatch(/Updated 2 of 2/));
    expect(unlocked()).toEqual(new Set(['Rescan', 'Start Pl', 'Install Other', 'Pl: Start', 'Pl: Disable', 'Pl: Active version of Pl', 'Pl: Auto-start Pl', 'Other: Install']));
  });

  // Update all updates what is behind when clicked, not what was last painted: a plugin that caught up since is skipped, and with none left the click starts nothing, reloads nothing and leaves the guard free.
  it('Update all reads its targets when clicked: a caught-up plugin is skipped, and with none left it starts nothing and takes no guard', async () => {
    rows = [PL];
    library = [INSTALLED, BEHIND];
    serve({ ...BEHIND_UPDATE, 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Code Share');
    /** Clicks the paint that still offers both, after a reload landed behind it: React re-renders only when this act ends. */
    const clickStale = (now: LibraryEntry[]) => {
      const btn = updateAllButton();
      act(() => {
        pluginsStore.set({ library: now });
        expect(btn.textContent).toMatch(/\(2\)/);
        expect(btn.disabled).toBe(false);
        fireEvent.click(btn);
      });
    };
    clickStale([INSTALLED, CAUGHT_UP]);
    const s0 = await streamAt(0);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/1\/1/));
    library = [UP_TO_DATE, CAUGHT_UP];
    await finish(s0, updated('code-share'));
    await waitFor(() => expect(line()).toMatch(/Updated 1 of 1/));
    expect(posts('/api/plugins/library/behind/update').length).toBe(0);

    library = [INSTALLED, BEHIND];
    await idle();
    fireEvent.click(button('Rescan'));
    await idle();
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/\(2\)/));
    const g = gets('/api/plugins/library');
    clickStale([UP_TO_DATE, CAUGHT_UP]);
    await act(async () => {});
    expect(gets('/api/plugins/library')).toBe(g);
    expect(line()).toMatch(/^3 installed/);
    expect(queryUpdateAll()).toBeNull();
    fireEvent.click(button('Rescan'));
    expect(posts('/api/plugins/rescan').length).toBe(2);
    await idle();
  });
});

describe('Plugins → action in flight', () => {
  // The clicked control alone is relabelled; every plugin control is locked until the request and the reload after it land.
  it('an action shows its pending label on its own button only, locks every plugin control, and clears once the action and its reload land', async () => {
    rows = [KA, PL, OFF];
    library = [INSTALLED, OTHER];
    projects = [{ name: 'kaproj', worktrees: [{ worktreeName: 'wt' }] }];
    const h = heldJson();
    const reload = heldJson();
    let pluginGets = 0;
    serve({
      'POST /api/plugins/ka/restart': () => h.response,
      'GET /api/plugins': () => (++pluginGets === 2 ? reload.response : { rows, notices: [] }),
      'POST /api/plugins/pl/start': () => ({ ok: true }),
    });
    wrap();
    await shows('KA');
    openPlugin('KA');
    fireEvent.click(control('Restart'));
    await waitFor(() => expect(locked(control('Restarting…'))).toBe(true));
    expect(strip()).toMatchObject({ text: 'Restarting KA…', tone: 'muted' });
    expect(offers('KA')).toBe('Restarting…');
    expect(offers('Pl')).toBe('Start');
    fireEvent.click(control('Restarting…'));
    clickRow('KA');
    clickRow('Pl');
    expect(posts('/api/plugins/ka/restart').length).toBe(1);
    expect(posts('/api/plugins/pl/start').length).toBe(0);
    expect(unlocked()).toEqual(new Set());

    await act(async () => h.release({}));
    await waitFor(() => expect(gets('/api/plugins')).toBe(2));
    openPlugin('KA');
    expect(control('Restarting…')).toBeTruthy();
    expect(unlocked()).toEqual(new Set());

    openPlugin('KA');
    await act(async () => reload.release({ rows, notices: [] }));
    await waitFor(() => expect(strip()).toMatchObject({ text: 'Restarted', tone: 'ok' }));
    expect(unlocked()).toEqual(new Set([
      'Restart all (1)', 'Update all (1)', 'Rescan', 'Restart KA', 'Update Code Share', 'Start Pl', 'Enable Off', 'Install Other',
      'KA: Restart', 'KA: Stop', 'KA: Disable', 'KA: Active version of KA', 'KA: Auto-start KA', 'Code Share: Update',
      'Pl: Start', 'Pl: Disable', 'Pl: Active version of Pl', 'Pl: Auto-start Pl', 'Off: Enable', 'Other: Install',
    ]));
  });

  // One subtest per control, so none can hide behind another.
  it.each([
    { row: OFF, click: 'Enable', pending: 'Enabling…', url: '/api/plugins/off/enable' },
    { row: PL, click: 'Start', pending: 'Starting…', url: '/api/plugins/pl/start' },
    { row: KA, click: 'Stop', pending: 'Stopping…', url: '/api/plugins/ka/stop' },
    { row: KA, click: 'Restart', pending: 'Restarting…', url: '/api/plugins/ka/restart' },
    { row: PL, click: 'Disable', pending: 'Disabling…', url: '/api/plugins/pl/disable' },
  ])('$click shows $pending on itself while its request is held', async ({ row, click, pending, url }) => {
    rows = [row];
    const h = heldJson();
    serve({ [`POST ${url}`]: () => h.response });
    wrap();
    await shows(row.name);
    openPlugin(row.name);
    fireEvent.click(control(click));
    await waitFor(() => expect(locked(control(pending))).toBe(true));
    expect(queryControl(click)).toBeNull();

    await act(async () => h.release({}));
    await waitFor(() => expect(locked(control(click))).toBe(false));
    expect(posts(url).length).toBe(1);
  });

  // The pending label follows the plugin, not the action: another plugin offering the same action keeps its idle name.
  it('an action held on one plugin leaves another offering the same action disabled but not relabelled', async () => {
    const PL2: PluginRow = { ...PL, id: 'pl2', name: 'Pl2', project: 'pl2' };
    rows = [PL, PL2];
    projects = [{ name: 'pl', worktrees: [{ worktreeName: 'wt' }] }, { name: 'pl2', worktrees: [{ worktreeName: 'wt' }] }];
    const h = heldJson();
    const v = heldJson();
    serve({ 'POST /api/plugins/pl/start': () => h.response, 'POST /api/plugins/pl2/version': () => v.response });
    wrap();
    await shows('Pl2');
    clickRow('Pl');
    await waitFor(() => expect(offers('Pl')).toBe('Starting…'));
    openPlugin('Pl2');
    expect(controls()).toEqual(['Start', 'Disable']);
    expect(locked(control('Start'))).toBe(true);
    await act(async () => h.release({ ok: true }));
    await idle();

    fireEvent.change(versionSelect('Pl2')!, { target: { value: 'worktree:wt' } });
    await waitFor(() => expect(details('Pl2').textContent).toContain('Switching…'));
    expect(openPlugin('Pl').textContent).not.toContain('Switching…');
    await act(async () => v.release({ ok: true }));
    await idle();
    expect(openPlugin('Pl2').textContent).not.toContain('Switching…');
  });

  it("Rescan shows Rescanning… on itself and locks every plugin's controls until it settles", async () => {
    rows = [PL];
    const h = heldJson();
    serve({ 'POST /api/plugins/rescan': () => h.response });
    wrap();
    await shows('Pl');
    openPlugin('Pl');
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(button('Rescanning…').disabled).toBe(true));
    openPlugin('Pl');
    expect(controls()).toEqual(['Start', 'Disable']);
    expect(unlocked()).toEqual(new Set());

    await act(async () => h.release({ ok: true }));
    await idle();
    expect(rowAction('Pl')!.disabled).toBe(false);
  });

  it('a version switch shows Switching… beside the select and disables it until it settles', async () => {
    rows = [{ ...KA, activeVersion: { type: 'main' } }];
    projects = [{ name: 'kaproj', worktrees: [{ worktreeName: 'wt' }] }];
    const h = heldJson();
    serve({ 'POST /api/plugins/ka/version': () => h.response });
    wrap();
    await shows('KA');
    openPlugin('KA');
    expect(fact('Runs from')!.textContent).not.toContain('Switching…');

    fireEvent.change(versionSelect('KA')!, { target: { value: 'worktree:wt' } });
    await waitFor(() => expect(fact('Runs from')!.textContent).toContain('Switching…'));
    expect(versionSelect('KA')!.disabled).toBe(true);
    expect(locked(control('Stop'))).toBe(true);

    rows = [{ ...KA, activeVersion: { type: 'worktree', name: 'wt' } }];
    await act(async () => h.release({ ok: true }));
    await waitFor(() => expect(fact('Runs from')!.textContent).not.toContain('Switching…'));
    expect(versionSelect('KA')!.disabled).toBe(false);
  });

  it("a failed action shows the server's error in the plugin's details and frees every control", async () => {
    rows = [KA, PL];
    const h = heldJson(502);
    serve({ 'POST /api/plugins/ka/restart': () => h.response, 'POST /api/plugins/pl/start': () => ({ ok: true }) });
    wrap();
    await shows('KA');
    clickRow('KA');
    await waitFor(() => expect(locked(control('Restarting…'))).toBe(true));

    await act(async () => h.release({ error: "plugin 'ka' failed to start", tail: 'boom' }));
    await waitFor(() => expect(strip()).toEqual({ text: "Restarting KA failed: plugin 'ka' failed to start", tone: 'error', output: 'boom' }));
    expect(locked(control('Restart'))).toBe(false);
    expect(locked(control('Stop'))).toBe(false);
    clickRow('Pl');
    expect(posts('/api/plugins/pl/start').length).toBe(1);
    await idle();
  });
});

describe('Plugins → local-only', () => {
  const localOnlyNote = () => details().querySelector('[data-local-only]') as HTMLElement | null;
  const expectLocal = () => {
    openPlugin('Here');
    expect(controls()).toEqual(['Start', 'Disable']);
    expect(versionSelect('Here')).not.toBeNull();
    expect(localOnlyNote()).toBeNull();
  };

  // A plugin on a system declaring both local-only capabilities names the system and both parts on one note, and offers neither Start nor a version; a local sibling keeps both and has no note.
  it('a plugin on a system that declares both local-only capabilities names both parts on its note and hides Start; one on this machine keeps it', async () => {
    rows = [HERE, BOTH];
    wrap();
    await shows('Both');
    openPlugin('Both');
    for (const part of ['prod-box', 'its app and tools', 'its skills']) expect(localOnlyNote()!.textContent).toContain(part);
    expect(localOnlyNote()!.getAttribute('title')).toBeTruthy();
    expect(controls()).toEqual(['Disable']);
    expect(versionSelect('Both')).toBeNull();
    expectLocal();
  });

  it('a conventions-only plugin on a system is not marked local-only and keeps Disable, and a disabled plugin there carries no note', async () => {
    rows = [CONV, OFF_THERE];
    wrap();
    await shows('Conv');
    openPlugin('Conv');
    expect(controls()).toEqual(['Disable']);
    expect(localOnlyNote()).toBeNull();
    openPlugin('Off There');
    expect(controls()).toEqual(['Enable']);
    expect(localOnlyNote()).toBeNull();
  });
});

describe('Plugins → auto-start', () => {
  const autoStartSwitch = () => within(details()).queryByRole('switch') as HTMLButtonElement | null;
  /** Answers an auto-start save the way the server does: the flag lands on the row the reload reads. */
  const saveAutoStart = (id: string) => (call: Call) => {
    rows = rows.map((r) => (r.id === id ? { ...r, autoStart: call.body.autoStart } : r));
    return rows.find((r) => r.id === id);
  };

  // The switch posts the toggled value and then shows the server's value, not its own.
  it('the switch posts {autoStart} for its plugin, shows Saving… while held, and reads the reloaded row', async () => {
    rows = [{ ...PL, autoStart: false }];
    const h = heldJson();
    const save = saveAutoStart('pl');
    serve({ 'POST /api/plugins/pl/autostart': (call) => { save(call); return h.response; } });
    wrap();
    await shows('Pl');
    openPlugin('Pl');
    const sw = () => screen.getByRole('switch', { name: 'Auto-start Pl' });
    expect(sw().getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sw());
    await waitFor(() => expect(details().textContent).toContain('Saving…'));
    expect(posts('/api/plugins/pl/autostart').map((c) => c.body)).toEqual([{ autoStart: true }]);
    await act(async () => h.release(rows[0]));
    await waitFor(() => expect(sw().getAttribute('aria-checked')).toBe('true'));
    await idle();
    expect(details().textContent).not.toContain('Saving…');

    serve({ 'POST /api/plugins/pl/autostart': saveAutoStart('pl') });
    fireEvent.click(sw());
    await waitFor(() => expect(sw().getAttribute('aria-checked')).toBe('false'));
    expect(posts('/api/plugins/pl/autostart').map((c) => c.body)).toEqual([{ autoStart: false }]);
  });

  // Auto-start applies only to a plugin cc could start: enabled, with a backend, on this machine.
  it('only an enabled local plugin with a backend offers the switch', async () => {
    const NO_BACKEND: PluginRow = { ...PL, id: 'nb', name: 'Nb', project: 'nb', hasBackend: false };
    rows = [PL, OFF, NO_BACKEND, BOTH];
    wrap();
    await shows('Pl');
    const offered = ['Pl', 'Off', 'Nb', 'Both'].filter((name) => { openPlugin(name); return autoStartSwitch() !== null; });
    expect(offered).toEqual(['Pl']);
  });

  it("a refused save shows the server's error in the details and the switch stays off", async () => {
    rows = [{ ...PL, autoStart: false }];
    serve({ 'POST /api/plugins/pl/autostart': () => ({ status: 409, json: { error: "plugin 'pl' is not enabled" } }) });
    wrap();
    await shows('Pl');
    openPlugin('Pl');
    fireEvent.click(autoStartSwitch()!);
    await waitFor(() => expect(strip()).toMatchObject({ text: "Turning auto-start on for Pl failed: plugin 'pl' is not enabled", tone: 'error' }));
    expect(autoStartSwitch()!.getAttribute('aria-checked')).toBe('false');
  });
});

// Restart all: one running, stale, backend plugin per target, and one row for each way a plugin can fail the per-row Restart's conditions.
const KB: PluginRow = { ...KA, id: 'kb', name: 'KB', project: 'kbproj' };
const FRESH: PluginRow = { ...KA, id: 'fresh', name: 'Fresh', project: 'freshproj', stale: false };
const STOPPED_STALE: PluginRow = { ...KA, id: 'stopped-stale', name: 'Stopped Stale', project: 'ssproj', state: 'stopped' };
const NOBACK: PluginRow = { ...KA, id: 'noback', name: 'Noback', project: 'nbproj', hasBackend: false };
const LOCAL: PluginRow = { ...KA, id: 'local', name: 'Local', project: 'localproj', localOnly: ['PLUGIN_BACKEND_LOCAL_ONLY'] };
const DISABLED: PluginRow = { ...KA, id: 'disabled', name: 'Disabled', project: 'disproj', enabled: false };
const NON_TARGETS = [FRESH, STOPPED_STALE, NOBACK, LOCAL, DISABLED];
const RESTART_ALL_TITLE = 'Restart every running plugin that has newer code, one at a time';
const queryRestartAll = () => screen.queryByTitle(RESTART_ALL_TITLE) as HTMLButtonElement | null;
const restartAllButton = () => screen.getByTitle(RESTART_ALL_TITLE) as HTMLButtonElement;
const restartPosts = () => calls.filter((c) => c.method === 'POST' && /^\/api\/plugins\/[^/]+\/restart$/.test(c.url)).map((c) => c.url);

describe('Plugins → Restart all', () => {
  // The bulk count is the plugin's own Restart condition: the button is hidden with no restartable plugin, and with a mix its count equals the plugins offering Restart.
  it("Restart all is hidden with nothing restartable and counts exactly the plugins offering their own Restart", async () => {
    rows = NON_TARGETS;
    serve({ 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('Fresh');
    expect(queryRestartAll()).toBeNull();

    rows = [KA, KB, ...NON_TARGETS];
    fireEvent.click(button('Rescan'));
    await waitFor(() => expect(queryRestartAll()).not.toBeNull());
    await idle();
    expect(restartAllButton().textContent).toMatch(/^Restart all \(2\)$/);
    expect(restartAllButton().disabled).toBe(false);
    const offering = rows.map((r) => r.name).filter((name) => { openPlugin(name); return controls().includes('Restart'); });
    expect(offering).toEqual(['KA', 'KB']);
  });

  // Targets restart in list order, one at a time, with progress on the button, the plugin and the list line; non-targets are never POSTed; one reload after the last; one change naming the restarted ids.
  it('Restart all restarts only the restartable plugins one at a time, reloads once and announces one change', async () => {
    rows = [KA, ...NON_TARGETS, KB];
    const ha = heldJson();
    const hb = heldJson();
    serve({ 'POST /api/plugins/ka/restart': () => ha.response, 'POST /api/plugins/kb/restart': () => hb.response });
    wrap();
    await shows('KA');
    const v0 = pluginsChangedSignal.version();

    fireEvent.click(restartAllButton());
    await waitFor(() => expect(restartAllButton().textContent).toMatch(/1\/2/));
    expect(restartAllButton().disabled).toBe(true);
    expect(restartPosts()).toEqual(['/api/plugins/ka/restart']);
    expect(offers('KA')).toBe('Restarting…');
    expect(offers('KB')).toBe('Restart');
    expect(line()).toMatch(/Restarting ka \(1\/2\)/);
    expect(lineTone()).toBe('muted');

    await act(async () => ha.release({}));
    await waitFor(() => expect(restartAllButton().textContent).toMatch(/2\/2/));
    expect(restartPosts()).toEqual(['/api/plugins/ka/restart', '/api/plugins/kb/restart']);
    expect(line()).toMatch(/Restarting kb \(2\/2\)/);

    rows = [{ ...KA, stale: false }, ...NON_TARGETS, { ...KB, stale: false }];
    await act(async () => hb.release({}));
    await waitFor(() => expect(line()).toMatch(/^Restarted 2 of 2 plugins$/));
    expect(lineTone()).toBe('muted');
    expect(restartPosts().length).toBe(2);
    const first = postIndex('/api/plugins/ka/restart');
    const reloads = calls.flatMap((c, i) => (i > first && c.method === 'GET' && c.url === '/api/plugins' ? [i] : []));
    expect(reloads.length).toBe(1);
    expect(reloads[0]).toBeGreaterThan(postIndex('/api/plugins/kb/restart'));
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'restart', ids: ['ka', 'kb'] });
    expect(queryRestartAll()).toBeNull();
  });

  // Restart all shares the one-action guard: it locks every other control (Update all included) while it runs, and Update all's run locks it in turn.
  it('Restart all and Update all lock each other and every plugin control while either runs', async () => {
    rows = [KA, PL, OFF];
    library = [INSTALLED, OTHER];
    const h = heldJson();
    serve({ 'POST /api/plugins/ka/restart': () => h.response, 'POST /api/plugins/rescan': () => ({ ok: true }) });
    wrap();
    await shows('KA');
    fireEvent.click(restartAllButton());
    await waitFor(() => expect(restartAllButton().textContent).toMatch(/1\/1/));
    expect(unlocked()).toEqual(new Set());
    fireEvent.click(updateAllButton());
    await act(async () => {});
    expect(streams.length).toBe(0);

    await act(async () => h.release({}));
    await waitFor(() => expect(line()).toMatch(/^Restarted 1 of 1 plugin$/));
    for (const b of [button('Rescan'), updateAllButton(), restartAllButton(), rowAction('Code Share')!, rowAction('Pl')!]) expect(b.disabled).toBe(false);

    const before = restartPosts().length;
    fireEvent.click(updateAllButton());
    const s0 = await streamAt(0);
    await waitFor(() => expect(updateAllButton().textContent).toMatch(/1\/1/));
    expect(unlocked()).toEqual(new Set());
    expect(restartAllButton().textContent).toMatch(/\(1\)/);
    fireEvent.click(restartAllButton());
    await act(async () => {});
    expect(restartPosts().length).toBe(before);
    library = [UP_TO_DATE, OTHER];
    await finish(s0, updated('code-share'));
    await waitFor(() => expect(queryUpdateAll()).toBeNull());
  });

  // A failed restart does not stop the run: the summary counts the successes, names the failure with its cause in the error tone, and announces only the successes; a lone failure announces nothing.
  it('Restart all continues past a failed restart and names it; a run with no success announces nothing', async () => {
    rows = [KA, KB];
    serve({
      'POST /api/plugins/ka/restart': () => ({ status: 409, json: { error: "plugin 'ka' is not running" } }),
      'POST /api/plugins/kb/restart': () => { rows = [KA, { ...KB, stale: false }]; return {}; },
    });
    wrap();
    await shows('KA');
    const v0 = pluginsChangedSignal.version();
    fireEvent.click(restartAllButton());
    await waitFor(() => expect(line()).toMatch(/^Restarted 1 of 2/));
    expect(line()).toMatch(/ka failed: .*not running/);
    expect(lineTone()).toBe('error');
    openPlugin('KA');
    expect(strip()).toMatchObject({ text: "Restarting KA failed: plugin 'ka' is not running", tone: 'error' });
    expect(restartPosts()).toEqual(['/api/plugins/ka/restart', '/api/plugins/kb/restart']);
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'restart', ids: ['kb'] });
    expect(restartAllButton().textContent).toMatch(/\(1\)/);
    expect(restartAllButton().disabled).toBe(false);

    fireEvent.click(restartAllButton());
    await waitFor(() => expect(line()).toMatch(/^Restarted 0 of 1 plugin —/));
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
  });

  // A section switch mid-run reloads the list but re-arms nothing and does not change what the run restarts: the snapshot taken at click time stands. A reload leaving no restartable plugin still keeps the button shown, disabled, with its progress.
  it('a reload during Restart all keeps it running and locked, and restarts only the click-time targets', async () => {
    rows = [KA, KB];
    const ha = heldJson();
    const hb = heldJson();
    serve({ 'POST /api/plugins/ka/restart': () => ha.response, 'POST /api/plugins/kb/restart': () => hb.response });
    openAt('#settings/plugins');
    await shows('KA');
    fireEvent.click(restartAllButton());
    await waitFor(() => expect(restartAllButton().textContent).toMatch(/1\/2/));

    // Every target reads fresh after the reload: only the in-progress term keeps the button shown.
    rows = [{ ...KA, stale: false }, { ...KB, stale: false }];
    await switchTo('archived');
    await switchTo('plugins');
    await waitFor(() => expect(gets('/api/plugins')).toBe(2));
    await waitFor(() => expect(statusText('KA')).toBe('running'));
    expect(restartAllButton().textContent).toMatch(/1\/2/);
    expect(restartAllButton().disabled).toBe(true);
    expect(line()).toMatch(/Restarting ka \(1\/2\)/);

    await act(async () => ha.release({}));
    await waitFor(() => expect(posts('/api/plugins/kb/restart').length).toBe(1));
    await act(async () => hb.release({}));
    await waitFor(() => expect(line()).toMatch(/^Restarted 2 of 2/));
  });

  // A closing reload that fails leaves the pre-run list, and Restart all is offered again from the old rows.
  it('Restart all reports a failed closing reload and stays offered from the pre-run rows', async () => {
    rows = [KA];
    let down = false;
    serve({
      'GET /api/plugins': () => (down ? { status: 500, json: { error: 'plugins unavailable' } } : { rows, notices: [] }),
      'POST /api/plugins/ka/restart': () => { down = true; return {}; },
    });
    wrap();
    await shows('KA');
    fireEvent.click(restartAllButton());
    await waitFor(() => expect(texts()).toEqual(['Restarted 1 of 1 plugin', 'Failed to load plugins: plugins unavailable']));
    expect(restartAllButton().textContent).toMatch(/\(1\)/);
    expect(restartAllButton().disabled).toBe(false);
  });
});

describe('Plugins → exit history and backend log', () => {
  const at = '2026-01-01T10:00:00.000Z';
  const exitRec = { pid: 7, startedAt: at, at, how: 'exit' as const, code: 1, signal: null, stopRequested: false, lastAliveAt: null };

  it('a backend plugin names its newest exit; an unknown-status exit says so; no exits, no fact', async () => {
    rows = [
      { ...PL, id: 'crashed', name: 'Crashed', project: 'crashed', exits: [exitRec, { ...exitRec, code: 9 }] },
      { ...PL, id: 'gone', name: 'Gone', project: 'gone', exits: [{ ...exitRec, how: 'gone', code: null }] },
      { ...PL, id: 'clean', name: 'Clean', project: 'clean' },
    ];
    wrap();
    await shows('Crashed');
    openPlugin('Crashed');
    expect(fact('Last exit')!.textContent).toMatch(/code 1/);
    expect(fact('Last exit')!.textContent).not.toMatch(/code 9/);
    openPlugin('Gone');
    expect(fact('Last exit')!.textContent).toMatch(/unknown/i);
    openPlugin('Clean');
    expect(fact('Last exit')).toBeNull();
  });

  // The call site and its URL: Log fetches the current run, Previous run the previous one.
  it('Log fetches the log and shows it; Previous run fetches the previous file', async () => {
    rows = [PL];
    serve({
      'GET /api/plugins/pl/log': (c) => ({ file: c.url.includes('previous') ? 'previous' : 'current', exists: true, size: 9, truncated: false,
        text: c.url.includes('previous') ? 'older run line\n' : 'current run line\n' }),
    });
    wrap();
    await shows('Pl');
    openPlugin('Pl');
    expect(control('Log').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(control('Log'));
    await waitFor(() => expect(within(details()).getByText('current run line', { exact: false })).toBeTruthy());
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/plugins/pl/log')).toHaveLength(1);
    expect(control('Log').getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(control('Previous run'));
    await waitFor(() => expect(within(details()).getByText('older run line', { exact: false })).toBeTruthy());
    expect(calls.some((c) => c.url === '/api/plugins/pl/log?file=previous')).toBe(true);
  });
});
