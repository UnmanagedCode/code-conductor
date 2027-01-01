import { describe, expect, it } from 'vitest';
import {
  describeBinding, defaultClaudeModel, envFromText, envToText, firstModelForBackend, fmtCtxTokens, launchFromText, modelsForBackend,
  parseCtxTokens, type ModelsPayload,
} from './models/logic';
import { availableCount, contributions, exitSummary, restartSkippedRows, restartableRows, rowEntry, setupEntry, setupLine, setupWarning, hookWarning, infoImageName, libraryEntryShown, libraryLine, localOnlyParts, matchesInstalledQuery, matchesLibraryQuery, metaBits, repoHref, updateChange, updateWarning, visibleLibrary, visibleRows, withShowing, type LibraryEntry, type PluginRow, type PluginSetup } from './pluginLogic';
import { playbookOptions, ENFORCEMENT_LABELS } from './ConventionsSection';
import { describeAuth } from './ClaudeLogin';
import { describeUpdate } from './AboutSection';
import { orderGroups } from './ArchivedSection';
import { archivedSessionUrl } from '@/app/sessionActions';
import { visibleSections } from './SettingsView';

const data: ModelsPayload = {
  backends: [{ id: 'claude', label: 'Claude', managed: true }, { id: 'ollama', label: 'Ollama', managed: true }, { id: 'mine', label: 'Mine' }],
  claudeFamilies: [
    { family: 'opus', label: 'Opus', default: 'claude-opus-5-5', versions: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }] },
    { family: 'sonnet', label: 'Sonnet', default: 'claude-sonnet-5-5', versions: [{ id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }] },
  ],
  ollamaCloudModels: [{ model: 'a:cloud', label: 'A' }, { model: 'b:cloud', label: 'B' }],
  ollamaCloudTierDefaults: { fast: 'b:cloud' },
  customModels: [{ label: 'Mine 1', model: 'm1', backend: 'mine', contextWindow: 200000 }],
};

describe('models logic', () => {
  it('parses context sizes with k / m shorthand and refuses anything else', () => {
    expect(parseCtxTokens('200000')).toBe(200000);
    expect(parseCtxTokens('200k')).toBe(200000);
    expect(parseCtxTokens('1m')).toBe(1000000);
    expect(parseCtxTokens('1.5M')).toBe(1500000);
    expect(parseCtxTokens('')).toBeNull();
    expect(parseCtxTokens('0')).toBeNull();
    expect(parseCtxTokens('lots')).toBeNull();
    expect(fmtCtxTokens(200000)).toBe('200k');
    expect(fmtCtxTokens(1500000)).toBe('1.5M');
  });

  it('parses env lines as KEY=VALUE, keeping = inside the value and dropping blanks', () => {
    expect(envFromText('A=1\n\n B=x=y \nFLAG')).toEqual([{ key: 'A', value: '1' }, { key: 'B', value: 'x=y' }, { key: 'FLAG', value: '' }]);
    expect(envToText([{ key: 'A', value: '1' }, { key: 'B', value: '2' }])).toBe('A=1\nB=2');
  });

  it('sends the provider command as argv, and an empty one as null (clear), never []', () => {
    expect(launchFromText('  docker exec -i ctr  cc-provider ')).toEqual(['docker', 'exec', '-i', 'ctr', 'cc-provider']);
    expect(launchFromText('   ')).toBeNull();
  });

  it('offers the curated catalog on ollama only; a user backend gets its own models', () => {
    expect(modelsForBackend(data, 'ollama').curated).toHaveLength(2);
    expect(modelsForBackend(data, 'mine')).toEqual({ curated: [], custom: data.customModels });
  });

  it('switching a tier to a backend picks its tier default, then the user model, else refuses', () => {
    expect(firstModelForBackend(data, 'ollama', 'fast')?.model).toBe('b:cloud');
    expect(firstModelForBackend(data, 'ollama', 'balanced')?.model).toBe('a:cloud');
    expect(firstModelForBackend(data, 'mine', 'fast')?.model).toBe('m1');
    expect(firstModelForBackend(data, 'nothing-here', null)).toBeNull();
  });

  it('a switch back to Claude lands on Sonnet\'s default; bindings describe themselves', () => {
    expect(defaultClaudeModel(data)).toBe('claude-sonnet-5-5');
    expect(describeBinding(data, { backend: 'claude', model: 'claude-opus-5-5' })).toBe('Opus 5.5');
    expect(describeBinding(data, { backend: 'mine', model: 'm1' })).toBe('Mine — m1');
  });
});

