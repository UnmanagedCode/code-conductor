import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { bootServer, api, waitFor, registerLocalProject} from './helpers.mjs';
import { FAKE_PLUGIN_DIR } from './plugin-helpers.mjs';
import { pidAlive } from '../src/plugins/ports.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { mkdtemp } from './tmpRegistry.mjs';

const run = promisify(execFile);
async function git(cwd, ...args) { await run('git', ['-C', cwd, ...args]); }

async function setup() {
  const boot = await bootServer();
  const dir = path.join(boot.projectsRoot, 'fakeplug');
  await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
  await registerLocalProject('fakeplug', dir);
  return boot;
}

test('GET /api/plugins lists the discovered catalog', async () => {
  const boot = await setup();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins');
    assert.equal(r.status, 200);
    const row = r.body.rows.find(p => p.id === 'fake-plugin');
    assert.ok(row, 'fixture plugin discovered');
    assert.equal(row.state, 'discovered');
    assert.equal(row.enabled, false);
    assert.equal(row.hasFrontend, true);
    assert.equal(row.hasMcp, true);
    assert.equal(row.navLabel, 'Fake');
    assert.deepEqual(row.activeVersion, { type: 'main' });
  } finally { await boot.close(); }
});

async function writeFakeManifest(boot, menuItems) {
  const file = path.join(boot.projectsRoot, 'fakeplug', 'conductor.plugin.json');
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...manifest, menuItems }));
}

test("GET /api/plugins carries a plugin's menuItems", async () => {
  const boot = await setup();
  try {
    const menuItems = [{ label: 'Board', scope: 'project', path: '/board' }, { label: 'Diff', scope: 'worktree', path: '/diff' }];
    await writeFakeManifest(boot, menuItems);
    const r = await api(boot.baseUrl, 'GET', '/api/plugins');
    assert.deepEqual(r.body.rows.find(p => p.id === 'fake-plugin')?.menuItems, menuItems);
  } finally { await boot.close(); }
});

test('a malformed menuItems entry lists the plugin invalid with the error', async () => {
  const boot = await setup();
  try {
    await writeFakeManifest(boot, [{ label: 'Board', scope: 'project', path: '/../x' }]);
    const r = await api(boot.baseUrl, 'GET', '/api/plugins');
    const row = r.body.rows.find(p => p.project === 'fakeplug');
    assert.equal(row?.state, 'invalid');
    assert.ok(row.errors.some(e => /menuItems\[0\]\.path/.test(e)), JSON.stringify(row.errors));
  } finally { await boot.close(); }
});

test('enable → start → status → stop → disable round-trip', async () => {
  const boot = await setup();
  try {
    const en = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    assert.equal(en.status, 200);
    assert.equal(en.body.state, 'stopped');
    assert.equal(en.body.enabled, true);

    // Enable auto-assigned the unassigned plugin project to CC-Dev.
    const projects = await api(boot.baseUrl, 'GET', '/api/projects');
    assert.equal(projects.body.find(p => p.name === 'fakeplug')?.workspace, 'CC-Dev');

    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    assert.equal(st.status, 200);
    assert.equal(st.body.state, 'ready');
    assert.ok(st.body.port);
    assert.ok(st.body.pid);

    const status = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/status');
    assert.equal(status.body.state, 'ready');

    const pid = st.body.pid;
    const stop = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/stop');
    assert.equal(stop.body.state, 'stopped');
    await waitFor(() => !pidAlive(pid));

    const dis = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/disable');
    assert.equal(dis.body.state, 'disabled');
    assert.equal(dis.body.enabled, false);
  } finally { await boot.close(); }
});

test('restart: 409 while not running; picks up a new commit and clears stale', async () => {
  const boot = await setup();
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await git(dir, 'init', '-q');
    await git(dir, 'config', 'user.email', 'test@test');
    await git(dir, 'config', 'user.name', 'test');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', 'initial');

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const notRunning = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/restart');
    assert.equal(notRunning.status, 409);

    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    assert.equal(st.body.stale, false);
    const pid = st.body.pid;

    await fs.writeFile(path.join(dir, 'extra.txt'), 'change');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', 'second');

    const staleRow = (await api(boot.baseUrl, 'GET', '/api/plugins')).body.rows.find(p => p.id === 'fake-plugin');
    assert.equal(staleRow.stale, true);

    const restarted = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/restart');
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.state, 'ready');
    assert.notEqual(restarted.body.pid, pid);
    assert.equal(restarted.body.stale, false);
    await waitFor(() => !pidAlive(pid));
  } finally { await boot.close(); }
});

test('status live-probe reports a killed child as crashed with tail exposed', async () => {
  const boot = await setup();
  try {
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    process.kill(-st.body.pid, 'SIGKILL');
    await waitFor(() => !pidAlive(st.body.pid));
    const status = await waitFor(async () => {
      const s = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/status');
      return s.body.state === 'crashed' ? s : false;
    });
    assert.equal(status.body.state, 'crashed');
  } finally { await boot.close(); }
});

test('rescan picks up a manifest added after boot', async () => {
  const boot = await setup();
  try {
    // Prime discovery, then add a second plugin.
    await api(boot.baseUrl, 'GET', '/api/plugins');
    const dir = path.join(boot.projectsRoot, 'second');
    await registerLocalProject('second', dir);
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'second', name: 'Second', version: '1', pluginApi: 1,
    }));
    const re = await api(boot.baseUrl, 'POST', '/api/plugins/rescan');
    assert.equal(re.status, 200);
    assert.ok(re.body.find(p => p.id === 'second'));
  } finally { await boot.close(); }
});

