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
import { pluginsStore } from './PluginsSection';
import type { LibraryEntry, PluginRow, PluginSetup } from './pluginLogic';
import { pluginsChangeStore, pluginsChangedSignal } from './pluginsSignal';
import { servePlugins, showTab, wrap } from './test/pluginsHarness';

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

const card = (id: string) => document.querySelector(`[data-plugin="${id}"]`) as HTMLElement;
const entryCard = (id: string) => document.querySelector(`[data-entry="${id}"]`) as HTMLElement;
const notice = (el: HTMLElement) => el.querySelector('[data-setup]') as HTMLElement | null;
const rerun = (el: HTMLElement) => within(el).queryByRole('button', { name: 'Run setup again' }) as HTMLButtonElement | null;
const output = (el: HTMLElement) => within(el).queryByText('Setup output')?.closest('details')?.querySelector('pre')?.textContent ?? '';
const ownStatus = () => Array.from(screen.getByTestId('plugin-list').parentElement!.children).find((el) => el.getAttribute('role') === 'status') as HTMLElement | undefined;
const line = () => ownStatus()?.textContent ?? '';
const tone = () => ownStatus()?.dataset.tone;
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.url);
const NOTICE_GONE = /no setup command for this plugin any more/;

async function ready(id = 'share') {
  wrap();
  await waitFor(() => expect(card(id)).not.toBeNull());
}

