import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { mockFetch, type Call } from './test/fetchMock';
import { ndjsonStream } from './test/ndjson';

vi.mock('@/app/sessionActions', () => ({ resumeSession: vi.fn(async () => {}) }));
vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}) }));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/sidebar/restart', () => ({ performRestart: vi.fn(async () => {}) }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(), capabilities: vi.fn(() => null) }));

import { loadCapabilities } from '@shared/capabilities';
import { pluginsStore } from './pluginsStore';
import type { LibraryEntry, PluginRow, PluginSetup } from './pluginLogic';
import { pluginsChangeStore, pluginsChangedSignal } from './pluginsSignal';
import {
  control, details, fact, line, lineTone, lines, locked, openPlugin, queryControl, queryRow, rowAction, servePlugins, strip, stubSectionWidth, wrap,
} from './test/pluginsHarness';

const URL_SETUP = '/api/plugins/library/code-share/setup';
const ENTRY: LibraryEntry = { id: 'code-share', name: 'Code Share', repo: 'https://example.test/code-share', installed: true, installedAs: 'code-share', updateAvailable: false, postClone: 'npm install', postPull: 'npm ci' };
const FAILED: PluginSetup = { entryId: 'code-share', hook: 'postPull', command: 'npm ci', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', code: 7, tail: 'npm ERR! first' };
const INTERRUPTED: PluginSetup = { ...FAILED, state: 'interrupted', finishedAt: null, code: null, tail: null };
const RUNNING: PluginSetup = { ...INTERRUPTED, state: 'running' };
const OK: PluginSetup = { ...FAILED, state: 'ok', code: 0, tail: null };
const ROW: PluginRow = { id: 'share', name: 'Share', project: 'code-share', state: 'ready', enabled: true, hasBackend: true, localOnly: [], setup: FAILED };

let rows: PluginRow[];
let library: LibraryEntry[];
let calls: Call[];
let streams: ReturnType<typeof ndjsonStream>[];
const PLUGINS0 = pluginsStore.get();

function newStream(): Response {
  const s = ndjsonStream();
  streams.push(s);
  return s.response;
}

function serve(extra: Parameters<typeof mockFetch>[0] = {}) {
  calls = servePlugins(() => ({ rows, library, skipped: [], projects: [] }), extra);
}
const serveSetup = () => serve({ [`POST ${URL_SETUP}`]: newStream });

async function streamAt(n: number) {
  await waitFor(() => expect(streams.length).toBeGreaterThan(n));
  return streams[n];
}
type Final = { type: 'result'; ok: true; result: Record<string, unknown> } | null;
async function finish(s: ReturnType<typeof ndjsonStream>, final: Final) {
  await act(async () => { if (final) s.push(final); s.end(); });
}
const done = (setup: { ok: boolean; code: number; tail: string }, restarted: unknown = null): Final =>
  ({ type: 'result', ok: true, result: { id: 'code-share', project: 'code-share', hook: 'postPull', setup: { ran: true, ...setup }, restarted } });

const notice = () => details().querySelector('[data-setup]') as HTMLElement | null;
const rerun = () => queryControl('Run setup again');
const output = () => within(details()).queryByText('Setup output')?.closest('details')?.querySelector('pre')?.textContent ?? '';
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.url);
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const NOTICE_GONE = /no longer has a setup command for this plugin/;
/** A row and the library entry it came from, in a project of their own. */
const ownRow = (id: string, over: Partial<PluginRow> = {}): PluginRow => ({ ...ROW, id, name: id, project: id, ...over });
const ownEntry = (id: string, over: Partial<LibraryEntry> = {}): LibraryEntry => ({ ...ENTRY, id, name: id, installedAs: id, ...over });

/** The list and the details side by side, with this plugin selected. */
async function ready(name = 'Share') {
  wrap();
  await waitFor(() => expect(queryRow(name)).not.toBeNull());
  openPlugin(name);
}