test('error shapes: unknown 404, invalid manifest 409, disabled start 409', async () => {
  const boot = await setup();
  try {
    const bad = path.join(boot.projectsRoot, 'badplug');
    await registerLocalProject('badplug', bad);
    await fs.writeFile(path.join(bad, 'conductor.plugin.json'), JSON.stringify({ id: 'badplug', pluginApi: 1 }));

    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/ghost/enable')).status, 404);
    assert.equal((await api(boot.baseUrl, 'GET', '/api/plugins/ghost/status')).status, 404);
    const inv = await api(boot.baseUrl, 'POST', '/api/plugins/badplug/enable');
    assert.equal(inv.status, 409);
    assert.match(inv.body.error, /invalid/);
    const notEnabled = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    assert.equal(notEnabled.status, 409);
    const listed = await api(boot.baseUrl, 'GET', '/api/plugins');
    assert.equal(listed.body.rows.find(p => p.project === 'badplug')?.state, 'invalid');
  } finally { await boot.close(); }
});

// POST /api/plugins/:id/autostart is the Settings switch's wire: it persists the
// flag the next GET /api/plugins reports, starts nothing, and carries the
// registry's refusals as their HTTP statuses.
test('POST /api/plugins/:id/autostart persists the flag on the row, starts nothing; non-boolean 400, not enabled 409', async () => {
  const boot = await setup();
  try {
    const before = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/autostart', { autoStart: true });
    assert.equal(before.status, 409, 'a plugin that is not enabled cannot take the flag');

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const on = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/autostart', { autoStart: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.autoStart, true);
    assert.equal(on.body.state, 'stopped', 'saving the flag starts nothing');

    const listed = await api(boot.baseUrl, 'GET', '/api/plugins');
    assert.equal(listed.body.rows.find(p => p.id === 'fake-plugin').autoStart, true);

    const bad = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/autostart', { autoStart: 'yes' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /'autoStart' must be a boolean/);

    const off = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/autostart', { autoStart: false });
    assert.equal(off.body.autoStart, false);
  } finally { await boot.close(); }
});

// The wire half of the corrupt-registry surfacing: a notices() accessor nobody
// wires into the route would leave the user just as uninformed as the old
// console.warn did.
test('GET /api/plugins reports a corrupt registry as a notice', async () => {
  const boot = await setup();
  try {
    // Seeded before the first request, which is what triggers ensureInit.
    const registryFile = path.join(orchStoreRoot(), 'plugins', 'registry.json');
    await fs.mkdir(path.dirname(registryFile), { recursive: true });
    await fs.writeFile(registryFile, '{ not json');

    const r = await api(boot.baseUrl, 'GET', '/api/plugins');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.rows), 'the catalog still serves — never fatal');
    assert.equal(r.body.notices.length, 1);
    assert.equal(r.body.notices[0].file, 'registry.json');
    assert.match(r.body.notices[0].backup, /registry\.json\.corrupt$/);
  } finally { await boot.close(); }
});

// The wire half of the library-skip surfacing.
test('GET /api/plugins/library reports a malformed drop-in in skipped', async () => {
  const boot = await bootServer();
  try {
    const libDir = path.join(orchStoreRoot(), 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'broken.json'), '{ not json');

    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    assert.equal(r.status, 200);
    assert.ok(r.body.entries.length > 0, 'the built-in entries still serve');
    assert.equal(r.body.skipped.length, 1);
    assert.equal(r.body.skipped[0].file, 'broken.json');
    assert.equal(r.body.skipped[0].dir, libDir);
    assert.ok(r.body.skipped[0].reason.length > 0);
  } finally { await boot.close(); }
});

test('GET /api/plugins/library lists the default code-share entry, unmarked installed', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    assert.equal(r.status, 200);
    const row = r.body.entries.find(e => e.id === 'code-share');
    assert.ok(row, 'default entry present');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-share');
    assert.equal(row.installed, false);
  } finally { await boot.close(); }
});

test('GET /api/plugins/library also lists the code-playwright default entry with its postClone/postPull command', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-playwright');
    assert.ok(row, 'default entry present');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-playwright');
    assert.equal(row.postClone, 'bash install.sh');
    assert.equal(row.postPull, 'bash install.sh');
  } finally { await boot.close(); }
});

test('GET /api/plugins/library also lists the code-terminal default entry with its npm postClone/postPull', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-terminal');
    assert.ok(row, 'default entry present');
    assert.equal(row.name, 'Code Terminal');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-terminal');
    assert.equal(row.postClone, 'npm install');
    assert.equal(row.postPull, 'npm install');
  } finally { await boot.close(); }
});

test('GET /api/plugins/library also lists the code-browser default entry with its npm postClone/postPull', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-browser');
    assert.ok(row, 'default entry present');
    assert.equal(row.name, 'Code Browser');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-browser');
    assert.equal(row.postClone, 'npm install');
    assert.equal(row.postPull, 'npm install');
  } finally { await boot.close(); }
});

test('GET /api/plugins/library also lists the code-artifact default entry with its npm postClone/postPull', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-artifact');
    assert.ok(row, 'default entry present');
    assert.equal(row.name, 'Code Artifact');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-artifact');
    assert.equal(row.postClone, 'npm install');
    assert.equal(row.postPull, 'npm install');
  } finally { await boot.close(); }
});

test('GET /api/plugins/library also lists the code-skill default entry with its npm postClone/postPull', async () => {
  const boot = await bootServer();
  try {
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-skill');
    assert.ok(row, 'default entry present');
    assert.equal(row.name, 'Code Skill');
    assert.equal(row.repo, 'https://github.com/UnmanagedCode/code-skill');
    assert.equal(row.postClone, 'npm install');
    assert.equal(row.postPull, 'npm install');
  } finally { await boot.close(); }
});