describe('plugin logic', () => {
  const rows: PluginRow[] = [
    { id: 'p1', name: 'P1', project: 'proj', state: 'ready', version: '1.2.0', gitHead: 'abcdef123', stale: true, port: 4000 },
    { id: 'p2', name: 'P2', project: 'proj', state: 'stopped', activeVersion: { type: 'worktree', name: 'wt' } },
    { id: 'p3', name: 'P3', project: 'other', state: 'ready' },
  ];

  it('the meta line names version, running checkout, staleness and port', () => {
    expect(metaBits(rows[0])).toEqual(['project proj', 'v1.2.0', 'running main @ abcdef1', 'restart to use newer code', 'port 4000']);
    expect(metaBits(rows[1])).toEqual(['project proj', 'version wt']);
  });

  it('a contributions-only row badges its playbooks beside its roles', () => {
    expect(contributions({ ...rows[2], roles: [1, 2], playbooks: [1] })).toEqual(['2 roles', '1 playbook']);
  });

  it('an update names every plugin of each updated project', () => {
    expect(updateChange([{ project: 'proj' }], rows)).toEqual({ action: 'update', ids: ['p1', 'p2'] });
  });

  it('a failed post-update hook wins over a failed restart; a skipped restart says the old version still runs', () => {
    expect(updateWarning('X', { project: 'p' })).toBeNull();
    expect(updateWarning('X', { project: 'p', postPull: { ran: true, ok: false, tail: 't' }, restarted: { ok: false, error: 'e' } }))
      .toEqual({ text: 'Updated X, but its setup failed (run setup again under Installed)', tail: 't' });
    expect(updateWarning('X', { project: 'p', postPull: { ran: true, ok: false, tail: 't' }, restarted: { skipped: true } })!.text).toBe('Updated X, but its setup failed, so it is still running the old version (run setup again under Installed)');
    expect(updateWarning('X', { project: 'p', restarted: { ok: false, error: 'boom' } })!.text).toBe('Updated X, but restarting it failed: boom');
  });

  it('a failed postClone after a good clone is a warning', () => {
    expect(hookWarning('X', 'Installed', { ran: true, ok: false, tail: 'oops' })).toEqual({ text: 'Installed X, but its setup failed (run setup again under Installed)', tail: 'oops' });
    expect(hookWarning('X', 'Installed', { ran: false })).toBeNull();
  });
});