beforeEach(() => {
  rows = [ROW];
  library = [ENTRY];
  streams = [];
  pluginsStore.set(PLUGINS0);
  pluginsStore.set({ view: { ...PLUGINS0.view, showInstalled: true } });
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

describe('Plugins → setup notice', () => {
  it.each([
    ['failed', FAILED, /Setup failed: npm ci exited with code 7/],
    ['interrupted', INTERRUPTED, /Setup did not finish: cc stopped while npm ci was running/],
  ])('a %s setup shows on a ready, disabled, backendless and invalid row, with the button', async (_state, setup, text) => {
    rows = [
      { ...ROW, setup },
      { ...ROW, id: 'off', state: 'disabled', enabled: false, setup },
      { ...ROW, id: 'noback', state: 'enabled', hasBackend: false, setup },
      { ...ROW, id: 'bad', state: 'invalid', setup },
    ];
    await ready();
    for (const id of ['share', 'off', 'noback', 'bad']) {
      expect(notice(card(id))!.textContent).toMatch(text);
      expect(rerun(card(id))!.disabled).toBe(false);
      expect(output(card(id))).toBe(setup.tail ?? '');
      if (!setup.tail) expect(within(card(id)).queryByText('Setup output')).toBeNull();
    }
  });

  it('a passed setup and no setup show nothing; a running one shows its line and no button', async () => {
    rows = [
      { ...ROW, id: 'ok', setup: OK },
      { ...ROW, id: 'none', setup: null },
      { ...ROW, id: 'busy', setup: RUNNING },
    ];
    await ready('ok');
    expect(notice(card('ok'))).toBeNull();
    expect(notice(card('none'))).toBeNull();
    expect(notice(card('busy'))!.textContent).toMatch(/Setup is running: npm ci/);
    expect(rerun(card('busy'))).toBeNull();
  });

  it('a remount still shows the failure', async () => {
    await ready();
    cleanup();
    pluginsStore.set(PLUGINS0);
    await ready();
    expect(notice(card('share'))!.textContent).toMatch(/Setup failed/);
  });

  it('a row whose library entry is gone, or has no command, says so, offers no button, and keeps Restart', async () => {
    rows = [
      { ...ROW, id: 'gone', project: 'gone', stale: true },
      { ...ROW, id: 'bare', project: 'bare', stale: true },
    ];
    library = [{ ...ENTRY, id: 'bare', installedAs: 'bare', postClone: undefined, postPull: undefined }];
    await ready('gone');
    for (const id of ['gone', 'bare']) {
      expect(notice(card(id))!.textContent).toMatch(NOTICE_GONE);
      expect(rerun(card(id))).toBeNull();
      expect(within(card(id)).getByRole('button', { name: 'Restart' })).toBeTruthy();
    }
  });
});

describe('Plugins → setup notice without a library', () => {
  it('a library that cannot be loaded is not reported as one without a setup command', async () => {
    serve({ 'GET /api/plugins/library': () => ({ status: 500, json: { error: 'library unavailable' } }) });
    await ready('share');
    expect(notice(card('share'))).not.toBeNull();
    expect(notice(card('share'))!.textContent).not.toMatch(NOTICE_GONE);
    expect(rerun(card('share'))).toBeNull();
  });
});

describe('Plugins → Run setup again', () => {
  it('shows progress on the row, locks every other control, then clears the notice and announces one restart', async () => {
    rows = [ROW, { ...ROW, id: 'other', project: 'other', setup: null }];
    serveSetup();
    await ready();
    const v0 = pluginsChangedSignal.version();
    fireEvent.click(rerun(card('share'))!);
    const s = await streamAt(0);
    await act(async () => { s.push({ type: 'chunk', text: 'added 1 package', phase: 'hook' }); });
    expect((within(card('share')).getByRole('button', { name: 'Running setup…' }) as HTMLButtonElement).disabled).toBe(true);
    expect(notice(card('share'))!.textContent).toContain('added 1 package');
    expect(line()).toBe('Running setup for Code Share…');
    expect((screen.getByRole('button', { name: 'Rescan' }) as HTMLButtonElement).disabled).toBe(true);
    for (const b of within(card('other')).getAllByRole('button', { name: /Stop|Disable/ })) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(posts()).toEqual([URL_SETUP]);

    rows = [{ ...ROW, setup: OK }];
    await finish(s, done({ ok: true, code: 0, tail: 'fine' }, { ids: ['share'], ok: true, error: null }));
    await waitFor(() => expect(notice(card('share'))).toBeNull());
    expect(line()).toBe('Setup of Code Share finished');
    expect(tone()).not.toBe('error');
    expect(pluginsChangedSignal.version()).toBe(v0 + 1);
    expect(pluginsChangeStore.get().lastChange).toEqual({ action: 'restart', ids: ['share'] });
    expect((screen.getByRole('button', { name: 'Rescan' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a successful run whose restart failed says so', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun(card('share'))!);
    const s = await streamAt(0);
    rows = [{ ...ROW, setup: OK }];
    await finish(s, done({ ok: true, code: 0, tail: '' }, { ids: [], ok: false, error: 'boom' }));
    await waitFor(() => expect(line()).toBe('Setup of Code Share finished, but restarting its backend failed: boom'));
    expect(tone()).toBe('error');
  });

  it('a failed run replaces the shown output and announces nothing', async () => {
    serveSetup();
    await ready();
    const v0 = pluginsChangedSignal.version();
    fireEvent.click(rerun(card('share'))!);
    const s = await streamAt(0);
    rows = [{ ...ROW, setup: { ...FAILED, tail: 'npm ERR! second' } }];
    await finish(s, done({ ok: false, code: 7, tail: 'npm ERR! second' }));
    await waitFor(() => expect(line()).toBe('Setup of Code Share failed'));
    expect(tone()).toBe('error');
    expect(output(card('share'))).toBe('npm ERR! second');
    expect(rerun(card('share'))!.disabled).toBe(false);
    expect(pluginsChangedSignal.version()).toBe(v0);
  });

  it('a refusal shows its message and frees the guard', async () => {
    serve({ [`POST ${URL_SETUP}`]: () => ({ status: 409, json: { error: "an update of 'code-share' is already running" } }) });
    await ready();
    fireEvent.click(rerun(card('share'))!);
    await waitFor(() => expect(line()).toBe("Running setup for Code Share failed: an update of 'code-share' is already running"));
    expect(tone()).toBe('error');
    expect(rerun(card('share'))!.disabled).toBe(false);
  });

  it('the Library card offers it with no record, and not when uninstalled or without a command', async () => {
    rows = [];
    library = [
      ENTRY,
      { ...ENTRY, id: 'new', installed: false, installedAs: null },
      { ...ENTRY, id: 'bare', installedAs: 'bare', postClone: undefined, postPull: undefined },
      { ...ENTRY, id: 'clone-only', installedAs: 'clone-only', postPull: undefined },
    ];
    serveSetup();
    wrap();
    showTab('library');
    await waitFor(() => expect(entryCard('code-share')).not.toBeNull());
    expect(rerun(entryCard('code-share'))).not.toBeNull();
    expect(rerun(entryCard('clone-only'))).not.toBeNull();
    expect(rerun(entryCard('new'))).toBeNull();
    expect(rerun(entryCard('bare'))).toBeNull();
    fireEvent.click(rerun(entryCard('code-share'))!);
    await streamAt(0);
    expect(posts()).toEqual([URL_SETUP]);
    expect(within(entryCard('code-share')).getByRole('button', { name: 'Running setup…' })).toBeTruthy();
  });

  it('of two rows sharing an id, only the failing project\'s shows the notice and the progress', async () => {
    rows = [ROW, { ...ROW, project: 'twin', state: 'conflict', setup: null }];
    library = [ENTRY, { ...ENTRY, id: 'twin', installedAs: 'twin' }];
    serveSetup();
    wrap();
    await waitFor(() => expect(document.querySelectorAll('[data-plugin="share"]').length).toBe(2));
    const [mine, twin] = Array.from(document.querySelectorAll('[data-plugin="share"]')) as HTMLElement[];
    expect(notice(mine)).not.toBeNull();
    expect(notice(twin)).toBeNull();
    fireEvent.click(rerun(mine)!);
    await streamAt(0);
    expect(within(mine).getByRole('button', { name: 'Running setup…' })).toBeTruthy();
    expect(within(twin).queryByRole('button', { name: 'Running setup…' })).toBeNull();
  });
});

describe('Plugins → the notice during this page\'s own re-run', () => {
  const OLD = /Setup failed|npm ci|did not finish/;
  const expectRunning = (el: HTMLElement) => {
    expect(notice(el)!.textContent).toContain('Setup is running');
    expect(notice(el)!.textContent).not.toMatch(OLD);
    expect(within(el).queryByText('Setup output')).toBeNull();
    expect((within(el).getByRole('button', { name: 'Running setup…' }) as HTMLButtonElement).disabled).toBe(true);
  };
  const expectStored = (el: HTMLElement, tail: string) => {
    expect(notice(el)!.textContent).toMatch(/Setup failed: npm ci exited with code 7/);
    expect(notice(el)!.textContent).not.toContain('Setup is running');
    expect(output(el)).toBe(tail);
    expect(rerun(el)!.disabled).toBe(false);
  };

  it('shows running and the live output instead of the old failure, then the new failure', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun(card('share'))!);
    const s = await streamAt(0);
    await act(async () => { s.push({ type: 'chunk', text: 'fetching', phase: 'hook' }); });
    expectRunning(card('share'));
    expect(notice(card('share'))!.textContent).toContain('fetching');

    rows = [{ ...ROW, setup: { ...FAILED, tail: 'npm ERR! second' } }];
    await finish(s, done({ ok: false, code: 7, tail: 'npm ERR! second' }));
    await waitFor(() => expectStored(card('share'), 'npm ERR! second'));
  });

  it('shows the stored failure again after a refusal', async () => {
    serve({ [`POST ${URL_SETUP}`]: () => ({ status: 409, json: { error: 'busy' } }) });
    await ready();
    fireEvent.click(rerun(card('share'))!);
    await waitFor(() => expect(line()).toContain('busy'));
    expectStored(card('share'), 'npm ERR! first');
  });

  it('shows the stored failure again after a dropped stream', async () => {
    serveSetup();
    await ready();
    fireEvent.click(rerun(card('share'))!);
    const s = await streamAt(0);
    expectRunning(card('share'));
    await finish(s, null);
    await waitFor(() => expectStored(card('share'), 'npm ERR! first'));
  });

  it('covers a run started from another entry of the same project, and leaves a row sharing the id alone', async () => {
    rows = [ROW, { ...ROW, project: 'twin', state: 'conflict', setup: { ...FAILED, entryId: 'twin' } }];
    library = [ENTRY, { ...ENTRY, id: 'second' }, { ...ENTRY, id: 'twin', installedAs: 'twin' }];
    serve({ 'POST /api/plugins/library/second/setup': newStream });
    wrap();
    await waitFor(() => expect(document.querySelectorAll('[data-plugin="share"]').length).toBe(2));
    showTab('library');
    fireEvent.click(rerun(entryCard('second'))!);
    await streamAt(0);
    showTab('installed');
    const [mine, twin] = Array.from(document.querySelectorAll('[data-plugin="share"]')) as HTMLElement[];
    expectRunning(mine);
    expect(notice(twin)!.textContent).toMatch(/Setup failed: npm ci/);
    expect(output(twin)).toBe('npm ERR! first');
    expect(within(twin).queryByRole('button', { name: 'Running setup…' })).toBeNull();
  });
});

describe('Plugins → Restart all with incomplete setup', () => {
  const stale = (id: string, setup: PluginSetup | null): PluginRow => ({ ...ROW, id, name: id, project: id, stale: true, setup });
  const restartAll = () => screen.queryByRole('button', { name: /^Restart all/ }) as HTMLButtonElement | null;

  it('skips and names incomplete rows, posts only the others, and is hidden when only skipped rows remain', async () => {
    rows = [stale('ka', OK), stale('kb', FAILED), stale('kc', RUNNING)];
    serve({
      'POST /api/plugins/ka/restart': () => { rows = [stale('kb', FAILED), stale('kc', RUNNING)]; return {}; },
      'POST /api/plugins/kb/restart': () => ({}),
    });
    await ready('ka');
    expect(restartAll()!.textContent).toBe('Restart all (1)');
    fireEvent.click(restartAll()!);
    await waitFor(() => expect(line()).toBe('Restarted 1 of 1 plugin — skipped, setup not complete: kb, kc'));
    expect(tone()).not.toBe('error');
    expect(posts()).toEqual(['/api/plugins/ka/restart']);
    expect(restartAll()).toBeNull();

    fireEvent.click(within(card('kb')).getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(posts()).toEqual(['/api/plugins/ka/restart', '/api/plugins/kb/restart']));
  });
});