test('POST /api/plugins/library/:id/update — unknown id 404, not-installed 404', async () => {
  const boot = await bootServer();
  try {
    const ghost = await api(boot.baseUrl, 'POST', '/api/plugins/library/ghost/update');
    assert.equal(ghost.status, 404);

    const notInstalled = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-share/update');
    assert.equal(notInstalled.status, 404);
    assert.match(notInstalled.body.error, /not installed/);
  } finally { await boot.close(); }
});

test('GET /api/plugins/library marks an entry installed once its project is registered', async () => {
  const boot = await bootServer();
  try {
    await registerLocalProject('code-share', path.join(boot.projectsRoot, '.plugins', 'code-share'));
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/library');
    const row = r.body.entries.find(e => e.id === 'code-share');
    assert.equal(row.installed, true);
    assert.equal(row.installedAs, 'code-share');
  } finally { await boot.close(); }
});

test('POST /api/plugins/library/:id/install — unknown id 404, already-installed 409', async () => {
  const boot = await bootServer();
  try {
    const ghost = await api(boot.baseUrl, 'POST', '/api/plugins/library/ghost/install');
    assert.equal(ghost.status, 404);

    await registerLocalProject('code-share', path.join(boot.projectsRoot, '.plugins', 'code-share'));
    const taken = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-share/install');
    assert.equal(taken.status, 409);
    assert.match(taken.body.error, /already installed/);
  } finally { await boot.close(); }
});

test('POST /api/plugins/library/:id/install — disallowed repo URL scheme rejects with 400 before any clone', async () => {
  const boot = await bootServer();
  try {
    const libDir = path.join(boot.projectsRoot, '.code-conductor', 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'sketchy.json'), JSON.stringify({
      id: 'sketchy', name: 'Sketchy', repo: 'ftp://example.com/org/sketchy',
    }));
    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/sketchy/install');
    assert.equal(r.status, 400);
    await assert.rejects(fs.stat(path.join(boot.projectsRoot, 'sketchy')), { code: 'ENOENT' });
  } finally { await boot.close(); }
});

// api()'s JSON.parse(text) can't parse multi-line NDJSON, so it falls back
// to the raw string — split + parse each line ourselves to inspect the
// chunk/result event stream the install/update routes now emit.
function parseNdjson(body) {
  return body.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('POST /api/plugins/library/:id/install — streams NDJSON chunks, terminal ok:false on clone failure', async () => {
  const boot = await bootServer();
  try {
    const libDir = path.join(boot.projectsRoot, '.code-conductor', 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    // A scheme-valid but unreachable URL (nothing listens on 127.0.0.1:1) —
    // git fails fast with connection-refused rather than a DNS timeout.
    await fs.writeFile(path.join(libDir, 'unreachable.json'), JSON.stringify({
      id: 'unreachable', name: 'Unreachable', repo: 'http://127.0.0.1:1/nowhere/repo.git',
    }));

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/unreachable/install');
    assert.equal(r.status, 200, 'validation passed — response is already streaming, not a 502');
    const lines = parseNdjson(r.body);
    assert.ok(lines.some(l => l.type === 'chunk'), 'clone output streamed as chunk events');
    const result = lines.find(l => l.type === 'result');
    assert.ok(result, 'terminal result event present');
    assert.equal(result.ok, false);
    assert.ok(result.tail, 'failure carries a stderr/stdout tail');
    await assert.rejects(fs.stat(path.join(boot.projectsRoot, 'repo')), { code: 'ENOENT' }, 'partial clone cleaned up');
  } finally { await boot.close(); }
});

test('POST /api/plugins/library/:id/update — streams NDJSON chunks, terminal ok:true, and actually fast-forwards', async () => {
  const boot = await bootServer();
  const remoteDir = await mkdtemp('lib-remote-');
  const seedDir = await mkdtemp('lib-seed-');
  try {
    await git(remoteDir, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v1');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'remote', 'add', 'origin', remoteDir);
    await git(seedDir, 'push', '-q', 'origin', 'main');

    await git(boot.projectsRoot, 'clone', '-q', remoteDir, 'code-x');
    await registerLocalProject('code-x', path.join(boot.projectsRoot, 'code-x'));

    // A new commit lands upstream after the install-time clone.
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v2');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v2');
    await git(seedDir, 'push', '-q', 'origin', 'main');

    const libDir = path.join(boot.projectsRoot, '.code-conductor', 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'code-x.json'), JSON.stringify({
      id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x',
    }));

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-x/update');
    assert.equal(r.status, 200);
    const lines = parseNdjson(r.body);
    assert.ok(lines.some(l => l.type === 'chunk'), 'pull output streamed as chunk events');
    const result = lines.find(l => l.type === 'result');
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.result.name, 'code-x');

    const content = await fs.readFile(path.join(boot.projectsRoot, 'code-x', 'file.txt'), 'utf8');
    assert.equal(content, 'v2', 'pull actually fast-forwarded');
  } finally {
    await boot.close();
    await fs.rm(remoteDir, { recursive: true, force: true });
    await fs.rm(seedDir, { recursive: true, force: true });
  }
});