beforeEach(() => {
  rows = [ROW];
  library = [ENTRY];
  streams = [];
  pluginsStore.set(PLUGINS0);
  stubSectionWidth(1000);
  vi.mocked(loadCapabilities).mockReset().mockResolvedValue({ remoteSystems: false, voice: false });
  serve();
});
afterEach(async () => {
  await act(async () => {
    for (const s of streams) { try { s.end(); } catch { /* already ended */ } }
    await new Promise((r) => setTimeout(r, 0));
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Plugins → setup notice', () => {
  it.each([
    ['failed', FAILED, /Setup failed: npm ci exited with code 7/],
    ['interrupted', INTERRUPTED, /Setup did not finish: cc stopped while npm ci was running/],
  ])('a %s setup shows on a ready, disabled, backendless and invalid plugin, with the button', async (_state, setup, text) => {
    const ids = ['ready', 'off', 'noback', 'bad'];
    rows = [
      ownRow('ready', { setup }),
      ownRow('off', { state: 'disabled', enabled: false, setup }),
      ownRow('noback', { state: 'enabled', hasBackend: false, setup }),
      ownRow('bad', { state: 'invalid', setup }),
    ];
    library = ids.map((id) => ownEntry(id));
    await ready('ready');
    for (const id of ids) {
      openPlugin(id);
      expect(notice()!.textContent).toMatch(text);
      expect(locked(rerun()!)).toBe(false);
      expect(output()).toBe(setup.tail ?? '');
      if (!setup.tail) expect(within(details()).queryByText('Setup output')).toBeNull();
    }
  });

  it('a passed setup and no setup show no notice; a running one shows its line and no button', async () => {
    rows = [ownRow('ok', { setup: OK }), ownRow('none', { setup: null }), ownRow('busy', { setup: RUNNING })];
    library = ['ok', 'none', 'busy'].map((id) => ownEntry(id));
    await ready('ok');
    expect(notice()).toBeNull();
    openPlugin('none');
    expect(notice()).toBeNull();
    openPlugin('busy');
    expect(notice()!.textContent).toMatch(/Setup is running: npm ci/);
    expect(rerun()).toBeNull();
  });

  it('a remount still shows the failure', async () => {
    await ready();
    cleanup();
    pluginsStore.set(PLUGINS0);
    await ready();
    expect(notice()!.textContent).toMatch(/Setup failed/);
  });

  it('a plugin whose library entry is gone, or has no command, says so, offers no button, and keeps Restart', async () => {
    rows = [ownRow('gone', { stale: true }), ownRow('bare', { stale: true })];
    library = [ownEntry('bare', { postClone: undefined, postPull: undefined })];
    await ready('gone');
    for (const id of ['gone', 'bare']) {
      openPlugin(id);
      expect(notice()!.textContent).toMatch(NOTICE_GONE);
      expect(rerun()).toBeNull();
      expect(control('Restart')).toBeTruthy();
    }
  });
});

describe('Plugins → setup notice without a library', () => {
  it('a library that cannot be loaded is not reported as one without a setup command', async () => {
    serve({ 'GET /api/plugins/library': () => ({ status: 500, json: { error: 'library unavailable' } }) });
    await ready();
    await waitFor(() => expect(lines().some((l) => /library unavailable/.test(l.textContent ?? ''))).toBe(true));
    expect(notice()).not.toBeNull();
    expect(notice()!.textContent).not.toMatch(NOTICE_GONE);
    expect(rerun()).toBeNull();
  });
});

describe('Plugins → Run setup again', () => {
  it('shows progress in the details, locks every other control, then clears the notice and announces one restart', async () => {
    rows = [ROW, ownRow('other', { setup: null })];
    serveSetup();
    await ready();
    const v0 = pluginsChangedSignal.version();
    fireEvent.click(rerun()!);
    const s = await streamAt(0);
    await act(async () => { s.push({ type: 'chunk', text: 'added 1 package', phase: 'hook' }); });
    expect(locked(control('Running setup…'))).toBe(true);
    expect(strip()).toMatchObject({ text: 'Running setup for Code Share…', output: 'added 1 package' });
    for (const b of [button('Rescan'), control('Stop'), control('Disable'), rowAction('other')!]) expect(b.disabled).toBe(true);
    fireEvent.click(control('Running setup…'));
    expect(posts()).toEqual([URL_SETUP]);

    rows = [{ ...ROW, setup: OK }];
    await finish(s, done({ ok: true, code: 0, tail: 'fine' }, { ids: ['share'], ok: true, error: null }));
    await waitFor(() => expect(notice()).toBeNull());
    expect(strip()).toEqual({ text: 'Setup of Code Share finished', tone: 'ok', output: '' });
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'restart', ids: ['share'] });
    expect(button('Rescan').disabled).toBe(false);
  });

  it('a successful run whose restart failed says so', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun()!);
    const s = await streamAt(0);
    rows = [{ ...ROW, setup: OK }];
    await finish(s, done({ ok: true, code: 0, tail: '' }, { ids: [], ok: false, error: 'boom' }));
    await waitFor(() => expect(strip()).toMatchObject({ text: 'Setup of Code Share finished, but restarting it failed: boom', tone: 'error' }));
  });

  it('a failed run replaces the shown output and announces nothing', async () => {
    serveSetup();
    await ready();
    const v0 = pluginsChangedSignal.version();
    fireEvent.click(rerun()!);
    const s = await streamAt(0);
    rows = [{ ...ROW, setup: { ...FAILED, tail: 'npm ERR! second' } }];
    await finish(s, done({ ok: false, code: 7, tail: 'npm ERR! second' }));
    await waitFor(() => expect(strip()).toMatchObject({ text: 'Setup of Code Share failed', tone: 'error' }));
    expect(output()).toBe('npm ERR! second');
    expect(locked(rerun()!)).toBe(false);
    expect(pluginsChangedSignal.version()).toBe(v0);
  });

  it('a refusal shows its message and frees the guard', async () => {
    serve({ [`POST ${URL_SETUP}`]: () => ({ status: 409, json: { error: "an update of 'code-share' is already running" } }) });
    await ready();
    fireEvent.click(rerun()!);
    await waitFor(() => expect(strip()).toMatchObject({ text: "Running setup for Code Share failed: an update of 'code-share' is already running", tone: 'error' }));
    expect(locked(rerun()!)).toBe(false);
  });

  it('a setup that did not fail is run from the facts; a plugin not installed or without a command offers none', async () => {
    rows = [ownRow('passed', { setup: OK }), ownRow('bare', { setup: null }), ownRow('clone-only', { setup: null })];
    library = [
      ENTRY,
      ownEntry('passed'),
      { ...ENTRY, id: 'new', name: 'new', installed: false, installedAs: null },
      ownEntry('bare', { postClone: undefined, postPull: undefined }),
      ownEntry('clone-only', { postPull: undefined }),
    ];
    serveSetup();
    await ready('new');
    expect(rerun()).toBeNull();
    openPlugin('bare');
    expect(rerun()).toBeNull();
    for (const name of ['passed', 'clone-only', 'Code Share']) {
      openPlugin(name);
      expect(within(fact('Setup')!).getByRole('button', { name: 'Run setup again' })).toBeTruthy();
      expect(notice()).toBeNull();
    }
    fireEvent.click(rerun()!);
    await streamAt(0);
    expect(posts()).toEqual([URL_SETUP]);
    expect(within(fact('Setup')!).getByRole('button', { name: 'Running setup…' })).toBeTruthy();
  });
});