describe('plugin setup', () => {
  const setup = (over: Partial<PluginSetup>): PluginSetup => ({ entryId: 'b', hook: 'postPull', command: 'make', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', code: 2, tail: 't', ...over });
  const at = (iso: string) => new Date(iso).toLocaleString();

  it('setupLine words each unfinished or failed state, and nothing for ok', () => {
    expect(setupLine(setup({}))).toBe(`Setup failed: make exited with code 2 · ${at('2026-01-01T00:01:00.000Z')}`);
    expect(setupLine(setup({ state: 'interrupted' }))).toBe(`Setup did not finish: cc stopped while make was running · started ${at('2026-01-01T00:00:00.000Z')}`);
    expect(setupLine(setup({ state: 'running' }))).toBe(`Setup is running: make · started ${at('2026-01-01T00:00:00.000Z')}`);
    expect(setupLine(setup({ state: 'ok' }))).toBeNull();
  });

  const entry = (id: string, over: Partial<LibraryEntry> = {}): LibraryEntry => ({ id, name: id, repo: 'r', installed: true, installedAs: 'p', postPull: 'make', ...over });
  const row = (over: Partial<PluginRow>): PluginRow => ({ id: 'x', name: 'x', project: 'p', state: 'ready', ...over });

  it('setupEntry prefers the recorded entry, falls back to another of the project, else none', () => {
    const library = [entry('a'), entry('b'), entry('c', { installedAs: 'q' })];
    expect(setupEntry(row({ setup: setup({}) }), library)!.id).toBe('b');
    expect(setupEntry(row({ setup: setup({ entryId: 'gone' }) }), library)!.id).toBe('a');
    expect(setupEntry(row({ project: 'z', setup: setup({}) }), library)).toBeNull();
    expect(setupEntry(row({ setup: setup({}) }), [entry('b', { postPull: undefined })])).toBeNull();
    expect(setupEntry(row({ setup: setup({}) }), null)).toBeNull();
  });

  it('rowEntry finds the entry installed as the row\'s project, with or without a setup command, else none', () => {
    const plain = entry('plain', { postClone: undefined, postPull: undefined });
    expect(rowEntry(row({ setup: null }), [entry('other', { installedAs: 'q' }), plain])!.id).toBe('plain');
    expect(rowEntry(row({ setup: setup({}) }), [entry('a'), entry('b')])!.id).toBe('b');
    expect(rowEntry(row({ project: 'z' }), [plain, entry('z', { installed: false, installedAs: null })])).toBeNull();
    expect(rowEntry(row({}), null)).toBeNull();
  });

  it('a stale running row with incomplete setup is skipped by Restart all, not restartable', () => {
    const stale = (id: string, s: PluginSetup | null) => row({ id, state: 'ready', stale: true, enabled: true, hasBackend: true, setup: s });
    const rows = [stale('ok', setup({ state: 'ok' })), stale('none', null), stale('failed', setup({})), stale('interrupted', setup({ state: 'interrupted' })), stale('running', setup({ state: 'running' }))];
    expect(restartableRows(rows).map((r) => r.id)).toEqual(['ok', 'none']);
    expect(restartSkippedRows(rows).map((r) => r.id)).toEqual(['failed', 'interrupted', 'running']);
  });

  it('setupWarning: a failed command, a failed restart, and nothing when both passed', () => {
    const result = (ok: boolean, restarted: { ok: boolean; error?: string } | null) => ({ project: 'p', setup: { ran: true, ok, tail: 't' }, restarted });
    expect(setupWarning('X', result(false, null))).toEqual({ text: 'Setup of X failed', tail: 't' });
    expect(setupWarning('X', result(true, { ok: false, error: 'e' }))).toEqual({ text: 'Setup of X finished, but restarting it failed: e' });
    expect(setupWarning('X', result(true, { ok: true }))).toBeNull();
    expect(setupWarning('X', result(true, null))).toBeNull();
  });
});

describe('conductor playbook prefs', () => {
  const base = { defaultPlaybookFallback: 'relay', playbooks: [{ id: 'solo', name: 'Solo' }, { id: 'kb', name: 'Kanban', plugin: 'code-kanban' }] };

  it('lists Unset, None and one row per playbook, labelling plugin playbooks, and preselects the stored choice', () => {
    const o = playbookOptions({ ...base, defaultPlaybook: { mode: 'playbook', id: 'solo' } });
    expect(o.opts.map((x) => x.value)).toEqual(['unset', 'none', 'playbook:solo', 'playbook:kb']);
    expect(o.opts[0].label).toBe('Unset (uses relay)');
    expect(o.opts[3].label).toBe('kb — Kanban (plugin code-kanban)');
    expect(o.value).toBe('playbook:solo');
    expect(playbookOptions({ ...base, defaultPlaybook: { mode: 'none' } }).value).toBe('none');
    expect(playbookOptions(base).value).toBe('unset');
  });

  it('a stored choice that is not loaded renders disabled with its reason; rejected definitions are surfaced', () => {
    const o = playbookOptions({ ...base, defaultPlaybook: { mode: 'playbook', id: 'gone' }, defaultPlaybookMissing: { id: 'gone', reason: 'gone is not loaded' }, playbookErrors: [{ id: 'bad', message: 'no stages' }] });
    expect(o.opts.at(-1)).toEqual({ value: 'playbook:gone', label: 'gone — not loaded', disabled: true });
    expect(o.notes).toBe('gone is not loaded 1 playbook(s) could not be loaded: bad: no stages');
  });

  it('the local-only codes read as the parts that stop working, and an unknown code shows as it is', () => {
    expect(localOnlyParts(['PLUGIN_BACKEND_LOCAL_ONLY', 'PLUGIN_DIR_LOCAL_ONLY', 'RUN_CODE_LOCAL_ONLY', 'NEW_LOCAL_ONLY']))
      .toEqual(['its app and tools', 'its skills', 'its run_code functions', 'NEW_LOCAL_ONLY']);
  });

  it('enforcement levels carry explanatory labels', () => {
    expect(ENFORCEMENT_LABELS.enforce).toMatch(/refuse/);
    expect(ENFORCEMENT_LABELS.warn).toMatch(/log them/);
  });
});

describe('account / about / archived', () => {
  it('a signed-in subscription shows identity and plan, skipping missing fields', () => {
    expect(describeAuth({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b.c', orgName: null, subscriptionType: 'max' }))
      .toEqual({ head: 'Signed in', details: ['a@b.c', 'Max plan', 'Claude subscription'], apiKeyNote: false });
    expect(describeAuth({ loggedIn: false }).head).toBe('Not signed in');
    expect(describeAuth({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }))
      .toEqual({ head: 'Using an API key', details: ['ANTHROPIC_API_KEY'], apiKeyNote: true });
  });

  it('self-update offers Update only when a fast-forward is available', () => {
    expect(describeUpdate({ version: '1.0', canCheck: false })).toEqual({ text: "v1.0 · can't check for updates (this copy doesn't follow a remote branch)", canUpdate: false });
    expect(describeUpdate({ version: '1.0', canCheck: true, diverged: true, ahead: 1, behind: 2, upstream: 'origin/main' }).canUpdate).toBe(false);
    expect(describeUpdate({ version: '1.0', canCheck: true, updateAvailable: true, behind: 3, upstream: 'origin/main' }))
      .toEqual({ text: 'v1.0 · update available (3 commits behind origin/main)', canUpdate: true });
    expect(describeUpdate({ version: '1.0', canCheck: true }).text).toBe('v1.0 · up to date');
  });

  it('archived conductor sessions sort first; URLs address worktree sessions under their worktree', () => {
    expect(orderGroups([{ project: 'a', sessions: [] }, { project: '.conduct', sessions: [] }]).map((g) => g.project)).toEqual(['.conduct', 'a']);
    expect(archivedSessionUrl('p', 'w t', 's', '/restore')).toBe('/api/projects/p/worktrees/w%20t/sessions/s/restore');
    expect(archivedSessionUrl('p', null, 's', '')).toBe('/api/projects/p/sessions/s');
  });

  it('Systems and Voice are dropped where the platform lacks them', () => {
    expect(visibleSections({ remoteSystems: false, voice: false }).map((s) => s.id)).not.toContain('systems');
    expect(visibleSections({ remoteSystems: false, voice: false }).map((s) => s.id)).not.toContain('voice');
    expect(visibleSections({ remoteSystems: true, voice: true }).map((s) => s.id)).toEqual(
      ['models', 'conventions', 'plugins', 'backends', 'systems', 'servers', 'account', 'voice', 'archived', 'about']);
  });
});

describe('exitSummary', () => {
  const base = { pid: 1, startedAt: '2026-01-01T00:00:00.000Z', at: '2026-01-01T00:05:00.000Z', how: 'exit' as const, code: null, signal: null, stopRequested: false, lastAliveAt: null };

  it('names the exit code, or the signal, of an exit cc observed', () => {
    expect(exitSummary({ ...base, code: 3 })).toMatch(/code 3/);
    expect(exitSummary({ ...base, signal: 'SIGKILL' })).toMatch(/SIGKILL/);
  });

  it('says when cc asked for the exit', () => {
    expect(exitSummary({ ...base, signal: 'SIGTERM', stopRequested: true })).toMatch(/stop/i);
    expect(exitSummary({ ...base, code: 1 })).not.toMatch(/stop/i);
  });

  it('admits that a backend found gone has an unknown reason', () => {
    const s = exitSummary({ ...base, how: 'gone' });
    expect(s).toMatch(/unknown/i);
    expect(s).not.toMatch(/code/);
  });

  it('says a stopped adopted backend was stopped by cc', () => {
    expect(exitSummary({ ...base, how: 'stopped', stopRequested: true })).toMatch(/stopped/i);
  });
});

describe('library filter logic', () => {
  const E = (over: Partial<LibraryEntry>): LibraryEntry => ({ id: 'e', name: 'E', repo: 'r', installed: false, installedAs: null, updateAvailable: false, ...over });

  // The text filter's fields and normalization.
  it('matchesLibraryQuery matches name, description and id, ignores case and surrounding space, and an empty query matches all', () => {
    const e = E({ id: 'code-share', name: 'Shared Snippets', description: 'Paste bin for code' });
    expect(matchesLibraryQuery(e, 'snippets')).toBe(true);
    expect(matchesLibraryQuery(e, 'PASTE')).toBe(true);
    expect(matchesLibraryQuery(e, '  code-sh  ')).toBe(true);
    expect(matchesLibraryQuery(e, 'nothing')).toBe(false);
    expect(matchesLibraryQuery(e, '')).toBe(true);
    expect(matchesLibraryQuery(e, '   ')).toBe(true);
    expect(matchesLibraryQuery(E({ id: 'x', name: 'X' }), 'x')).toBe(true);
    expect(matchesLibraryQuery(E({ id: 'x', name: 'X' }), 'desc')).toBe(false);
  });

  // The agreed hidden set: only installed entries that are up to date and not the busy one.
  it('libraryEntryShown hides only up-to-date installed entries, unless the toggle is on or the entry is busy', () => {
    const fresh = E({ id: 'a' });
    const current = E({ id: 'b', installed: true });
    const behind = E({ id: 'c', installed: true, updateAvailable: true });
    expect([fresh, current, behind].map((e) => libraryEntryShown(e, false, null))).toEqual([true, false, true]);
    expect([fresh, current, behind].map((e) => libraryEntryShown(e, true, null))).toEqual([true, true, true]);
    expect(libraryEntryShown(current, false, 'b')).toBe(true);
    expect(libraryEntryShown(current, false, 'other')).toBe(false);
  });

  it('visibleLibrary applies the query and the installed rule together, in list order', () => {
    const list = [E({ id: 'a', name: 'Alpha' }), E({ id: 'b', name: 'Beta', installed: true }), E({ id: 'c', name: 'Alpine', installed: true, updateAvailable: true })];
    expect(visibleLibrary(list, { query: '', showInstalled: false }, null).map((e) => e.id)).toEqual(['a', 'c']);
    expect(visibleLibrary(list, { query: 'al', showInstalled: true }, null).map((e) => e.id)).toEqual(['a', 'c']);
    expect(visibleLibrary(list, { query: 'beta', showInstalled: false }, null)).toEqual([]);
    expect(visibleLibrary(list, { query: 'beta', showInstalled: false }, 'b').map((e) => e.id)).toEqual(['b']);
    expect(visibleLibrary(null, { query: '', showInstalled: true }, null)).toEqual([]);
  });

  // Truthful status wording: starts with the total, and names the filter only while it hides something.
  it('libraryLine starts with the total, names the installed count, and adds "showing X of N" only when X < N', () => {
    const list = [E({ id: 'a' }), E({ id: 'b', installed: true }), E({ id: 'c', installed: true })];
    expect(libraryLine(list, 3)).toBe('3 in library · 2 installed');
    expect(libraryLine(list, 1)).toBe('3 in library · 2 installed · showing 1 of 3');
    expect(libraryLine(list, 0)).toMatch(/showing 0 of 3$/);
  });

  it('matchesInstalledQuery matches name and id, ignores case and surrounding space; an empty query matches all', () => {
    const r = (id: string, name: string): PluginRow => ({ id, name, project: 'other', state: 'stopped', enabled: true, hasBackend: true, localOnly: [] });
    const w = r('tool-x', 'Widget');
    expect(matchesInstalledQuery(w, 'WID')).toBe(true);
    expect(matchesInstalledQuery(w, '  tool-x  ')).toBe(true);
    expect(matchesInstalledQuery(w, 'nothing')).toBe(false);
    expect(matchesInstalledQuery(w, 'other')).toBe(false); // project is not searched
    expect(matchesInstalledQuery(w, '')).toBe(true);
    expect(matchesInstalledQuery(w, '   ')).toBe(true);
    expect(visibleRows([r('a', 'Alpha x'), r('b', 'Beta'), r('c-x', 'Gamma')], 'x').map((x) => x.id)).toEqual(['a', 'c-x']);
    expect(visibleRows(null, '')).toEqual([]);
  });

  it("withShowing adds 'showing X of N' only when X < N", () => {
    expect(withShowing('3 plugins', 3, 3)).toBe('3 plugins');
    expect(withShowing('3 plugins', 1, 3)).toBe('3 plugins · showing 1 of 3');
  });

  it('availableCount counts the entries not yet installed', () => {
    expect(availableCount([E({ id: 'a' }), E({ id: 'b', installed: true }), E({ id: 'c' })])).toBe(2);
    expect(availableCount([])).toBe(0);
  });
});

describe('info pages', () => {
  const images = ['plain.png', 'shot.light.png', 'shot.dark.png', 'day.light.webp', 'night.dark.png', 'a b.png', 'v1.2.png'];

  it.each([
    ['images/plain.png', 'plain.png', 'plain.png'],
    ['./images/plain.png', 'plain.png', 'plain.png'],
    // Either half of a pair gives the current theme's.
    ['images/shot.light.png', 'shot.light.png', 'shot.dark.png'],
    ['images/shot.dark.png', 'shot.light.png', 'shot.dark.png'],
    // With no partner, the linked file shows in both themes.
    ['images/day.light.webp', 'day.light.webp', 'day.light.webp'],
    ['images/night.dark.png', 'night.dark.png', 'night.dark.png'],
    ['images/a%20b.png', 'a b.png', 'a b.png'],
    ['images/v1.2.png', 'v1.2.png', 'v1.2.png'],
  ])('%s shows %s in light and %s in dark', (src, light, dark) => {
    expect(infoImageName(src, images, 'light')).toBe(light);
    expect(infoImageName(src, images, 'dark')).toBe(dark);
  });

  it.each([
    'images/missing.png', 'plain.png', '/images/plain.png', '../images/plain.png', 'images/../images/plain.png', 'images/', 'images/%zz.png',
    'https://example.test/images/plain.png', '//example.test/images/plain.png', 'data:image/png;base64,AA', 'file:///images/plain.png', 'images/plain.png?x=1',
  ])('%s is no image of the page', (src) => {
    expect(infoImageName(src, images, 'light')).toBeNull();
  });

  it('only a web repo gets a link', () => {
    expect(repoHref('https://example.test/x')).toBe('https://example.test/x');
    expect(repoHref('http://example.test/x')).toBe('http://example.test/x');
    for (const repo of ['file:///srv/x.git', 'catalog:x.bundle', 'git://example.test/x']) expect(repoHref(repo)).toBeNull();
  });
});