// End-to-end wiring: a real contributions-only plugin, enabled via the host,
// must surface through server.ts's provider hookup on the project-conventions
// REST endpoint (the path the new-project dialog fetches), carrying the scaffold
// facet, and create_project must return the composed scaffold directive.
test('contributions-only plugin (convention w/ scaffold facet) flows through to /api/settings/conventions/project', async () => {
  const boot = await bootServer();
  try {
    const dir = path.join(boot.projectsRoot, 'convplug');
    await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
    await registerLocalProject('convplug', dir); // brings conventions/sample.md + scaffolds/sample.md
    // One convention carrying BOTH facets (fragment file + scaffold file) —
    // mirrors code-playwright's post-migration shape.
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'conv-plugin', name: 'Conv Plugin', version: '1.0.0', pluginApi: 1,
      conventions: [{ slug: 'vis-check', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project', scaffold: { file: 'scaffolds/sample.md' } }],
    }));

    // Before enable: not offered.
    let conv = await api(boot.baseUrl, 'GET', '/api/settings/conventions/project');
    assert.ok(!conv.body.conventions.some(r => r.slug === 'conv-plugin/vis-check'));

    await boot.pluginHost.enable('conv-plugin');
    // Row: backendless, contribution metadata present with hasScaffold; no
    // separate scaffolds array.
    const row = (await api(boot.baseUrl, 'GET', '/api/plugins')).body.rows.find(p => p.id === 'conv-plugin');
    assert.equal(row.hasBackend, false);
    assert.equal(row.state, 'enabled');
    assert.deepEqual(row.conventions, [{ slug: 'conv-plugin/vis-check', name: 'Visual check', description: 'verify UX', hasScaffold: true }]);
    assert.equal(row.scaffolds, undefined);

    // After enable: convention merged (namespaced, plugin-tagged, carries scaffold text).
    conv = await api(boot.baseUrl, 'GET', '/api/settings/conventions/project');
    const g = conv.body.conventions.find(r => r.slug === 'conv-plugin/vis-check');
    assert.ok(g, 'plugin convention in the catalog');
    assert.equal(g.plugin, 'conv-plugin');
    assert.equal(g.builtin, false);
    assert.match(g.scaffold, /harness wrapper/);

    // Create a project selecting it: convention body lands in CONVENTIONS.md;
    // scaffold directive is RETURNED (never persisted).
    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'usesconv', conventions: ['conv-plugin/vis-check'] });
    assert.equal(created.status, 201);
    assert.match(created.body.scaffold, /Project "usesconv" was created with these scaffolding steps/);
    assert.match(created.body.scaffold, /harness wrapper/);
    const conventionsMd = await fs.readFile(path.join(boot.projectsRoot, 'usesconv', 'CONVENTIONS.md'), 'utf8');
    assert.match(conventionsMd, /Visual UX verification/);
    // Scaffold is NOT persisted to the project record — which now always
    // exists, because the record IS the registration.
    const rec = JSON.parse(await fs.readFile(
      path.join(boot.projectsRoot, '.code-conductor', 'projects', 'usesconv', 'project.json'), 'utf8'));
    assert.deepEqual(Object.keys(rec), ['location']);

    // Disable → convention drops from the catalog; the committed CONVENTIONS.md
    // survives because this is the direct host call, which runs no fan-out (the
    // HTTP disable route does — pinned by the next test).
    await boot.pluginHost.disable('conv-plugin');
    conv = await api(boot.baseUrl, 'GET', '/api/settings/conventions/project');
    assert.ok(!conv.body.conventions.some(r => r.slug === 'conv-plugin/vis-check'));
    const still = await fs.readFile(path.join(boot.projectsRoot, 'usesconv', 'CONVENTIONS.md'), 'utf8');
    assert.match(still, /Visual UX verification/, 'committed convention body survives disable');
  } finally { await boot.close(); }
});

test('enable/disable a project-convention plugin fans out to referencing projects', async () => {
  const boot = await bootServer();
  try {
    const dir = path.join(boot.projectsRoot, 'projconvplug');
    await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true }); // brings conventions/sample.md
    await registerLocalProject('projconvplug', dir);
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'projconv', name: 'Proj Conv', version: '1.0.0', pluginApi: 1,
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project' }],
    }));

    // Enable via the HTTP route, then a project selects the plugin convention.
    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/projconv/enable')).status, 200);
    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj', conventions: ['projconv/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /Visual UX verification/);

    // Mangle the body (marker intact) to prove the fan-out actually rewrites.
    await fs.writeFile(target, '<!-- cc:conventions projconv/vis -->\n\nSTALE BODY\n');

    // Disable → fan-out runs; the marker's only slug is now unresolvable (a
    // clean disable, not a degraded catalog), so it is demoted to the note and
    // KEPT in the marker, while the workspace block still refreshes.
    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/projconv/disable')).status, 200);
    const disabled = await fs.readFile(target, 'utf8');
    assert.equal(disabled.split('\n', 1)[0], '<!-- cc:conventions projconv/vis -->', 'the slug survives in the marker');
    assert.match(disabled, /> Convention unavailable: `projconv\/vis`\./);
    assert.match(disabled, /# Workspace conventions/);
    assert.doesNotMatch(disabled, /STALE BODY/);

    // Re-enable → fan-out re-resolves the slug ⇒ CONVENTIONS.md refreshed.
    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/projconv/enable')).status, 200);
    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /Visual UX verification/, 'enable refreshed the referencing project');
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally { await boot.close(); }
});

test('restart drops the cached fragment body so /api/settings/conventions/project sees the on-disk edit', async () => {
  const boot = await setup(); // fakeplug carries FAKE_PLUGIN_DIR's server.mjs + conventions/sample.md
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'fake-plugin', name: 'Fake Plugin', version: '1.0.0', pluginApi: 1,
      backend: { start: 'node server.mjs', healthPath: '/health' },
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project' }],
    }));

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    assert.equal(st.body.state, 'ready');

    let conv = await api(boot.baseUrl, 'GET', '/api/settings/conventions/project');
    let g = conv.body.conventions.find(r => r.slug === 'fake-plugin/vis');
    assert.match(g.body, /Visual UX verification/);

    await fs.writeFile(path.join(dir, 'conventions', 'sample.md'), '## V2 body\n- new text');
    const restarted = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/restart');
    assert.equal(restarted.status, 200);

    conv = await api(boot.baseUrl, 'GET', '/api/settings/conventions/project');
    g = conv.body.conventions.find(r => r.slug === 'fake-plugin/vis');
    assert.match(g.body, /V2 body/);
    assert.doesNotMatch(g.body, /Visual UX verification/);
  } finally { await boot.close(); }
});