describe('Plugins → the notice during this page\'s own re-run', () => {
  const OLD = /Setup failed|npm ci|did not finish/;
  const expectRunning = () => {
    expect(notice()!.textContent).toContain('Setup is running');
    expect(notice()!.textContent).not.toMatch(OLD);
    expect(within(details()).queryByText('Setup output')).toBeNull();
    expect(locked(control('Running setup…'))).toBe(true);
  };
  const expectStored = (tail: string) => {
    expect(notice()!.textContent).toMatch(/Setup failed: npm ci exited with code 7/);
    expect(notice()!.textContent).not.toContain('Setup is running');
    expect(output()).toBe(tail);
    expect(locked(rerun()!)).toBe(false);
  };

  it('shows running and the live output instead of the old failure, then the new failure', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun()!);
    const s = await streamAt(0);
    await act(async () => { s.push({ type: 'chunk', text: 'fetching', phase: 'hook' }); });
    expectRunning();
    expect(strip().output).toBe('fetching');

    rows = [{ ...ROW, setup: { ...FAILED, tail: 'npm ERR! second' } }];
    await finish(s, done({ ok: false, code: 7, tail: 'npm ERR! second' }));
    await waitFor(() => expectStored('npm ERR! second'));
  });

  it('shows the stored failure again after a refusal', async () => {
    serve({ [`POST ${URL_SETUP}`]: () => ({ status: 409, json: { error: 'busy' } }) });
    await ready();
    fireEvent.click(rerun()!);
    await waitFor(() => expect(strip().text).toContain('busy'));
    expectStored('npm ERR! first');
  });

  it('shows the stored failure again after a dropped stream', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun()!);
    const s = await streamAt(0);
    expectRunning();
    await finish(s, null);
    await waitFor(() => expectStored('npm ERR! first'));
  });

  it('leaves a plugin that shares the id, in another project, alone', async () => {
    rows = [ROW, { ...ROW, name: 'Twin', project: 'twin', state: 'conflict', setup: { ...FAILED, entryId: 'twin' } }];
    library = [ENTRY, ownEntry('twin')];
    serveSetup();
    await ready();
    fireEvent.click(rerun()!);
    await streamAt(0);
    expectRunning();
    openPlugin('Twin');
    expect(notice()!.textContent).toMatch(/Setup failed: npm ci/);
    expect(output()).toBe('npm ERR! first');
    expect(queryControl('Running setup…')).toBeNull();
    expect(strip().text).toBe('');
  });
});

describe('Plugins → Restart all with incomplete setup', () => {
  const stale = (id: string, setup: PluginSetup | null): PluginRow => ownRow(id, { stale: true, setup });
  const restartAll = () => screen.queryByRole('button', { name: /^Restart all/ }) as HTMLButtonElement | null;

  it('skips and names incomplete plugins, posts only the others, and is hidden when only skipped ones remain', async () => {
    rows = [stale('ka', OK), stale('kb', FAILED), stale('kc', RUNNING)];
    serve({
      'POST /api/plugins/ka/restart': () => { rows = [stale('kb', FAILED), stale('kc', RUNNING)]; return {}; },
      'POST /api/plugins/kb/restart': () => ({}),
    });
    await ready('kb');
    expect(restartAll()!.textContent).toBe('Restart all (1)');
    fireEvent.click(restartAll()!);
    await waitFor(() => expect(line()).toBe('Restarted 1 of 1 plugin — skipped, setup not complete: kb, kc'));
    expect(lineTone()).not.toBe('error');
    expect(posts()).toEqual(['/api/plugins/ka/restart']);
    expect(restartAll()).toBeNull();

    fireEvent.click(control('Restart'));
    await waitFor(() => expect(posts()).toEqual(['/api/plugins/ka/restart', '/api/plugins/kb/restart']));
  });
});