// A minimal git "dumb HTTP" remote: serves a bare repo's files verbatim under
// `<prefix>/...` (no CGI, no git-daemon) — git's client falls back to the
// dumb protocol against any plain static server, which is all `install()`'s
// real `git clone` needs to exercise the REAL install route end-to-end
// (validateRepoUrl only allows http:/https:/git: schemes, so a bare
// filesystem path can't stand in for `entry.repo` there). Caller must run
// `git update-server-info` in `remoteDir` after every push.
function serveGitDumbHttp(remoteDir, prefix) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (!u.pathname.startsWith(`${prefix}/`)) { res.writeHead(404); res.end(); return; }
      const filePath = path.join(remoteDir, u.pathname.slice(prefix.length + 1));
      fs.readFile(filePath)
        .then((data) => { res.writeHead(200); res.end(data); })
        .catch(() => { res.writeHead(404); res.end(); });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Shared git scaffolding for the library-update tests below: a bare "remote",
// a "seed" working copy that pushes to it, and a project directory cloned
// from the remote into boot.projectsRoot (mirrors the existing update() NDJSON
// test above). `manifestExtra` is merged into the fixture's conductor.plugin.json.
async function seedLibraryGitProject({ projectsRoot, projectName, manifestExtra = {}, withFixtureBackend = false, libraryExtra = {} }) {
  const remoteDir = await mkdtemp('lib-remote-');
  const seedDir = await mkdtemp('lib-seed-');
  await git(remoteDir, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
  if (withFixtureBackend) await fs.cp(FAKE_PLUGIN_DIR, seedDir, { recursive: true });
  await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
  await git(seedDir, 'config', 'user.email', 'test@test');
  await git(seedDir, 'config', 'user.name', 'test');
  await fs.writeFile(path.join(seedDir, 'conductor.plugin.json'), JSON.stringify({
    id: projectName, name: projectName, version: '1.0.0', pluginApi: 1, ...manifestExtra,
  }));
  await git(seedDir, 'add', '-A');
  await git(seedDir, 'commit', '-q', '-m', 'v1');
  await git(seedDir, 'remote', 'add', 'origin', remoteDir);
  await git(seedDir, 'push', '-q', 'origin', 'main');
  await git(projectsRoot, 'clone', '-q', remoteDir, projectName);
  await registerLocalProject(projectName, path.join(projectsRoot, projectName));

  const libDir = path.join(projectsRoot, '.code-conductor', 'plugins', 'library');
  await fs.mkdir(libDir, { recursive: true });
  await fs.writeFile(path.join(libDir, `${projectName}.json`), JSON.stringify({
    id: projectName, name: projectName, repo: `https://example.com/org/${projectName}`, ...libraryExtra,
  }));
  return { remoteDir, seedDir };
}

test('library update regenerates a referencing project\'s CONVENTIONS.md even when the fragment text is unchanged', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'code-x',
      manifestExtra: { conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/vis.md', scope: 'project' }] },
    });
    await fs.mkdir(path.join(scaffold.seedDir, 'conventions'), { recursive: true });
    await fs.writeFile(path.join(scaffold.seedDir, 'conventions', 'vis.md'), '## V1 body\n- old text');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'add fragment');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');
    await git(path.join(boot.projectsRoot, 'code-x'), 'pull', '-q'); // clone made before the fragment existed

    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/code-x/enable')).status, 200);
    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj', conventions: ['code-x/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /V1 body/);

    // Mangle (marker intact) — proves the fan-out actually rewrites, not that
    // it happened to already hold the right text.
    await fs.writeFile(target, '<!-- cc:conventions code-x/vis -->\n\nSTALE BODY\n');

    // Upstream commit that does NOT touch the fragment.
    await fs.writeFile(path.join(scaffold.seedDir, 'unrelated.txt'), 'noise');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'unrelated');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-x/update');
    assert.equal(r.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /V1 body/);
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('library update propagates a changed fragment body to a referencing project\'s CONVENTIONS.md', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'code-y',
      manifestExtra: { conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/vis.md', scope: 'project' }] },
    });
    await fs.mkdir(path.join(scaffold.seedDir, 'conventions'), { recursive: true });
    await fs.writeFile(path.join(scaffold.seedDir, 'conventions', 'vis.md'), '## V1 body\n- old text');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'add fragment');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');
    await git(path.join(boot.projectsRoot, 'code-y'), 'pull', '-q');

    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/code-y/enable')).status, 200);
    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj2', conventions: ['code-y/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj2', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /V1 body/);

    // Upstream commit that CHANGES the fragment.
    await fs.writeFile(path.join(scaffold.seedDir, 'conventions', 'vis.md'), '## V2 body\n- new text');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'v2');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-y/update');
    assert.equal(r.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /V2 body/);
    assert.doesNotMatch(refreshed, /V1 body/);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('library update auto-restarts a running plugin backend and clears its staleness', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'fake-lib', withFixtureBackend: true,
      manifestExtra: { backend: { start: 'node server.mjs', healthPath: '/health' } },
    });

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib/start');
    assert.equal(st.body.state, 'ready');
    const pid1 = st.body.pid;

    await fs.writeFile(path.join(scaffold.seedDir, 'extra.txt'), 'v2');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'v2');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/fake-lib/update');
    assert.equal(r.status, 200);
    const result = parseNdjson(r.body).find(l => l.type === 'result');
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.result.restarted.ok, true);
    assert.deepEqual(result.result.restarted.ids, ['fake-lib']);

    await waitFor(() => !pidAlive(pid1));
    const status = await api(boot.baseUrl, 'GET', '/api/plugins/fake-lib/status');
    assert.equal(status.body.state, 'ready');
    assert.notEqual(status.body.pid, pid1);
    assert.equal(status.body.stale, false);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('library update never auto-starts a plugin backend that was never running', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'fake-lib2', withFixtureBackend: true,
      manifestExtra: { backend: { start: 'node server.mjs', healthPath: '/health' } },
    });

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib2/enable'); // never started

    await fs.writeFile(path.join(scaffold.seedDir, 'extra.txt'), 'v2');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'v2');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/fake-lib2/update');
    assert.equal(r.status, 200);
    const result = parseNdjson(r.body).find(l => l.type === 'result');
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.result.restarted, null);

    const status = await api(boot.baseUrl, 'GET', '/api/plugins/fake-lib2/status');
    assert.equal(status.body.state, 'stopped');
    assert.equal(status.body.pid, null);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('library update skips auto-restart (not attempted, not failed) when postPull fails, leaving a running backend untouched', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'fake-lib3', withFixtureBackend: true,
      manifestExtra: { backend: { start: 'node server.mjs', healthPath: '/health' } },
      libraryExtra: { postPull: 'exit 1' }, // a broken postPull — half-built tree
    });

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib3/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib3/start');
    assert.equal(st.body.state, 'ready');
    const pid1 = st.body.pid;

    await fs.writeFile(path.join(scaffold.seedDir, 'extra.txt'), 'v2');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'v2');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/fake-lib3/update');
    assert.equal(r.status, 200);
    const result = parseNdjson(r.body).find(l => l.type === 'result');
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.result.postPull.ok, false, 'sanity: the postPull hook actually failed');
    assert.deepEqual(result.result.restarted, { skipped: 'postPull-failed' }, 'a skip, not a restart attempt');

    // The pre-update child is left running, untouched — never stopped, never replaced.
    const status = await api(boot.baseUrl, 'GET', '/api/plugins/fake-lib3/status');
    assert.equal(status.body.state, 'ready');
    assert.equal(status.body.pid, pid1);
    assert.equal(pidAlive(pid1), true);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('library update reports null (not a skip) when postPull fails and the plugin was never running', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'fake-lib4', withFixtureBackend: true,
      manifestExtra: { backend: { start: 'node server.mjs', healthPath: '/health' } },
      libraryExtra: { postPull: 'exit 1' }, // a broken postPull — half-built tree
    });

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-lib4/enable'); // never started

    await fs.writeFile(path.join(scaffold.seedDir, 'extra.txt'), 'v2');
    await git(scaffold.seedDir, 'add', '-A');
    await git(scaffold.seedDir, 'commit', '-q', '-m', 'v2');
    await git(scaffold.seedDir, 'push', '-q', 'origin', 'main');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/fake-lib4/update');
    assert.equal(r.status, 200);
    const result = parseNdjson(r.body).find(l => l.type === 'result');
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.result.postPull.ok, false, 'sanity: the postPull hook actually failed');
    // Nothing was running, so this must read exactly like the plain
    // nothing-was-running case — never the skip shape (that claim would be a lie
    // here: there is no backend "left running the old code").
    assert.equal(result.result.restarted, null);

    const status = await api(boot.baseUrl, 'GET', '/api/plugins/fake-lib4/status');
    assert.equal(status.body.state, 'stopped');
    assert.equal(status.body.pid, null);
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

// The four tests below each drive a plugin REST route directly and assert on
// the on-disk CONVENTIONS.md of a project that SELECTED the plugin's
// convention — the actual user-visible artefact — rather than the live
// `/api/settings/conventions/project` catalog or the host method. Each pins
// exactly one of refreshProjectConventions()'s call sites in src/plugins/api.ts.

test('POST /api/plugins/rescan regenerates a referencing project\'s CONVENTIONS.md', async () => {
  const boot = await setup();
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'fake-plugin', name: 'Fake Plugin', version: '1.0.0', pluginApi: 1,
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project' }],
    }));
    assert.equal((await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable')).status, 200);
    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj-rescan', conventions: ['fake-plugin/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj-rescan', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /Visual UX verification/);

    // Mangle (marker intact) — proves the route actually rewrites the file,
    // not that it happened to already hold the right text.
    await fs.writeFile(target, '<!-- cc:conventions fake-plugin/vis -->\n\nSTALE BODY\n');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/rescan');
    assert.equal(r.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /Visual UX verification/);
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally { await boot.close(); }
});

test('POST /api/plugins/:id/restart regenerates a referencing project\'s CONVENTIONS.md', async () => {
  const boot = await setup();
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'fake-plugin', name: 'Fake Plugin', version: '1.0.0', pluginApi: 1,
      backend: { start: 'node server.mjs', healthPath: '/health' },
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project' }],
    }));
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    assert.equal(st.body.state, 'ready');

    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj-restart', conventions: ['fake-plugin/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj-restart', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /Visual UX verification/);

    await fs.writeFile(target, '<!-- cc:conventions fake-plugin/vis -->\n\nSTALE BODY\n');

    const restarted = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/restart');
    assert.equal(restarted.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /Visual UX verification/);
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally { await boot.close(); }
});

test('POST /api/plugins/:id/version regenerates a referencing project\'s CONVENTIONS.md', async () => {
  const boot = await setup();
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify({
      id: 'fake-plugin', name: 'Fake Plugin', version: '1.0.0', pluginApi: 1,
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/sample.md', scope: 'project' }],
    }));
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable'); // backendless — never 'ready', so the version route's own restart branch never fires

    const created = await api(boot.baseUrl, 'POST', '/api/projects', { name: 'refproj-version', conventions: ['fake-plugin/vis'] });
    assert.equal(created.status, 201);
    const target = path.join(boot.projectsRoot, 'refproj-version', 'CONVENTIONS.md');
    assert.match(await fs.readFile(target, 'utf8'), /Visual UX verification/);

    await fs.writeFile(target, '<!-- cc:conventions fake-plugin/vis -->\n\nSTALE BODY\n');

    const v = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/version', { type: 'main' });
    assert.equal(v.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /Visual UX verification/);
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally { await boot.close(); }
});

test('POST /api/plugins/library/:id/install regenerates a pre-existing project whose CONVENTIONS.md references the not-yet-installed plugin\'s slug', async () => {
  const boot = await bootServer();
  const remoteDir = await mkdtemp('lib-remote-');
  const seedDir = await mkdtemp('lib-seed-');
  let gitServer;
  try {
    await git(remoteDir, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
    await fs.mkdir(path.join(seedDir, 'conventions'), { recursive: true });
    await fs.writeFile(path.join(seedDir, 'conductor.plugin.json'), JSON.stringify({
      id: 'code-z', name: 'Code Z', version: '1.0.0', pluginApi: 1,
      conventions: [{ slug: 'vis', name: 'Visual check', description: 'verify UX', file: 'conventions/vis.md', scope: 'project' }],
    }));
    await fs.writeFile(path.join(seedDir, 'conventions', 'vis.md'), '## Fresh body\n- from install');
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'remote', 'add', 'origin', remoteDir);
    await git(seedDir, 'push', '-q', 'origin', 'main');
    await git(remoteDir, 'update-server-info');

    gitServer = await serveGitDumbHttp(remoteDir, '/code-z');
    const { port } = gitServer.address();

    const libDir = path.join(boot.projectsRoot, '.code-conductor', 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'code-z.json'), JSON.stringify({
      id: 'code-z', name: 'Code Z', repo: `http://127.0.0.1:${port}/code-z`,
    }));

    // A pre-existing project whose CONVENTIONS.md already references the
    // not-yet-installed plugin's slug — it's the marker's only slug, so
    // nothing resolves to a body and the file is frozen until install clones
    // + auto-enables it. Mirrors library.ts:299-307's own reasoning for
    // adding this call to the install path.
    const refDir = path.join(boot.projectsRoot, 'preexisting');
    await registerLocalProject('preexisting', refDir);
    const target = path.join(refDir, 'CONVENTIONS.md');
    await fs.writeFile(target, '<!-- cc:conventions code-z/vis -->\n\nSTALE BODY\n');

    const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/code-z/install');
    assert.equal(r.status, 200);

    const refreshed = await fs.readFile(target, 'utf8');
    assert.match(refreshed, /Fresh body/);
    assert.doesNotMatch(refreshed, /STALE BODY/);
  } finally {
    await boot.close();
    if (gitServer) await new Promise((resolve) => gitServer.close(resolve));
    await fs.rm(remoteDir, { recursive: true, force: true });
    await fs.rm(seedDir, { recursive: true, force: true });
  }
});

// REST contract for the backend log.
test('GET /api/plugins/:id/log serves the current and the previous run; 400 for another file; 404 for an unknown id', async () => {
  const boot = await setup();
  try {
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    const cur = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/log');
    assert.equal(cur.status, 200);
    assert.equal(cur.body.file, 'current');
    assert.equal(cur.body.exists, true);
    assert.match(cur.body.text, /fake-plugin listening/);

    const none = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/log?file=previous');
    assert.equal(none.body.exists, false, 'no previous run yet');

    const restarted = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/restart');
    assert.equal(restarted.status, 200);
    const prev = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/log?file=previous');
    assert.equal(prev.status, 200);
    assert.equal(prev.body.file, 'previous');
    assert.match(prev.body.text, /fake-plugin listening/, 'the first run\'s output moved to previous');
    await waitFor(() => !pidAlive(st.body.pid));

    assert.equal((await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/log?file=bogus')).status, 400);
    assert.equal((await api(boot.baseUrl, 'GET', '/api/plugins/nope/log')).status, 404);
  } finally { await boot.close(); }
});

// The documented cap is 64 KiB (docs/plugins/rest.md). The literal is deliberate: importing
// DOCUMENTED_LOG_TAIL_BYTES would let a changed cap carry this expectation along with it. A larger log
// is served as its newest bytes only, cut at a line boundary, flagged truncated, whole size reported.
const DOCUMENTED_LOG_TAIL_BYTES = 64 * 1024;
test('GET /api/plugins/:id/log serves only the newest 64 KiB of a larger log', async () => {
  const boot = await setup();
  try {
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/start');
    // 70-byte lines so the cut can be checked exactly against the file.
    const lines = Math.ceil((DOCUMENTED_LOG_TAIL_BYTES * 3) / 70);
    const file = path.join(orchStoreRoot(), 'plugins', 'logs', 'fake-plugin', 'backend.log');
    const body = Array.from({ length: lines }, (_, i) => `line-${String(i).padStart(6, '0')} ${'x'.repeat(70 - 13)}\n`).join('');
    await fs.writeFile(file, body);
    const r = await api(boot.baseUrl, 'GET', '/api/plugins/fake-plugin/log');
    assert.equal(r.status, 200);
    assert.equal(r.body.truncated, true);
    assert.equal(r.body.size, Buffer.byteLength(body));
    assert.ok(r.body.text.length <= DOCUMENTED_LOG_TAIL_BYTES, `text is ${r.body.text.length} bytes`);
    // Newest bytes only, cut at a line boundary: at most one (partial) line short of the cap.
    assert.ok(body.endsWith(r.body.text));
    assert.ok(r.body.text.length > DOCUMENTED_LOG_TAIL_BYTES - 70, 'not cut shorter than the cap allows');
    assert.ok(r.body.text.startsWith('line-'), 'starts on a whole line');
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-plugin/stop');
    await waitFor(() => !pidAlive(st.body.pid));
  } finally { await boot.close(); }
});

// PINS: the setup route over a real shell command — it streams the hook's output, stores the failure on the
// row, leaves a running backend alone on failure and replaces it on success, and starts no stopped one.
test('POST /api/plugins/library/:id/setup runs setup again without pulling', async () => {
  const boot = await bootServer();
  let scaffold;
  try {
    scaffold = await seedLibraryGitProject({
      projectsRoot: boot.projectsRoot, projectName: 'fake-setup', withFixtureBackend: true,
      manifestExtra: { backend: { start: 'node server.mjs', healthPath: '/health' } },
      libraryExtra: { postPull: 'echo setting-up; test -f ok-marker' },
    });
    const marker = path.join(boot.projectsRoot, 'fake-setup', 'ok-marker');
    await api(boot.baseUrl, 'POST', '/api/plugins/fake-setup/enable');
    const st = await api(boot.baseUrl, 'POST', '/api/plugins/fake-setup/start');
    assert.equal(st.body.state, 'ready');
    const pid1 = st.body.pid;

    const runSetup = async () => {
      const r = await api(boot.baseUrl, 'POST', '/api/plugins/library/fake-setup/setup');
      assert.equal(r.status, 200);
      const lines = parseNdjson(r.body);
      assert.ok(lines.some(l => l.type === 'chunk' && l.phase === 'hook' && l.text.includes('setting-up')), JSON.stringify(lines));
      const last = lines.at(-1);
      assert.equal(last.type, 'result');
      assert.equal(last.ok, true);
      return last.result;
    };
    const rowOf = async () => (await api(boot.baseUrl, 'GET', '/api/plugins')).body.rows.find(p => p.id === 'fake-setup');

    const failed = await runSetup();
    assert.equal(failed.setup.ok, false);
    assert.equal(failed.hook, 'postPull');
    assert.equal(failed.restarted, null);
    let row = await rowOf();
    assert.equal(row.setup.state, 'failed');
    assert.equal(row.setup.command, 'echo setting-up; test -f ok-marker');
    assert.equal(row.pid, pid1);

    await fs.writeFile(marker, '');
    const passed = await runSetup();
    assert.equal(passed.setup.ok, true);
    assert.deepEqual(passed.restarted, { ids: ['fake-setup'], ok: true, error: null });
    row = await rowOf();
    assert.equal(row.setup.state, 'ok');
    assert.notEqual(row.pid, pid1);
    await waitFor(() => !pidAlive(pid1));

    await api(boot.baseUrl, 'POST', '/api/plugins/fake-setup/stop');
    assert.equal((await runSetup()).restarted, null);
    assert.equal((await rowOf()).state, 'stopped');
  } finally {
    await boot.close();
    if (scaffold) { await fs.rm(scaffold.remoteDir, { recursive: true, force: true }); await fs.rm(scaffold.seedDir, { recursive: true, force: true }); }
  }
});

test('GET /api/plugins/library/:id/info and its images', async () => {
  const boot = await bootServer();
  try {
    const seed = await mkdtemp('info-api-');
    await git(seed, '-c', 'init.defaultBranch=info', 'init', '-q');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    await fs.mkdir(path.join(seed, 'images'));
    await fs.writeFile(path.join(seed, 'info.md'), '# Hello\n');
    await fs.writeFile(path.join(seed, 'images', 'a b.png'), png);
    await fs.mkdir(path.join(seed, 'images', 'sub'));
    await fs.writeFile(path.join(seed, 'images', 'sub', 'f.png'), png);
    await fs.writeFile(path.join(seed, 'images', 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await git(seed, 'add', '-A');
    await git(seed, '-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-q', '-m', 'page');
    const libDir = path.join(orchStoreRoot(), 'plugins', 'library');
    await fs.mkdir(libDir, { recursive: true });
    const drop = (id, infoBranch) => fs.writeFile(path.join(libDir, `${id}.json`),
      JSON.stringify({ id, name: id, repo: pathToFileURL(seed).href, infoBranch }));
    await drop('paged', 'info');
    await drop('gone', 'no-such');

    const page = await api(boot.baseUrl, 'GET', '/api/plugins/library/paged/info');
    assert.equal(page.status, 200);
    assert.match(page.body.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual({ ...page.body, commit: '' }, { commit: '', markdown: '# Hello\n', images: ['a b.png'] });

    const image = (name, v) => fetch(`${boot.baseUrl}/api/plugins/library/paged/info/images/${encodeURIComponent(name)}${v ? `?v=${v}` : ''}`);
    const r = await image('a b.png', page.body.commit);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);

    for (const [name, v] of [['x.svg', page.body.commit], ['sub/f.png', page.body.commit], ['a b.png', '0'.repeat(40)], ['a b.png', '']]) {
      const refused = await image(name, v);
      assert.equal(refused.status, 404, `${name} v=${v}`);
      assert.doesNotMatch(refused.headers.get('cache-control') ?? '', /immutable/);
      await refused.arrayBuffer();
    }

    const gone = await api(boot.baseUrl, 'GET', '/api/plugins/library/gone/info');
    assert.equal(gone.status, 404);
    assert.equal(gone.body.code, 'PLUGIN_INFO_NO_BRANCH');
    assert.match(gone.body.error, /no-such/);
  } finally { await boot.close(); }
});
