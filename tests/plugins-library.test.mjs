import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { registerLocalProject } from './helpers.mjs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createPluginLibrary, resolveRepoUrl } from '../src/plugins/library.ts';
import { PLUGIN_ICONS } from '../shared/pluginIcons.ts';
import { getPluginLibrarySettings } from '../src/appSettings.ts';
import { orchStoreRoot, adoptProject, listProjects, readProjectRecord } from '../src/projects.ts';
import { ensureProjectConventionsMd } from '../src/projectClaudeMd.ts';
import { onProjectsChanged } from '../src/projectsChanged.ts';
import { makePluginRoot } from './plugin-helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const run = promisify(execFile);
async function git(cwd, ...args) { await run('git', ['-C', cwd, ...args]); }

async function rejectsWithStatus(promise, statusCode) {
  try { await promise; }
  catch (e) { assert.equal(e.statusCode, statusCode, `expected ${statusCode}, got ${e.statusCode}: ${e.message}`); return e; }
  assert.fail(`expected rejection with statusCode ${statusCode}`);
}

function libraryDir() {
  return path.join(orchStoreRoot(), 'plugins', 'library');
}

async function dropLibraryEntry(name, entry) {
  const dir = libraryDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), JSON.stringify(entry));
}

// The built-in catalog is DATA the owner edits freely — adding a row or editing
// one's id/name/description/repo/postClone/postPull must never red this file. So
// no test below rests on a built-in row's id, name, repo, hooks, count or
// position. A test needing a concrete entry drops one it OWNS into the store
// library dir and selects it by that id — never by index, never by membership of
// the built-in set. The built-in facts that remain are the per-row invariants in
// `list(): the built-in catalog serves with no library dir, uninstalled and
// unredacted` — well-formedness of each row and its uninstalled wire shape, none
// of which a well-formed entry can trip.
//
// Three whole-catalog checks are absent by construction, not oversight. Ids
// cannot be shown unique: `readLibraryEntries` keys `byId` by id and returns
// `[...byId.values()]`, and the dedup is pinned behaviourally by the "duplicate
// ids within one dir" test. `postClone`/`postPull` need not be paired: both are
// independently optional in the format and `readCatalogDir` sets each on its own,
// so an unpaired entry is well-formed. And completeness of the built-in set is
// unguardable from this file, every comparison here being a self-read of the same
// loader with `DEFAULT_ENTRIES` unexported.
const OWN_ID = 'owned';
const OWN_REPO = 'https://example.com/org/owned-project'; // derives OWN_PROJECT below
const OWN_PROJECT = 'owned-project'; // == OWN_REPO's last path segment, .git/.bundle stripped
async function dropOwnEntry(over = {}) {
  await dropLibraryEntry('owned.json',
    { id: OWN_ID, name: 'Owned', description: 'a test-owned entry', repo: OWN_REPO, ...over });
}
// The row this test owns, out of a list() result. A miss is a broken fixture, not
// a catalog fact — so it fails here, by name, rather than at the assertion below.
function ownRow(entries) {
  const row = entries.find(r => r.id === OWN_ID);
  assert.ok(row, `the test-owned catalog entry '${OWN_ID}' is in the list`);
  return row;
}

test('list(): the built-in catalog serves with no library dir, uninstalled and unredacted', async () => {
  const env = await makePluginRoot();
  try {
    const lib = createPluginLibrary();
    const { entries: rows, skipped } = await lib.list();
    assert.ok(rows.length > 0, 'the built-in catalog serves with no library dir');
    assert.deepEqual(skipped, [], 'the store dir\'s absence is silent');
    for (const row of rows) {
      // Whole-catalog invariants — each is part of the loader's own contract, so
      // a well-formed add or edit can never trip one.
      assert.ok(row.id && typeof row.id === 'string', `every entry has a non-empty id: ${JSON.stringify(row)}`);
      assert.ok(row.name && typeof row.name === 'string', `${row.id} has a non-empty name`);
      assert.ok(row.repo && typeof row.repo === 'string', `${row.id} has a non-empty repo`);
      assert.equal(row.installed, false, `${row.id} is uninstalled with no library dir`);
      assert.equal(row.installedAs, null, `${row.id} names no install`);
      assert.equal(row.source, undefined, 'the internal source is not leaked on the wire');
    }
  } finally {
    await env.restore();
  }
});

test('list(): the built-in entries that ship an info page name the cc-info branch, with no notice', async () => {
  const env = await makePluginRoot();
  try {
    const { entries: rows, notices } = await createPluginLibrary().list();
    for (const id of ['code-kanban', 'code-live', 'code-review', 'code-system', 'code-wiki', 'code-artifact', 'code-browser', 'code-git']) {
      const row = rows.find(r => r.id === id);
      assert.ok(row, `${id} is a built-in entry`);
      assert.equal(row.infoBranch, 'cc-info', `${id} names its info branch`);
    }
    assert.deepEqual(notices, [], 'a built-in infoBranch is valid, so no notice');
  } finally {
    await env.restore();
  }
});

test('list(): every built-in entry has a category, and an icon only where cc can draw it', async () => {
  const env = await makePluginRoot();
  try {
    const { entries, notices } = await createPluginLibrary().list();
    for (const row of entries) {
      assert.ok(typeof row.category === 'string' && row.category.trim(), `${row.id} has a category`);
      if (row.icon !== undefined) assert.ok(PLUGIN_ICONS.includes(row.icon), `${row.id}'s icon ${row.icon} is one cc can draw`);
    }
    assert.ok(entries.some(r => r.icon !== undefined), 'the built-in icons reach the rows');
    assert.deepEqual(notices, []);
  } finally {
    await env.restore();
  }
});

test('list(): an entry\'s postClone/postPull reach the wire row; an entry without them omits both', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    await dropLibraryEntry('hookless.json',
      { id: 'hookless', name: 'Hookless', description: 'no hooks', repo: 'https://example.com/org/hookless' });

    const { entries: rows } = await createPluginLibrary().list();
    assert.equal(ownRow(rows).postClone, 'npm install');
    assert.equal(ownRow(rows).postPull, 'npm install');
    const hookless = rows.find(r => r.id === 'hookless');
    assert.equal(hookless.postClone, undefined, 'an entry with no hooks omits postClone');
    assert.equal(hookless.postPull, undefined, 'an entry with no hooks omits postPull');
  } finally {
    await env.restore();
  }
});

test('list(): a dropped file adds an entry; malformed files are skipped, not fatal', async () => {
  const env = await makePluginRoot();
  try {
    const before = (await createPluginLibrary().list()).entries.map(r => r.id);

    await dropLibraryEntry('extra.json', { id: 'extra-plugin', name: 'Extra', description: 'desc', repo: 'https://example.com/org/extra' });
    await fs.mkdir(libraryDir(), { recursive: true });
    await fs.writeFile(path.join(libraryDir(), 'broken.json'), '{ not json'); // truly malformed, not a stringified string
    await dropLibraryEntry('incomplete.json', { id: 'nope' }); // missing name/repo
    await fs.writeFile(path.join(libraryDir(), 'not-a-manifest.txt'), 'ignored, wrong extension');

    const lib = createPluginLibrary();
    const { entries: rows, skipped } = await lib.list();
    // The catalog is data, so pin the DELTA the drop-in makes, not which rows the
    // built-in set happens to hold.
    assert.deepEqual(rows.map(r => r.id).sort(), [...before, 'extra-plugin'].sort(),
      'the drop-in ADDS to the built-ins; none is displaced');

    // A silently-dropped drop-in is indistinguishable from one never written, so
    // both per-file skip reasons are reported by name.
    assert.deepEqual(skipped.map(s => s.file).sort(), ['broken.json', 'incomplete.json']);
    assert.ok(!skipped.some(s => s.file === 'not-a-manifest.txt'),
      'a wrong-extension file is a deliberate ignore, NOT a skip');
    assert.ok(skipped.every(s => s.reason && s.reason.length > 0), 'every skip carries a reason');
    assert.match(skipped.find(s => s.file === 'incomplete.json').reason, /id\/name\/repo/);
    assert.ok(skipped.every(s => s.dir === libraryDir()), 'each skip names the store dir it was read from');
  } finally {
    await env.restore();
  }
});

// The audit fenced off the JUSTIFIED logged degradations, and an unreadable
// library DIRECTORY is one of them: it has no per-file identity to report, and
// the built-in catalog still serves. This pins that it was NOT swept into the
// notice channel along with the two per-file skips above.
test('list(): an unreadable library directory stays a silent logged degradation', async () => {
  const env = await makePluginRoot();
  const warns = [];
  const origWarn = console.warn;
  console.warn = (m) => warns.push(String(m));
  try {
    // A FILE where the library dir belongs ⇒ readdir fails ENOTDIR (non-ENOENT).
    await fs.mkdir(path.dirname(libraryDir()), { recursive: true });
    await fs.writeFile(libraryDir(), 'not a directory');

    const lib = createPluginLibrary();
    const { entries, skipped } = await lib.list();
    assert.ok(entries.length > 0, 'the built-in entries still serve');
    assert.deepEqual(skipped, [], 'a directory-level failure is NOT reported per-file');
    assert.ok(warns.some(w => w.includes('failed to read library dir')),
      'it stays a logged degradation, exactly as before');
  } finally {
    console.warn = origWarn;
    await env.restore();
  }
});

test('list(): a dropped file whose id matches a built-in overrides it IN PLACE', async () => {
  const env = await makePluginRoot();
  try {
    // Take the id from the live built-in set rather than naming a row: which rows
    // the catalog holds is the owner's to edit.
    const builtins = (await createPluginLibrary().list()).entries;
    assert.ok(builtins.length > 0, 'the built-in catalog serves');
    const target = builtins[0];
    await dropLibraryEntry('override.json',
      { id: target.id, name: 'Custom Row', repo: 'https://example.com/fork/override' });

    const { entries: rows } = await createPluginLibrary().list();
    assert.equal(rows.length, builtins.length, 'an override REPLACES its row; it does not append one');
    const idx = rows.findIndex(r => r.id === target.id);
    assert.equal(idx, 0, 'the overridden row keeps its position');
    assert.equal(rows[idx].name, 'Custom Row');
    assert.equal(rows[idx].repo, 'https://example.com/fork/override');
  } finally {
    await env.restore();
  }
});

test('list(): installed flips true once the derived name is REGISTERED', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    // A directory alone is not an install any more: the record is.
    const dir = path.join(env.root, '.plugins', OWN_PROJECT);
    await fs.mkdir(dir, { recursive: true });
    const lib = createPluginLibrary();
    assert.equal(ownRow((await lib.list()).entries).installed, false,
      'an unregistered checkout is not an install');

    await registerLocalProject(OWN_PROJECT, dir);
    const { entries: rows } = await lib.list();
    assert.equal(ownRow(rows).installed, true);
    assert.equal(ownRow(rows).installedAs, OWN_PROJECT);
  } finally {
    await env.restore();
  }
});

test('list(): installed but not a git repo -> updateAvailable false, never throws', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    await env.addProject(OWN_PROJECT); // plain dir, not a git repo
    const lib = createPluginLibrary();
    const { entries: rows } = await lib.list();
    const row = ownRow(rows);
    assert.equal(row.installed, true);
    assert.equal(row.updateAvailable, false);
    assert.equal(row.behind, null);
  } finally {
    await env.restore();
  }
});

test('list(): installed git repo with no remote configured -> updateAvailable false, never throws', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const dir = await env.addProject(OWN_PROJECT);
    await git(dir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(dir, 'config', 'user.email', 'test@test');
    await git(dir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(dir, 'file.txt'), 'v1');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', 'v1');

    const lib = createPluginLibrary();
    const { entries: rows } = await lib.list();
    const row = ownRow(rows);
    assert.equal(row.installed, true);
    assert.equal(row.updateAvailable, false);
    assert.equal(row.behind, null);
  } finally {
    await env.restore();
  }
});

test('list(): installed + up to date with origin -> updateAvailable false, behind 0', async () => {
  const env = await makePluginRoot();
  const remoteDir = await mkdtemp('lib-remote-');
  const seedDir = await mkdtemp('lib-seed-');
  try {
    await dropOwnEntry();
    await git(remoteDir, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v1');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'remote', 'add', 'origin', remoteDir);
    await git(seedDir, 'push', '-q', 'origin', 'main');

    await git(env.root, 'clone', '-q', remoteDir, OWN_PROJECT);
    await registerLocalProject(OWN_PROJECT, path.join(env.root, OWN_PROJECT));

    const lib = createPluginLibrary();
    const { entries: rows } = await lib.list();
    const row = ownRow(rows);
    assert.equal(row.installed, true);
    assert.equal(row.updateAvailable, false);
    assert.equal(row.behind, 0);
  } finally {
    await env.restore();
    await fs.rm(remoteDir, { recursive: true, force: true });
    await fs.rm(seedDir, { recursive: true, force: true });
  }
});

test('list(): installed + behind origin -> updateAvailable true, behind > 0 (fetches before comparing)', async () => {
  const env = await makePluginRoot();
  const remoteDir = await mkdtemp('lib-remote-');
  const seedDir = await mkdtemp('lib-seed-');
  try {
    await dropOwnEntry();
    await git(remoteDir, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v1');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'remote', 'add', 'origin', remoteDir);
    await git(seedDir, 'push', '-q', 'origin', 'main');

    await git(env.root, 'clone', '-q', remoteDir, OWN_PROJECT);
    await registerLocalProject(OWN_PROJECT, path.join(env.root, OWN_PROJECT));

    // A new commit lands upstream after the install-time clone — list()
    // must fetch on its own (its comparison-only helper reads cached refs)
    // to see this, not just report stale local knowledge.
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v2');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v2');
    await git(seedDir, 'push', '-q', 'origin', 'main');

    const lib = createPluginLibrary();
    const { entries: rows } = await lib.list();
    const row = ownRow(rows);
    assert.equal(row.installed, true);
    assert.equal(row.updateAvailable, true);
    assert.equal(row.behind, 1);
  } finally {
    await env.restore();
    await fs.rm(remoteDir, { recursive: true, force: true });
    await fs.rm(seedDir, { recursive: true, force: true });
  }
});

test('install(): unknown id -> 404', async () => {
  const env = await makePluginRoot();
  try {
    const lib = createPluginLibrary();
    await rejectsWithStatus(lib.install('nope'), 404);
  } finally {
    await env.restore();
  }
});

test('install(): invalid/disallowed repo URL scheme -> 400', async () => {
  const env = await makePluginRoot();
  try {
    await dropLibraryEntry('bad.json', { id: 'bad', name: 'Bad', repo: 'ftp://example.com/org/bad' });
    await dropLibraryEntry('worse.json', { id: 'worse', name: 'Worse', repo: 'git@github.com:org/worse.git' });
    await dropLibraryEntry('worst.json', { id: 'worst', name: 'Worst', repo: 'file:worst.git' });
    const cloneCalls = [];
    const lib = createPluginLibrary({ _cloneImpl: async (url) => { cloneCalls.push(url); return { code: 0, stdout: '', stderr: '' }; } });
    await rejectsWithStatus(lib.install('bad'), 400);
    await rejectsWithStatus(lib.install('worse'), 400);
    await rejectsWithStatus(lib.install('worst'), 400);
    assert.deepEqual(cloneCalls, [], 'every refusal lands before any clone');
  } finally {
    await env.restore();
  }
});

test('install(): already-installed target dir -> 409', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    await env.addProject(OWN_PROJECT);
    const lib = createPluginLibrary();
    await rejectsWithStatus(lib.install(OWN_ID), 409);
  } finally {
    await env.restore();
  }
});

test('install(): a name held by an ADOPTED project -> 409 before any clone', async () => {
  // The gate's whole reason for going through resolveProjectDir rather than an
  // in-root fs.stat: an adopted project holds its name without occupying
  // `<projectsRoot>/<name>`, so an in-root-only probe sees "free", clones over
  // it, and mints a SECOND record for one project name — two store entries and
  // one shared encodeCwd session dir.
  const env = await makePluginRoot();
  const outside = await mkdtemp('adopted-cs-');
  try {
    await dropOwnEntry();
    await git(outside, 'init', '-q', '-b', 'main');
    // The owned entry's repo URL derives the project name OWN_PROJECT.
    const adopted = await adoptProject(OWN_PROJECT, outside);
    assert.equal(adopted.ok, true, JSON.stringify(adopted));

    const cloneCalls = [];
    let validated = 0;
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => { cloneCalls.push({ url, destDir }); return { code: 0, stdout: '', stderr: '' }; },
    });
    await rejectsWithStatus(lib.install(OWN_ID, { onValidated: () => { validated++; } }), 409);

    // Refused during validation — nothing was cloned and the streaming switch
    // never fired, so no partial dir can be left behind either.
    assert.deepEqual(cloneCalls, [], 'the clone must not run');
    assert.equal(validated, 0, 'onValidated never fires on a refused install');

    // And exactly ONE record still answers to that name: the adopted one.
    const rows = (await listProjects()).filter(p => p.name === OWN_PROJECT);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].path, await fs.realpath(outside));
    assert.deepEqual((await readProjectRecord(OWN_PROJECT)).location,
      { kind: 'local', path: await fs.realpath(outside) }, 'the adopted record is untouched');
    await assert.rejects(() => fs.stat(path.join(env.root, '.plugins', OWN_PROJECT)),
      'no checkout was created for a name already held');
  } finally {
    await rmrf(outside);
    await env.restore();
  }
});

test('install(): happy path clones (fake impl), rescans, and enables the discovered plugin by default', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    let rescanned = 0;
    const enabled = [];
    const stubHost = {
      recordSetup: async () => {},
      rescan: async () => { rescanned++; },
      list: async () => [{ id: OWN_ID, project: OWN_PROJECT, state: 'discovered' }],
      enable: async (id) => { enabled.push(id); },
    };
    const cloneCalls = [];
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _cloneImpl: async (url, destDir) => {
        cloneCalls.push({ url, destDir });
        await fs.mkdir(destDir, { recursive: true });
        await fs.writeFile(path.join(destDir, 'marker.txt'), 'cloned');
        return { code: 0, stdout: 'Cloning...', stderr: '' };
      },
    });
    const result = await lib.install(OWN_ID);
    assert.equal(result.name, OWN_PROJECT);
    assert.equal(cloneCalls.length, 1);
    assert.equal(cloneCalls[0].url, OWN_REPO);
    assert.ok((await fs.stat(path.join(env.root, '.plugins', OWN_PROJECT))).isDirectory());
    assert.equal(rescanned, 1);
    // The row's id differs from its project name on purpose: this pins that install
    // enables the discovered ROW's id, not the project name it resolved.
    assert.deepEqual(enabled, [OWN_ID], 'the freshly discovered plugin is enabled by its row id');
    assert.equal(result.postClone, null, 'the owned entry configures no postClone');

    const { entries: rows } = await lib.list();
    assert.equal(ownRow(rows).installed, true);
  } finally {
    await env.restore();
  }
});

// PINS: the install target is cc's OWN plugin area, not the projects root — a
// directory in the root is a user's, and cloning into it is what made a plugin
// checkout indistinguishable from a project the user made.
test('install(): clones into .plugins/<name> and writes the record', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        await fs.writeFile(path.join(destDir, 'conductor.plugin.json'),
          JSON.stringify({ id: OWN_ID, name: 'Owned', version: '1', pluginApi: 1 }));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const result = await lib.install(OWN_ID);
    const target = path.join(env.root, '.plugins', OWN_PROJECT);
    assert.equal(result.path, target);
    assert.ok((await fs.stat(target)).isDirectory());
    await assert.rejects(() => fs.stat(path.join(env.root, OWN_PROJECT)),
      'nothing is created in the projects root');

    const { readProjectRecord } = await import('../src/projects.ts');
    assert.deepEqual((await readProjectRecord(OWN_PROJECT)).location,
      { kind: 'local', path: target });
  } finally {
    await env.restore();
  }
});

// PINS: an installed plugin has NO kind flag — its row is shape-identical to
// any other project's, which is what makes deleting it an ordinary deregister
// rather than a route through an uninstall.
test('install(): an installed plugin\'s list_projects row is shape-identical to a non-plugin\'s', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await lib.install(OWN_ID);
    await registerLocalProject('ordinary', path.join(env.root, 'ordinary'));

    const { listProjects } = await import('../src/projects.ts');
    const rows = await listProjects();
    const mask = r => ({ ...r, name: '<name>', path: '<path>' });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(r => r.name).sort(), ['ordinary', OWN_PROJECT].sort());
    // Looked up by name, not by index: list_projects' order is not this test's subject.
    assert.deepEqual(mask(rows.find(r => r.name === OWN_PROJECT)), mask(rows.find(r => r.name === 'ordinary')));
  } finally {
    await env.restore();
  }
});

// PINS: a REFUSED registration leaves no half-installed checkout behind for a
// later adopt or rescan to find — the clone is rolled back with the record.
test('install(): a registration refused after the clone cleans the checkout up', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    // Hold the transcript directory the install's checkout would take, so
    // registerProject refuses at the write.
    const target = path.join(env.root, '.plugins', OWN_PROJECT);
    const { registerProject } = await import('../src/projects.ts');
    await registerProject('holder', { kind: 'local', path: target });

    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await assert.rejects(() => lib.install(OWN_ID));
    await assert.rejects(() => fs.stat(target), 'the clone was rolled back');
  } finally {
    await env.restore();
  }
});

test('install(): does not enable a plugin whose manifest is invalid/undiscoverable', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const enabled = [];
    const stubHost = {
      recordSetup: async () => {},
      rescan: async () => {},
      list: async () => [{ id: OWN_ID, project: OWN_PROJECT, state: 'invalid' }],
      enable: async (id) => { enabled.push(id); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await lib.install(OWN_ID);
    assert.deepEqual(enabled, [], 'a non-discovered (invalid/conflict) plugin is left disabled');
  } finally {
    await env.restore();
  }
});

test('install(): onValidated fires once, before the clone starts; onChunk streams clone + hook output', async () => {
  const env = await makePluginRoot();
  try {
    // A hook must exist for the hook phase to stream: the owned entry supplies one.
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    const events = [];
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir, { onChunk } = {}) => {
        await fs.mkdir(destDir, { recursive: true });
        onChunk?.('Cloning...\n');
        onChunk?.('done.\n');
        return { code: 0, stdout: '', stderr: '' };
      },
      _runHookImpl: async (command, cwd, { onChunk } = {}) => {
        onChunk?.('deps installed\n');
        return { code: 0, output: 'deps installed' };
      },
    });
    const result = await lib.install(OWN_ID, {
      onValidated: () => events.push('validated'),
      onChunk: (phase, text) => events.push(`${phase}:${text.trim()}`),
    });
    assert.equal(result.name, OWN_PROJECT);
    assert.deepEqual(events, ['validated', 'clone:Cloning...', 'clone:done.', 'hook:deps installed']);
  } finally {
    await env.restore();
  }
});

test('install(): onValidated never fires when validation rejects (unknown id)', async () => {
  const env = await makePluginRoot();
  try {
    const lib = createPluginLibrary();
    let validated = false;
    await rejectsWithStatus(lib.install('nope', { onValidated: () => { validated = true; } }), 404);
    assert.equal(validated, false);
  } finally {
    await env.restore();
  }
});

test('install(): clone failure -> 502 with stderr tail, partial dir cleaned up', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true }); // partial clone leaves a dir behind
        return { code: 128, stdout: '', stderr: 'fatal: could not read from remote repository\nboom' };
      },
    });
    const e = await rejectsWithStatus(lib.install(OWN_ID), 502);
    assert.match(e.tail, /boom/);
    await assert.rejects(fs.stat(path.join(env.root, '.plugins', OWN_PROJECT)), { code: 'ENOENT' });
  } finally {
    await env.restore();
  }
});

test('install(): runs postClone after a successful clone + rescan', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    let rescanned = 0;
    const stubHost = { recordSetup: async () => {}, rescan: async () => { rescanned++; } };
    const hookCalls = [];
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
      _runHookImpl: async (command, cwd) => {
        hookCalls.push({ command, cwd });
        return { code: 0, output: 'deps installed' };
      },
    });
    const result = await lib.install(OWN_ID);
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0].command, 'npm install');
    assert.equal(hookCalls[0].cwd, path.join(env.root, '.plugins', OWN_PROJECT));
    assert.deepEqual(result.postClone, { ran: true, ok: true, code: 0, tail: 'deps installed' });
    assert.equal(rescanned, 1, 'rescan happens before postClone, per the documented order');
  } finally {
    await env.restore();
  }
});

// PINS: install enables the discovered plugin only AFTER postClone ran — enabling a
// dynamic-tools plugin may start its backend, which needs the hook's dependencies.
test('install(): order is rescan → postClone → list → enable', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    const log = [];
    const stubHost = {
      recordSetup: async () => {},
      rescan: async () => { log.push('rescan'); },
      list: async () => { log.push('list'); return [{ id: OWN_ID, project: OWN_PROJECT, state: 'discovered' }]; },
      enable: async () => { log.push('enable'); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _cloneImpl: async (url, destDir) => { await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
      _runHookImpl: async () => { log.push('hook'); return { code: 0, output: '' }; },
    });
    await lib.install(OWN_ID);
    assert.deepEqual(log, ['rescan', 'hook', 'list', 'enable']);
  } finally {
    await env.restore();
  }
});

// PINS: a failing postClone still enables the discovered plugin — the enabled state an install leaves is unchanged by the reorder.
test('install(): a failing postClone still enables the discovered plugin', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    const enabled = [];
    const stubHost = {
      recordSetup: async () => {},
      rescan: async () => {},
      list: async () => [{ id: OWN_ID, project: OWN_PROJECT, state: 'discovered' }],
      enable: async (id) => { enabled.push(id); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _cloneImpl: async (url, destDir) => { await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
      _runHookImpl: async () => ({ code: 1, output: 'npm ERR! boom' }),
    });
    const result = await lib.install(OWN_ID);
    assert.equal(result.postClone.ok, false);
    assert.deepEqual(enabled, [OWN_ID]);
  } finally {
    await env.restore();
  }
});

test('install(): postClone failure keeps the clone on disk and resolves (not rejects) with ok:false + tail', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
      _runHookImpl: async () => ({ code: 1, output: 'npm ERR! network timeout' }),
    });
    const result = await lib.install(OWN_ID);
    assert.equal(result.postClone.ran, true);
    assert.equal(result.postClone.ok, false);
    assert.equal(result.postClone.code, 1);
    assert.match(result.postClone.tail, /network timeout/);
    assert.ok((await fs.stat(path.join(env.root, '.plugins', OWN_PROJECT))).isDirectory(), 'clone was NOT removed');
  } finally {
    await env.restore();
  }
});

test('update(): unknown library id -> 404', async () => {
  const env = await makePluginRoot();
  try {
    const lib = createPluginLibrary();
    await rejectsWithStatus(lib.update('nope'), 404);
  } finally {
    await env.restore();
  }
});

test('update(): not installed -> 404', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const lib = createPluginLibrary();
    // A bare 404 cannot tell "known id, not installed" from "unknown id", so
    // without this the test would migrate to the other 404 branch and stay green
    // if the drop-in layer stopped serving.
    assert.equal(ownRow((await lib.list()).entries).installed, false, 'the id is known and merely not installed');
    const e = await rejectsWithStatus(lib.update(OWN_ID), 404);
    assert.match(e.message, /not installed/, 'the not-installed branch answered, not unknown-id');
  } finally {
    await env.restore();
  }
});

test('update(): onValidated fires once, before the pull starts; onChunk streams pull + hook output', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    await env.addProject(OWN_PROJECT);
    const events = [];
    const lib = createPluginLibrary({
      _pullImpl: async (cwd, { onChunk } = {}) => {
        onChunk?.('Updating...\n');
        onChunk?.('Fast-forward\n');
        return { code: 0, stdout: '', stderr: '' };
      },
      _runHookImpl: async (command, cwd, { onChunk } = {}) => {
        onChunk?.('deps installed\n');
        return { code: 0, output: 'deps installed' };
      },
    });
    const result = await lib.update(OWN_ID, {
      onValidated: () => events.push('validated'),
      onChunk: (phase, text) => events.push(`${phase}:${text.trim()}`),
    });
    assert.equal(result.name, OWN_PROJECT);
    assert.deepEqual(events, ['validated', 'pull:Updating...', 'pull:Fast-forward', 'hook:deps installed']);
  } finally {
    await env.restore();
  }
});

test('update(): onValidated never fires when validation rejects (not installed)', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry();
    const lib = createPluginLibrary();
    // Same precondition as `update(): not installed -> 404`: the 404 must be the
    // not-installed branch, not unknown-id, or this covers the wrong path.
    assert.equal(ownRow((await lib.list()).entries).installed, false, 'the id is known and merely not installed');
    let validated = false;
    const e = await rejectsWithStatus(lib.update(OWN_ID, { onValidated: () => { validated = true; } }), 404);
    assert.match(e.message, /not installed/, 'the not-installed branch answered, not unknown-id');
    assert.equal(validated, false);
  } finally {
    await env.restore();
  }
});

test('update(): pull failure (not a git repo) -> 502 with tail; postPull never runs', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ postClone: 'npm install', postPull: 'npm install' });
    await env.addProject(OWN_PROJECT); // plain dir, not a git repo
    const hookCalls = [];
    const lib = createPluginLibrary({
      _runHookImpl: async (command, cwd) => { hookCalls.push({ command, cwd }); return { code: 0, output: '' }; },
    });
    const e = await rejectsWithStatus(lib.update(OWN_ID), 502);
    assert.match(e.tail, /not a git repository/i);
    assert.equal(hookCalls.length, 0);
  } finally {
    await env.restore();
  }
});

test('update(): pulls new commits, runs postPull, and triggers a rescan', async () => {
  const env = await makePluginRoot();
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

    await git(env.root, 'clone', '-q', remoteDir, 'code-x');
    await registerLocalProject('code-x', path.join(env.root, 'code-x'));

    // A new commit lands upstream after the install-time clone.
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v2');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v2');
    await git(seedDir, 'push', '-q', 'origin', 'main');

    await dropLibraryEntry('code-x.json', {
      id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x', postPull: 'echo hi',
    });

    let rescanned = 0;
    const stubHost = { recordSetup: async () => {}, rescan: async () => { rescanned++; }, list: async () => [], restart: async () => {} };
    const hookCalls = [];
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _runHookImpl: async (command, cwd) => { hookCalls.push({ command, cwd }); return { code: 0, output: 'ran' }; },
    });

    // PINS: the pulled project is announced as changed, by name.
    const changed = [];
    onProjectsChanged((projects) => { changed.push([...projects]); });
    const result = await lib.update('code-x');
    assert.deepEqual(changed, [['code-x']]);
    assert.equal(result.name, 'code-x');
    assert.deepEqual(result.postPull, { ran: true, ok: true, code: 0, tail: 'ran' });
    assert.equal(result.restarted, null, 'no running rows for this project ⇒ nothing to restart');
    assert.equal(rescanned, 1);
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0].command, 'echo hi');
    assert.equal(hookCalls[0].cwd, path.join(env.root, 'code-x'));

    const content = await fs.readFile(path.join(env.root, 'code-x', 'file.txt'), 'utf8');
    assert.equal(content, 'v2', 'pull actually fast-forwarded');
  } finally {
    await env.restore();
    await fs.rm(remoteDir, { recursive: true, force: true });
    await fs.rm(seedDir, { recursive: true, force: true });
  }
});

test('update(): a running plugin backend gets restarted; a restart failure is soft — update still resolves', async () => {
  const env = await makePluginRoot();
  try {
    await env.addProject('code-x');
    await dropLibraryEntry('code-x.json', {
      id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x', postPull: 'echo hi',
    });
    const stubHost = {
      recordSetup: async () => {},
      rescan: async () => {},
      list: async () => [{ id: 'code-x-backend', project: 'code-x', state: 'ready' }],
      restart: async () => { throw new Error('boom restart'); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _pullImpl: async () => ({ code: 0, stdout: '', stderr: '' }),
      _runHookImpl: async (command, cwd) => ({ code: 0, output: 'ran' }),
    });

    const result = await lib.update('code-x'); // must resolve, not reject
    assert.deepEqual(result.postPull, { ran: true, ok: true, code: 0, tail: 'ran' }, 'postPull unaffected by the restart failure');
    assert.equal(result.restarted.ok, false);
    assert.deepEqual(result.restarted.ids, []);
    assert.match(result.restarted.error, /code-x-backend: boom restart/);
  } finally {
    await env.restore();
  }
});

test('update(): a host.list() failure is surfaced as a restart failure, never swallowed as "nothing was running"', async () => {
  const env = await makePluginRoot();
  try {
    await env.addProject('code-x');
    await dropLibraryEntry('code-x.json', { id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x' });
    const stubHost = {
      rescan: async () => {},
      list: async () => { throw new Error('boom list'); },
      restart: async () => {},
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _pullImpl: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    const result = await lib.update('code-x'); // must resolve, not reject
    // Distinct from the plain "nothing was running" null: the caller cannot
    // tell whether a backend was up without a working list() call, so a
    // list() failure must surface as its own {ok:false} shape, not collapse
    // into null.
    assert.notEqual(result.restarted, null);
    assert.deepEqual(result.restarted, { ids: [], ok: false, error: 'boom list' });
  } finally {
    await env.restore();
  }
});

test('update(): a backend still in \'starting\' is restarted too, not just \'ready\'', async () => {
  const env = await makePluginRoot();
  try {
    await env.addProject('code-x');
    await dropLibraryEntry('code-x.json', { id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x' });
    const restartCalls = [];
    const stubHost = {
      rescan: async () => {},
      list: async () => [{ id: 'code-x-backend', project: 'code-x', state: 'starting' }],
      restart: async (id) => { restartCalls.push(id); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _pullImpl: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    const result = await lib.update('code-x');
    assert.deepEqual(restartCalls, ['code-x-backend'], 'a \'starting\' backend still holds pre-pull code and must be restarted');
    assert.deepEqual(result.restarted, { ids: ['code-x-backend'], ok: true, error: null });
  } finally {
    await env.restore();
  }
});

test('update(): a plugin backend that was never running is left stopped, not started', async () => {
  const env = await makePluginRoot();
  try {
    await env.addProject('code-x');
    await dropLibraryEntry('code-x.json', { id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x' });
    const restartCalls = [];
    const stubHost = {
      rescan: async () => {},
      list: async () => [{ id: 'code-x-backend', project: 'code-x', state: 'stopped' }],
      restart: async (id) => { restartCalls.push(id); },
    };
    const lib = createPluginLibrary({
      pluginHost: stubHost,
      _pullImpl: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    const result = await lib.update('code-x');
    assert.equal(result.restarted, null, 'nothing running ⇒ nothing to restart');
    assert.deepEqual(restartCalls, [], 'update never starts a stopped backend');
  } finally {
    await env.restore();
  }
});

// ── update(): pulling past cc's own regenerated convention files ────────────
//
// A library plugin is a registered project, so cc regenerates its tracked
// CONVENTIONS.md and prepends the import to its CLAUDE.md. The dirt below is
// always made by the REAL generator (ensureProjectConventionsMd), never by
// hand-written bytes, so these tests exercise what cc actually writes.

const UPSTREAM_CLAUDE = '# Plugin\n\nAuthor notes.\n';
const UPSTREAM_CONVENTIONS = '<!-- cc:conventions -->\n\nThe author\'s own regenerated copy.\n';

// Bare remote + seed + clone at <env.root>/code-x, registered, with a library
// entry. The seed's CLAUDE.md has no import and its CONVENTIONS.md carries a
// marker, so regeneration leaves both ` M`.
// `seedFiles` replaces the seed's tracked files (a missing CLAUDE.md or
// CONVENTIONS.md makes cc's copy untracked).
async function setupConventionsRepo(env, seedFiles = { 'file.txt': 'v1', 'CLAUDE.md': UPSTREAM_CLAUDE, 'CONVENTIONS.md': UPSTREAM_CONVENTIONS }) {
  const remote = await mkdtemp('lib-cremote-');
  const seed = await mkdtemp('lib-cseed-');
  await git(remote, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
  await git(seed, '-c', 'init.defaultBranch=main', 'init', '-q');
  await git(seed, 'config', 'user.email', 'test@test');
  await git(seed, 'config', 'user.name', 'test');
  for (const [rel, content] of Object.entries(seedFiles)) {
    await fs.mkdir(path.dirname(path.join(seed, rel)), { recursive: true });
    await fs.writeFile(path.join(seed, rel), content);
  }
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-q', '-m', 'v1');
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(env.root, 'clone', '-q', remote, 'code-x');
  const clone = path.join(env.root, 'code-x');
  await git(clone, 'config', 'user.email', 'test@test');
  await git(clone, 'config', 'user.name', 'test');
  await registerLocalProject('code-x', clone);
  await dropLibraryEntry('code-x.json', { id: 'code-x', name: 'Code X', repo: 'https://example.com/org/code-x' });
  const read = (rel) => fs.readFile(path.join(clone, rel), 'utf8');
  return {
    clone, read,
    async regenerate() {
      const r = await ensureProjectConventionsMd('code-x');
      assert.equal(r.regenerated, true, 'precondition: the generator wrote the file');
    },
    async pushUpstream(files) {
      for (const [rel, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(seed, rel)), { recursive: true });
        await fs.writeFile(path.join(seed, rel), content);
      }
      await git(seed, 'add', '-A');
      await git(seed, 'commit', '-q', '-m', 'upstream');
      await git(seed, 'push', '-q', 'origin', 'main');
    },
    async head() { return (await run('git', ['-C', clone, 'rev-parse', 'HEAD'])).stdout.trim(); },
    async remoteHead() { return (await run('git', ['-C', remote, 'rev-parse', 'main'])).stdout.trim(); },
    async status() { return (await run('git', ['-C', clone, 'status', '--porcelain=v1'])).stdout; },
    async snapshot() { return { conv: await read('CONVENTIONS.md'), claude: await read('CLAUDE.md').catch(() => null), local: await read('CLAUDE.local.md').catch(() => null) }; },
    async cleanup() { await rmrf(remote); await rmrf(seed); },
  };
}

test('update(): only generated files dirty, upstream changes an unrelated file -> resolves with the generated bytes reproduced', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    const before = await r.snapshot();
    assert.match(await r.status(), /^\?\? CLAUDE\.local\.md$/m, 'precondition: the import file is untracked');
    assert.match(await r.status(), /^ M CONVENTIONS\.md$/m, 'precondition: CONVENTIONS.md is dirty');
    await r.pushUpstream({ 'file.txt': 'v2' });

    await createPluginLibrary().update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    assert.equal(await r.read('file.txt'), 'v2');
    assert.deepEqual(await r.snapshot(), before);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): upstream changes CONVENTIONS.md and CLAUDE.md -> resolves; the local selection is re-applied on top of upstream', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    const newClaude = '# Plugin\n\nAuthor notes, revised.\n';
    await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nA newer author copy.\n', 'CLAUDE.md': newClaude });

    let atRescan = null;
    const stubHost = { rescan: async () => { atRescan ??= await r.read('CONVENTIONS.md'); }, list: async () => [], restart: async () => {} };
    await createPluginLibrary({ pluginHost: stubHost }).update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    assert.equal(atRescan, '<!-- cc:conventions -->\n\nA newer author copy.\n', 'the rescan runs on the pulled tree, before regeneration');
    const after = await r.read('CONVENTIONS.md');
    await r.regenerate();
    assert.equal(after, await r.read('CONVENTIONS.md'), 'CONVENTIONS.md is a fresh regeneration');
    assert.notEqual(after, '<!-- cc:conventions -->\n\nA newer author copy.\n');
    assert.equal(await r.read('CLAUDE.md'), newClaude, 'the tracked CLAUDE.md is never written');
    assert.equal(await r.read('CLAUDE.local.md'), '@CONVENTIONS.md\n');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): a hand-edited CLAUDE.md upstream touches -> 502 naming CLAUDE.md; the edit and HEAD are kept', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await fs.appendFile(path.join(r.clone, 'CLAUDE.md'), 'My own local note.\n');
    const before = await r.snapshot();
    const head = await r.head();
    await r.pushUpstream({ 'CLAUDE.md': '# Plugin\n\nRevised.\n' });

    const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
    assert.match(e.message, /CLAUDE\.md/);
    assert.doesNotMatch(e.message, /CONVENTIONS\.md/, 'the generated file is not reported as a local change');
    assert.ok(e.tail, 'git\'s tail is kept');
    assert.deepEqual(await r.snapshot(), before);
    assert.equal(await r.head(), head);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): a hand-edited CONVENTIONS.md marker upstream touches -> 502 naming CONVENTIONS.md; the selection is kept', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    // A selection set by hand in line 1, then composed by cc: the body is cc's,
    // the marker is not one cc would derive from HEAD.
    const conv = await r.read('CONVENTIONS.md');
    await fs.writeFile(path.join(r.clone, 'CONVENTIONS.md'), conv.replace(/^.*\n/, '<!-- cc:conventions design-guidelines -->\n'));
    await r.regenerate();
    const before = await r.snapshot();
    assert.match(before.conv, /^<!-- cc:conventions design-guidelines -->\n/, 'precondition: the generator kept the marker');
    const head = await r.head();
    await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nRevised.\n' });

    const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
    assert.match(e.message, /CONVENTIONS\.md/);
    assert.doesNotMatch(e.message, /CLAUDE\.md/, 'the generated file is not reported as a local change');
    assert.deepEqual(await r.snapshot(), before);
    assert.equal(await r.head(), head);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): other dirt that blocks the pull is never discarded; the generated files are restored', async (t) => {
  await t.test('a staged CONVENTIONS.md', async () => {
    const env = await makePluginRoot();
    const r = await setupConventionsRepo(env);
    try {
      await r.regenerate();
      await git(r.clone, 'add', 'CONVENTIONS.md');
      const before = await r.snapshot();
      await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nRevised.\n' });

      const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
      assert.match(e.message, /CONVENTIONS\.md/);
      assert.doesNotMatch(e.message, /CLAUDE\.md/);
      assert.deepEqual(await r.snapshot(), before);
      assert.match(await r.status(), /^M  CONVENTIONS\.md$/m, 'still staged');
    } finally {
      await r.cleanup();
      await env.restore();
    }
  });

  await t.test('a modified tracked file upstream also changes', async () => {
    const env = await makePluginRoot();
    const r = await setupConventionsRepo(env);
    try {
      await r.regenerate();
      await fs.writeFile(path.join(r.clone, 'file.txt'), 'local');
      const before = await r.snapshot();
      const head = await r.head();
      await r.pushUpstream({ 'file.txt': 'v2' });

      const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
      assert.match(e.message, /file\.txt/);
      assert.doesNotMatch(e.message, /CLAUDE\.md|CONVENTIONS\.md/);
      assert.deepEqual(await r.snapshot(), before);
      assert.equal(await r.read('file.txt'), 'local');
      assert.equal(await r.head(), head);
    } finally {
      await r.cleanup();
      await env.restore();
    }
  });
});

test('update(): an untracked file beside generated dirt never turns a working update into a failure', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await fs.writeFile(path.join(r.clone, 'notes.txt'), 'mine');
    await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nRevised.\n' });

    await createPluginLibrary().update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    assert.equal(await r.read('notes.txt'), 'mine');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): a pull that fails after the discard leaves the generated files and HEAD as they were', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    const before = await r.snapshot();
    const head = await r.head();
    const lib = createPluginLibrary({ _pullImpl: async () => ({ code: 1, stdout: '', stderr: 'boom' }) });

    const e = await rejectsWithStatus(lib.update('code-x'), 502);
    assert.equal(e.tail, 'boom');
    assert.deepEqual(await r.snapshot(), before);
    assert.equal(await r.head(), head);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): nothing is discarded while a merge is in progress', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await fs.writeFile(path.join(r.clone, '.git', 'MERGE_HEAD'), `${await r.head()}\n`);
    const before = await r.snapshot();
    const statusBefore = await r.status();
    let atPull = null;
    const lib = createPluginLibrary({
      _pullImpl: async () => {
        atPull = { files: await r.snapshot(), status: await r.status() };
        return { code: 1, stdout: '', stderr: 'merge in progress' };
      },
    });

    await rejectsWithStatus(lib.update('code-x'), 502);
    assert.deepEqual(atPull, { files: before, status: statusBefore }, 'the tree the pull saw is the untouched one');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): the discard and the regeneration are reported as pull-phase chunks', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nRevised.\n' });
    const chunks = [];
    await createPluginLibrary().update('code-x', { onChunk: (phase, text) => chunks.push({ phase, text }) });
    const discard = chunks.findIndex(c => c.phase === 'pull' && /discarded cc-generated/.test(c.text) && /CLAUDE\.local\.md/.test(c.text) && /CONVENTIONS\.md/.test(c.text));
    const regen = chunks.findIndex(c => c.phase === 'pull' && /regenerated CONVENTIONS\.md/.test(c.text));
    assert.ok(discard >= 0, `a discard line naming both files: ${JSON.stringify(chunks)}`);
    assert.ok(regen > discard, `a regeneration line after it: ${JSON.stringify(chunks)}`);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

// The paths a failed update names as "local changes cc did not generate".
function namedOtherDirt(e) {
  const m = / local changes cc did not generate: ([^;]*)/.exec(e.message);
  return m ? m[1].split(', ') : [];
}

test('update(): a non-empty selection in HEAD\'s marker still classifies cc\'s regenerated file as generated', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env, {
    'file.txt': 'v1', 'CLAUDE.md': UPSTREAM_CLAUDE,
    'CONVENTIONS.md': '<!-- cc:conventions design-guidelines -->\n\nThe author\'s copy.\n',
  });
  try {
    await r.regenerate();
    assert.match(await r.status(), /^ M CONVENTIONS\.md$/m, 'precondition: CONVENTIONS.md is dirty');
    await r.pushUpstream({ 'CONVENTIONS.md': '<!-- cc:conventions design-guidelines -->\n\nA newer author copy.\n' });

    await createPluginLibrary().update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    const after = await r.read('CONVENTIONS.md');
    assert.match(after, /^<!-- cc:conventions design-guidelines -->\n/);
    await r.regenerate();
    assert.equal(await r.read('CONVENTIONS.md'), after, 'CONVENTIONS.md is a fresh regeneration');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): a CLAUDE.md differing from the writer\'s output only by whitespace is a hand edit', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await fs.appendFile(path.join(r.clone, 'CLAUDE.md'), '\n');
    const before = await r.snapshot();
    await r.pushUpstream({ 'CLAUDE.md': '# Plugin\n\nRevised.\n' });

    const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
    assert.deepEqual(namedOtherDirt(e), ['CLAUDE.md']);
    assert.deepEqual(await r.snapshot(), before);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): a repo that tracks neither file — cc\'s untracked copies are discarded and regenerated', async (t) => {
  await t.test('upstream changes an unrelated file; an untracked notes.txt survives', async () => {
    const env = await makePluginRoot();
    const r = await setupConventionsRepo(env, { 'file.txt': 'v1' });
    try {
      await r.regenerate();
      assert.match(await r.status(), /^\?\? CLAUDE\.local\.md$/m, 'precondition: CLAUDE.local.md is untracked');
      assert.match(await r.status(), /^\?\? CONVENTIONS\.md$/m, 'precondition: CONVENTIONS.md is untracked');
      await fs.writeFile(path.join(r.clone, 'notes.txt'), 'mine\n');
      const before = await r.snapshot();
      await r.pushUpstream({ 'file.txt': 'v2' });

      const chunks = [];
      await createPluginLibrary().update('code-x', { onChunk: (phase, text) => chunks.push(text) });
      assert.equal(await r.head(), await r.remoteHead());
      assert.ok(chunks.some(c => /discarded cc-generated/.test(c) && /CLAUDE\.local\.md/.test(c) && /CONVENTIONS\.md/.test(c)),
        `both untracked files went through the discard: ${JSON.stringify(chunks)}`);
      assert.deepEqual(await r.snapshot(), before, 'regenerated');
      assert.equal(await r.read('notes.txt'), 'mine\n');
    } finally {
      await r.cleanup();
      await env.restore();
    }
  });

  await t.test('upstream adds its own CONVENTIONS.md and CLAUDE.md; the import is re-derived', async () => {
    const env = await makePluginRoot();
    const r = await setupConventionsRepo(env, { 'file.txt': 'v1' });
    try {
      await r.regenerate();
      await r.pushUpstream({ 'CLAUDE.md': '# Up\n', 'CONVENTIONS.md': '<!-- cc:conventions -->\n\nAn author copy.\n' });

      await createPluginLibrary().update('code-x');
      assert.equal(await r.head(), await r.remoteHead());
      assert.equal(await r.read('CLAUDE.md'), '# Up\n', 'the tracked CLAUDE.md is never written');
      assert.equal(await r.read('CLAUDE.local.md'), '@CONVENTIONS.md\n', 'the import is re-derived');
      const after = await r.read('CONVENTIONS.md');
      await r.regenerate();
      assert.equal(await r.read('CONVENTIONS.md'), after, 'CONVENTIONS.md is a fresh regeneration');
    } finally {
      await r.cleanup();
      await env.restore();
    }
  });
});

test('update(): an untracked CLAUDE.md whose deletion is staged is never removed, and is named once', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    // A CLAUDE.md as an older cc wrote it (the import prepended) — still a candidate.
    await fs.writeFile(path.join(r.clone, 'CLAUDE.md'), `@CONVENTIONS.md\n${UPSTREAM_CLAUDE}`);
    await git(r.clone, 'rm', '-q', '--cached', 'CLAUDE.md');
    assert.match(await r.status(), /^D  CLAUDE\.md$/m, 'precondition: deletion staged');
    assert.match(await r.status(), /^\?\? CLAUDE\.md$/m, 'precondition: the file is untracked');
    const claude = await r.read('CLAUDE.md');
    assert.equal(claude, `@CONVENTIONS.md\n${UPSTREAM_CLAUDE}`, 'precondition: the bytes are the writer\'s output for HEAD');
    await r.pushUpstream({ 'CLAUDE.md': '# Plugin\n\nRevised.\n' });

    const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
    assert.deepEqual(namedOtherDirt(e), ['CLAUDE.md']);
    assert.equal(await r.read('CLAUDE.md'), claude);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): nothing is discarded while a rebase is in progress', async (t) => {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    await t.test(name, async () => {
      const env = await makePluginRoot();
      const r = await setupConventionsRepo(env);
      try {
        await r.regenerate();
        const gitPath = (await run('git', ['-C', r.clone, 'rev-parse', '--git-path', name])).stdout.trim();
        await fs.mkdir(path.resolve(r.clone, gitPath), { recursive: true });
        const before = await r.snapshot();
        const statusBefore = await r.status();
        let atPull = null;
        const lib = createPluginLibrary({
          _pullImpl: async () => {
            atPull = { files: await r.snapshot(), status: await r.status() };
            return { code: 1, stdout: '', stderr: 'rebase in progress' };
          },
        });

        await rejectsWithStatus(lib.update('code-x'), 502);
        assert.deepEqual(atPull, { files: before, status: statusBefore }, 'the tree the pull saw is the untouched one');
      } finally {
        await r.cleanup();
        await env.restore();
      }
    });
  }
});

test('update(): a nested CLAUDE.md or CONVENTIONS.md is never a discard candidate', async (t) => {
  const rows = [
    ['sub/CLAUDE.md', '# Sub\n', '@CONVENTIONS.md\n# Sub\n'],
    ['docs/CONVENTIONS.md', UPSTREAM_CONVENTIONS, '<!-- cc:conventions -->\n\nA body cc could have written.\n'],
  ];
  for (const [rel, headContent, local] of rows) {
    await t.test(rel, async () => {
      const env = await makePluginRoot();
      const r = await setupConventionsRepo(env, { 'file.txt': 'v1', [rel]: headContent });
      try {
        await fs.writeFile(path.join(r.clone, rel), local);
        const head = await r.head();
        await r.pushUpstream({ [rel]: 'upstream revision\n' });

        const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
        assert.deepEqual(namedOtherDirt(e), [rel]);
        assert.equal(await r.read(rel), local);
        assert.equal(await r.head(), head);
      } finally {
        await r.cleanup();
        await env.restore();
      }
    });
  }
});

test('update(): a rename elsewhere names exactly its two real paths', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    await git(r.clone, 'mv', 'file.txt', 'moved.txt');
    assert.match(await r.status(), /^R  file\.txt -> moved\.txt$/m, 'precondition: a staged rename');
    await r.pushUpstream({ 'file.txt': 'v2' });

    const e = await rejectsWithStatus(createPluginLibrary().update('code-x'), 502);
    assert.deepEqual(namedOtherDirt(e).sort(), ['file.txt', 'moved.txt']);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): when the pull and the regeneration both fail, the error says both', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await r.regenerate();
    const lib = createPluginLibrary({
      // The pull leaves CONVENTIONS.md as a directory, so regeneration can't write it.
      _pullImpl: async (cwd) => {
        await fs.rm(path.join(cwd, 'CONVENTIONS.md'));
        await fs.mkdir(path.join(cwd, 'CONVENTIONS.md'));
        return { code: 1, stdout: '', stderr: 'boom' };
      },
    });

    const e = await rejectsWithStatus(lib.update('code-x'), 502);
    assert.match(e.message, /^git pull failed for 'code-x'/);
    assert.match(e.message, /regenerating CONVENTIONS\.md failed/);
    assert.equal(e.tail, 'boom');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('update(): classification I/O failure never blocks the pull — a dangling-symlink CLAUDE.local.md', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env, { 'file.txt': 'v1', 'CONVENTIONS.md': UPSTREAM_CONVENTIONS });
  try {
    await r.regenerate();
    await fs.rm(path.join(r.clone, 'CLAUDE.local.md'));
    await fs.symlink(path.join(r.clone, 'nowhere'), path.join(r.clone, 'CLAUDE.local.md'));
    assert.match(await r.status(), /^\?\? CLAUDE\.local\.md$/m, 'precondition: the symlink is untracked');
    await r.pushUpstream({ 'file.txt': 'v2' });

    await createPluginLibrary().update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    assert.equal((await fs.lstat(path.join(r.clone, 'CLAUDE.local.md'))).isSymbolicLink(), true, 'the symlink is left alone');
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

// ── Local / offline catalogs ─────────────────────────────────────────────

// settings.json must be written BEFORE the first appSettings call under the
// root — the module caches the parsed document (docs/testing.md →
// "Hand-editing `settings.json` in a test").
async function seedSettings(obj) {
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  await fs.writeFile(path.join(orchStoreRoot(), 'settings.json'), JSON.stringify(obj));
}

async function dropEntryIn(dir, name, entry) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), JSON.stringify(entry));
}

function assertStatus(fn, statusCode, messageRe) {
  assert.throws(fn, (e) => {
    assert.equal(e.statusCode, statusCode, `expected ${statusCode}, got ${e.statusCode}: ${e.message}`);
    if (messageRe) assert.match(e.message, messageRe);
    return true;
  });
}

const fileUrl = (...segs) => pathToFileURL(path.join(...segs)).href;

// The output invariant: whatever resolveRepoUrl accepts comes out as a URL a
// clone can take — never a bare path, never an unresolved catalog: form — and
// a file: output converts to a NUL-free local path, which is what cloneRepo
// hands git after streaming has started.
function resolved(repo, dir) {
  const out = resolveRepoUrl(repo, dir);
  const proto = new URL(out).protocol;
  assert.ok(['http:', 'https:', 'git:', 'file:'].includes(proto), `${repo} -> ${out}`);
  if (proto === 'file:') assert.ok(!fileURLToPath(out).includes('\0'), `${repo} -> ${out}`);
  return out;
}

// The fix a refusal message suggests, which must itself be accepted.
function suggestion(fn) {
  try { fn(); } catch (e) { return e.message.match(/write it as (\S+)/)?.[1] ?? null; }
  assert.fail('expected a refusal');
}

test('resolveRepoUrl(): resolution table', async (t) => {
  const dir = '/srv/catalog';
  await t.test('R1 http(s)/git pass through verbatim, not re-serialised', () => {
    assert.equal(resolved('https://EXAMPLE.com:443/org/foo.git', dir), 'https://EXAMPLE.com:443/org/foo.git');
  });
  await t.test('R2 file:/// is canonicalised and never joined to sourceDir', () => {
    assert.equal(resolved('FILE:///srv/m/../m/foo.git', dir), 'file:///srv/m/foo.git');
  });
  await t.test('R3 catalog:foo.git and catalog:./foo.git resolve identically against sourceDir', () => {
    assert.equal(resolved('catalog:foo.git', dir), fileUrl(dir, 'foo.git'));
    assert.equal(resolved('catalog:./foo.git', dir), fileUrl(dir, 'foo.git'));
  });
  await t.test('R4 a multi-segment catalog: path resolves under sourceDir', () => {
    assert.equal(resolved('catalog:mirror/foo.git', dir), fileUrl(dir, 'mirror', 'foo.git'));
  });
  await t.test('R5 catalog: may climb out of sourceDir with ..', () => {
    assert.equal(resolved('catalog:../repos/foo.git', dir), fileUrl('/srv', 'repos', 'foo.git'));
  });
  await t.test('R6 a catalog: path is percent-decoded like any URL path', () => {
    assert.equal(resolved('catalog:my%20repos/foo.git', dir), fileUrl(dir, 'my repos', 'foo.git'));
    assert.equal(resolved('catalog:my repos/foo.git', dir), fileUrl(dir, 'my repos', 'foo.git'));
  });
  await t.test('R7 catalog: needs a source dir; file:/// does not', () => {
    assert.equal(resolved('file:///abs/foo.git', null), 'file:///abs/foo.git');
    assertStatus(() => resolveRepoUrl('catalog:foo.git', null), 400, /no source directory/);
  });
  await t.test('R8 a bare relative path is refused; the message names both fixes and its suggestion resolves', () => {
    assertStatus(() => resolveRepoUrl('foo.git', dir), 400, /catalog:foo\.git[\s\S]*file:\/\/\//);
    const fix = suggestion(() => resolveRepoUrl('foo.git', dir));
    assert.equal(fix, 'catalog:foo.git');
    assert.equal(resolved(fix, dir), fileUrl(dir, 'foo.git'));
  });
  await t.test('R8b a bare absolute path is told the file:/// spelling of itself, never catalog:', () => {
    assertStatus(() => resolveRepoUrl('/abs/x.git', dir), 400, /file:\/\/\/abs\/x\.git/);
    assert.throws(() => resolveRepoUrl('/abs/x.git', dir), (e) => !/catalog:/.test(e.message));
    const fix = suggestion(() => resolveRepoUrl('/abs/x.git', dir));
    assert.equal(fix, 'file:///abs/x.git');
    assert.equal(resolved(fix, dir), 'file:///abs/x.git');
  });
  await t.test('R9 scp-style ssh fails URL parsing outright', () => {
    assertStatus(() => resolveRepoUrl('git@github.com:org/x.git', dir), 400, /invalid repo URL/);
  });
  for (const bad of ['ftp://h/x', 'C:\\x\\y.git']) {
    await t.test(`R10 scheme allow-list refuses ${bad}`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /unsupported repo URL scheme/);
    });
  }
  await t.test('R11 file: with a host is refused as a host, not as a relative path', () => {
    assertStatus(() => resolveRepoUrl('file://host/x.git', dir), 400, /names a host 'host'/);
  });
  for (const bad of ['file:foo.git', 'file://localhost/x.git']) {
    await t.test(`R12 ${bad} must be spelled file:///`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /must be written file:\/\/\/[\s\S]*catalog:/);
    });
  }
  for (const bad of ['catalog:/abs/x.git', 'catalog://h/x.git', 'catalog:']) {
    await t.test(`R13 ${JSON.stringify(bad)} is not a relative catalog path`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /catalog: repo must be a relative path/);
    });
  }
  for (const bad of ['catalog:x.git?y', 'catalog:x.git#y']) {
    await t.test(`R14 ${bad} would lose path text to a query/fragment`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /percent-encode/);
    });
  }
  await t.test('R15 a malformed percent-escape in catalog: teaches %25', () => {
    assertStatus(() => resolveRepoUrl('catalog:bad%zz.git', dir), 400, /malformed percent-escape.*%25/);
  });
  for (const bad of ['file:///mnt/vol/50%/code-kanban.git', 'file:///a%zz/x.git']) {
    await t.test(`R16 ${bad}: a lone or malformed % in file: teaches %25`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /malformed percent-escape.*%25/);
    });
  }
  await t.test('R16b the %25 spelling that message teaches is accepted and keeps the literal %', () => {
    const out = resolved('file:///mnt/vol/50%25/code-kanban.git', dir);
    assert.equal(fileURLToPath(out), '/mnt/vol/50%/code-kanban.git');
  });
  for (const bad of ['file:///a%2Fb/x.git', 'file:///a%2fb/x.git']) {
    await t.test(`R17 ${bad}: an encoded / in file: is refused by name`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /encoded '\/' \(%2F\)/);
    });
  }
  for (const bad of ['file:///a%00b/x.git', 'catalog:a%00b.git']) {
    await t.test(`R18 ${bad}: a NUL byte is refused at resolve time`, () => {
      assertStatus(() => resolveRepoUrl(bad, dir), 400, /NUL/);
    });
  }
});

test('getPluginLibrarySettings(): sanitiser', async (t) => {
  async function withSeed(seed, fn) {
    const env = await makePluginRoot();
    try {
      if (seed !== undefined) await seedSettings(seed);
      await fn();
    } finally { await env.restore(); }
  }
  await t.test('S1 no file -> defaults', () => withSeed(undefined, () => {
    assert.deepEqual(getPluginLibrarySettings(), { libraryDirs: [], builtinLibrary: true });
  }));
  await t.test('S2 builtinLibrary:false opts out', () => withSeed({ plugins: { builtinLibrary: false } }, () => {
    assert.equal(getPluginLibrarySettings().builtinLibrary, false);
  }));
  for (const v of ['false', 0, null]) {
    await t.test(`S3 builtinLibrary ${JSON.stringify(v)} keeps the built-ins`, () => withSeed({ plugins: { builtinLibrary: v } }, () => {
      assert.equal(getPluginLibrarySettings().builtinLibrary, true);
    }));
  }
  for (const [label, seed] of [['plugins string', { plugins: 'garbage' }], ['plugins array', { plugins: [] }], ['libraryDirs string', { plugins: { libraryDirs: 'x' } }]]) {
    await t.test(`S4 malformed ${label} -> defaults`, () => withSeed(seed, () => {
      assert.deepEqual(getPluginLibrarySettings(), { libraryDirs: [], builtinLibrary: true });
    }));
  }
  await t.test('S5 type/absolute filter, trim, normalise, dedupe keeping first', () => withSeed(
    { plugins: { libraryDirs: ['relative/d', 42, '', '  ', '/a/b/', '/a/b', '/a/./c', ' /a/d '] } }, () => {
      assert.deepEqual(getPluginLibrarySettings().libraryDirs, ['/a/b', '/a/c', '/a/d']);
    }));
});

test('install(): a relative repo in a configured dir resolves against THAT dir, clones a file:// URL', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    await dropEntryIn(C, 'code-kanban.json', { id: 'code-kanban', name: 'Kanban', repo: 'catalog:repos/code-kanban.git' });
    const calls = [];
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => { calls.push({ url, destDir }); await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
    });
    const result = await lib.install('code-kanban');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, fileUrl(C, 'repos', 'code-kanban.git'));
    assert.equal(result.path, path.join(env.root, '.plugins', 'code-kanban'));
    assert.equal(result.name, 'code-kanban');
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('install(): a relative repo in the store library dir resolves against libraryDir()', async () => {
  const env = await makePluginRoot();
  try {
    await dropLibraryEntry('code-kanban.json', { id: 'code-kanban', name: 'Kanban', repo: 'catalog:repos/code-kanban.git' });
    const calls = [];
    const lib = createPluginLibrary({
      _cloneImpl: async (url, destDir) => { calls.push(url); await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
    });
    await lib.install('code-kanban');
    assert.deepEqual(calls, [fileUrl(libraryDir(), 'repos', 'code-kanban.git')]);
  } finally {
    await env.restore();
  }
});

async function walkFiles(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

async function hardlinkedObjects(repoDir) {
  const files = await walkFiles(path.join(repoDir, '.git', 'objects'));
  const linked = [];
  for (const f of files) if ((await fs.stat(f)).nlink > 1) linked.push(f);
  return linked;
}

test('install/list/update: a real local mirror — no shared objects, fetch/upstream/pull all work offline', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  const seedDir = await mkdtemp('lib-seed-');
  const scratch = await mkdtemp('lib-scratch-');
  try {
    const mirror = path.join(C, 'repos', 'code-kanban.git');
    await fs.mkdir(mirror, { recursive: true });
    await git(mirror, '-c', 'init.defaultBranch=main', 'init', '-q', '--bare');
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v1');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'remote', 'add', 'origin', mirror);
    await git(seedDir, 'push', '-q', 'origin', 'main');

    // Precondition: this filesystem CAN hardlink a plain-path clone's objects,
    // otherwise the no-shared-objects assertion below could never fail.
    await git(scratch, 'clone', '-q', mirror, 'plain');
    assert.ok((await hardlinkedObjects(path.join(scratch, 'plain'))).length > 0,
      'precondition: a plain-path clone hardlinks objects here');

    await seedSettings({ plugins: { libraryDirs: [C] } });
    await dropEntryIn(C, 'code-kanban.json', { id: 'code-kanban', name: 'Kanban', repo: 'catalog:repos/code-kanban.git' });
    const lib = createPluginLibrary();
    const res = await lib.install('code-kanban');
    const target = path.join(env.root, '.plugins', 'code-kanban');
    assert.equal(res.path, target);
    assert.deepEqual(await hardlinkedObjects(target), [], 'the install shares no object files with the mirror');
    const { stdout: origin } = await run('git', ['-C', target, 'remote', 'get-url', 'origin']);
    assert.equal(origin.trim(), mirror, 'git was handed the local path (with --no-local)');

    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v2');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v2');
    await git(seedDir, 'push', '-q', 'origin', 'main');

    const row = (await lib.list()).entries.find(r => r.id === 'code-kanban');
    assert.equal(row.installed, true);
    assert.equal(row.installedAs, 'code-kanban');
    assert.equal(row.behind, 1);
    assert.equal(row.updateAvailable, true);

    await lib.update('code-kanban');
    assert.equal(await fs.readFile(path.join(target, 'file.txt'), 'utf8'), 'v2');
  } finally {
    await env.restore();
    await rmrf(C);
    await rmrf(seedDir);
    await rmrf(scratch);
  }
});

test('install/list/update: a git bundle mirror installs, reports behind and updates when the bundle is regenerated', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  const seedDir = await mkdtemp('lib-seed-');
  try {
    // Uppercase suffix: the strip is case-insensitive, so this is still the
    // same install as the GitHub `code-kanban` entry.
    const bundle = path.join(C, 'repos', 'code-kanban.BUNDLE');
    await fs.mkdir(path.dirname(bundle), { recursive: true });
    await git(seedDir, '-c', 'init.defaultBranch=main', 'init', '-q');
    await git(seedDir, 'config', 'user.email', 'test@test');
    await git(seedDir, 'config', 'user.name', 'test');
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v1');
    await git(seedDir, 'add', '-A');
    await git(seedDir, 'commit', '-q', '-m', 'v1');
    await git(seedDir, 'bundle', 'create', '-q', bundle, '--all');

    await seedSettings({ plugins: { libraryDirs: [C] } });
    await dropEntryIn(C, 'code-kanban.json', { id: 'code-kanban', name: 'Kanban', repo: 'catalog:repos/code-kanban.BUNDLE' });
    const lib = createPluginLibrary();
    const res = await lib.install('code-kanban');
    assert.equal(res.name, 'code-kanban', 'the .BUNDLE suffix is stripped like .git, case-insensitively');
    const target = path.join(env.root, '.plugins', 'code-kanban');
    assert.equal(await fs.readFile(path.join(target, 'file.txt'), 'utf8'), 'v1');

    // An offline operator "updates" a bundle by regenerating it.
    await fs.writeFile(path.join(seedDir, 'file.txt'), 'v2');
    await git(seedDir, 'commit', '-q', '-am', 'v2');
    await git(seedDir, 'bundle', 'create', '-q', bundle, '--all');

    const row = (await lib.list()).entries.find(r => r.id === 'code-kanban');
    assert.equal(row.installedAs, 'code-kanban');
    assert.equal(row.behind, 1);
    assert.equal(row.updateAvailable, true);

    await lib.update('code-kanban');
    assert.equal(await fs.readFile(path.join(target, 'file.txt'), 'utf8'), 'v2');
  } finally {
    await env.restore();
    await rmrf(C);
    await rmrf(seedDir);
  }
});

test('install(): the project name strips only a TERMINAL .git/.bundle, case-insensitively', async (t) => {
  for (const [repo, expected] of [
    ['catalog:repos/code-kanban.GIT', 'code-kanban'],
    ['catalog:repos/code-kanban.git.bak', 'code-kanban.git.bak'],
  ]) {
    await t.test(`${repo} -> ${expected}`, async () => {
      const env = await makePluginRoot();
      try {
        await dropLibraryEntry('x.json', { id: 'x', name: 'X', repo });
        const lib = createPluginLibrary({
          _cloneImpl: async (url, destDir) => { await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
        });
        assert.equal((await lib.install('x')).name, expected);
      } finally {
        await env.restore();
      }
    });
  }
});

test('list(): precedence — configured dirs override the store dir, in array order', async (t) => {
  // D1 sorts AFTER D2 by path, so array order and path order disagree.
  async function scenario(order, expected, { withD2 = true } = {}) {
    const env = await makePluginRoot();
    const D1 = await mkdtemp('lib-z-');
    const D2 = await mkdtemp('lib-a-');
    try {
      const dirs = { D1, D2 };
      await seedSettings({ plugins: { libraryDirs: order.map(k => dirs[k]) } });
      await dropLibraryEntry('x.json', { id: 'x', name: 'L', repo: 'https://example.com/o/x' });
      await dropEntryIn(D1, 'x.json', { id: 'x', name: 'D1', repo: 'https://example.com/o/x' });
      if (withD2) await dropEntryIn(D2, 'x.json', { id: 'x', name: 'D2', repo: 'https://example.com/o/x' });
      const rows = (await createPluginLibrary().list()).entries.filter(r => r.id === 'x');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, expected);
    } finally {
      await env.restore();
      await rmrf(D1);
      await rmrf(D2);
    }
  }
  await t.test('a [D1, D2] -> D2', () => scenario(['D1', 'D2'], 'D2'));
  await t.test('b [D2, D1] -> D1', () => scenario(['D2', 'D1'], 'D1'));
  await t.test('c store + [D1] -> D1', () => scenario(['D1'], 'D1', { withD2: false }));
});

test('list(): duplicate ids within one dir — sorted filename order, last wins', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    for (let i = 0; i < 20; i++) {
      const f = `d${String(i).padStart(2, '0')}.json`;
      await dropEntryIn(C, f, { id: 'dup', name: f, repo: 'https://example.com/o/dup' });
    }
    const row = (await createPluginLibrary().list()).entries.find(r => r.id === 'dup');
    assert.equal(row.name, 'd19.json');
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('list(): builtinLibrary:false suppresses the built-ins; drop-ins still serve', async (t) => {
  await t.test('a configured entry only', async () => {
    const env = await makePluginRoot();
    const C = await mkdtemp('lib-cat-');
    try {
      await seedSettings({ plugins: { libraryDirs: [C], builtinLibrary: false } });
      await dropEntryIn(C, 'mine.json', { id: 'only-mine', name: 'Mine', repo: 'catalog:repos/mine.git' });
      const ids = (await createPluginLibrary().list()).entries.map(r => r.id);
      assert.deepEqual(ids, ['only-mine']);
    } finally {
      await env.restore();
      await rmrf(C);
    }
  });
  await t.test('b a store-dir override of a built-in id remains', async () => {
    const env = await makePluginRoot();
    const C = await mkdtemp('lib-cat-');
    try {
      await seedSettings({ plugins: { libraryDirs: [C], builtinLibrary: false } });
      await dropEntryIn(C, 'mine.json', { id: 'only-mine', name: 'Mine', repo: 'catalog:repos/mine.git' });
      await dropLibraryEntry('code-share.json', { id: 'code-share', name: 'My CS', repo: 'https://example.com/fork/code-share' });
      const rows = (await createPluginLibrary().list()).entries;
      assert.deepEqual(rows.map(r => r.id).sort(), ['code-share', 'only-mine']);
      assert.equal(rows.find(r => r.id === 'code-share').name, 'My CS');
    } finally {
      await env.restore();
      await rmrf(C);
    }
  });
});

test('list(): a relative libraryDirs element is dropped, not resolved against the cwd', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await dropEntryIn(C, 'rel.json', { id: 'rel-entry', name: 'Rel', repo: 'https://example.com/o/rel' });
    await seedSettings({ plugins: { libraryDirs: [path.relative(process.cwd(), C)] } });
    const { entries, skipped } = await createPluginLibrary().list();
    assert.ok(!entries.some(r => r.id === 'rel-entry'));
    assert.deepEqual(skipped, []);
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('list(): each skip names the directory it was read from', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    await fs.mkdir(libraryDir(), { recursive: true });
    await fs.writeFile(path.join(libraryDir(), 'broken.json'), '{ not json');
    await fs.writeFile(path.join(C, 'broken.json'), '{ not json');
    const { skipped } = await createPluginLibrary().list();
    assert.equal(skipped.length, 2);
    assert.ok(skipped.every(s => s.file === 'broken.json' && s.reason.length > 0));
    assert.deepEqual(skipped.map(s => s.dir).sort(), [libraryDir(), C].sort());
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('list(): a missing configured dir is reported in skipped with file:null; built-ins still serve', async () => {
  const env = await makePluginRoot();
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    // The built-in set is DATA, so compare against the same catalog read with no
    // configured dir rather than against a fixed count. That baseline has to come
    // from a second root: settings are cached per settings path (loadSync), so a read
    // taken in this store before seedSettings would answer from the empty cache
    // afterwards and this seed would never be seen.
    const plain = await makePluginRoot();
    let baseline;
    try { baseline = (await createPluginLibrary().list()).entries.map(r => r.id).sort(); }
    finally { await plain.restore(); }

    const gone = path.join(env.root, 'not-mounted');
    await seedSettings({ plugins: { libraryDirs: [gone] } });
    const { entries, skipped } = await createPluginLibrary().list();
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].dir, gone);
    assert.equal(skipped[0].file, null);
    assert.match(skipped[0].reason, /unreadable/);
    assert.deepEqual(entries.map(r => r.id).sort(), baseline,
      'an unreadable configured dir suppresses none of the built-ins');
  } finally {
    console.warn = origWarn;
    await env.restore();
  }
});

test('list()/install(): a mirror entry is the same install as the GitHub one (name from the resolved URL)', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    await env.addProject('code-kanban');
    await dropEntryIn(C, 'kanban-mirror.json', { id: 'kanban-mirror', name: 'Mirror', repo: 'catalog:repos/code-kanban.git' });
    const cloneCalls = [];
    const lib = createPluginLibrary({ _cloneImpl: async (url) => { cloneCalls.push(url); return { code: 0, stdout: '', stderr: '' }; } });
    const row = (await lib.list()).entries.find(r => r.id === 'kanban-mirror');
    assert.equal(row.installed, true);
    assert.equal(row.installedAs, 'code-kanban');
    await rejectsWithStatus(lib.install('kanban-mirror'), 409);
    assert.deepEqual(cloneCalls, []);
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('update(): a relative-repo entry pulls the project named by the resolved URL', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    const registered = await env.addProject('code-kanban');
    await dropEntryIn(C, 'kanban-mirror.json', { id: 'kanban-mirror', name: 'Mirror', repo: 'catalog:repos/code-kanban.git' });
    const pulls = [];
    const lib = createPluginLibrary({ _pullImpl: async (cwd) => { pulls.push(cwd); return { code: 0, stdout: '', stderr: '' }; } });
    await lib.update('kanban-mirror');
    assert.deepEqual(pulls, [registered]);
  } finally {
    await env.restore();
    await rmrf(C);
  }
});

test('install(): a refused repo, an unconvertible file: URL and an invalid derived name are all synchronous validation — onValidated never fires', async () => {
  const env = await makePluginRoot();
  try {
    await dropLibraryEntry('bad.json', { id: 'bad', name: 'Bad', repo: 'git@github.com:org/bad.git' });
    // Resolves fine, but the last segment `my%20repo` is not a valid project name.
    await dropLibraryEntry('ugly.json', { id: 'ugly', name: 'Ugly', repo: 'catalog:repos/my%20repo.git' });
    // A literal % in a mount path: new URL() accepts it, fileURLToPath does not.
    await dropLibraryEntry('pct.json', { id: 'pct', name: 'Pct', repo: 'file:///mnt/vol/50%/code-kanban.git' });
    let validated = 0;
    const cloneCalls = [];
    const lib = createPluginLibrary({ _cloneImpl: async (url) => { cloneCalls.push(url); return { code: 0, stdout: '', stderr: '' }; } });
    await rejectsWithStatus(lib.install('bad', { onValidated: () => { validated++; } }), 400);
    await rejectsWithStatus(lib.install('ugly', { onValidated: () => { validated++; } }), 400);
    const pct = await rejectsWithStatus(lib.install('pct', { onValidated: () => { validated++; } }), 400);
    assert.match(pct.message, /malformed percent-escape.*%25/);
    assert.equal(validated, 0);
    assert.deepEqual(cloneCalls, []);
  } finally {
    await env.restore();
  }
});

test('list(): an entry whose repo or derived name is refused is omitted from entries and reported in skipped', async () => {
  const env = await makePluginRoot();
  const C = await mkdtemp('lib-cat-');
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    await seedSettings({ plugins: { libraryDirs: [C] } });
    await dropLibraryEntry('bad.json', { id: 'bad-entry', name: 'Bad', repo: 'ftp://example.com/o/bad' });
    await dropEntryIn(C, 'pct.json', { id: 'pct-entry', name: 'Pct', repo: 'file:///mnt/vol/50%/code-kanban.git' });
    await dropEntryIn(C, 'ugly.json', { id: 'ugly-entry', name: 'Ugly', repo: 'catalog:repos/my%20repo.git' });
    const { entries, skipped } = await createPluginLibrary().list();
    const ids = entries.map(r => r.id);
    for (const id of ['bad-entry', 'pct-entry', 'ugly-entry']) assert.ok(!ids.includes(id), `${id} has no installable row`);
    const by = Object.fromEntries(skipped.map(sk => [sk.file, sk]));
    assert.equal(by['bad.json'].dir, libraryDir());
    assert.match(by['bad.json'].reason, /unsupported repo URL scheme/);
    assert.equal(by['pct.json'].dir, C);
    assert.match(by['pct.json'].reason, /%25/);
    assert.equal(by['ugly.json'].dir, C);
    assert.match(by['ugly.json'].reason, /invalid project name/);
    assert.equal(skipped.length, 3);
  } finally {
    console.warn = origWarn;
    await env.restore();
    await rmrf(C);
  }
});

test('list()/install(): a refused override still takes its id — no built-in row, and install is the override\'s 400', async () => {
  const env = await makePluginRoot();
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    await dropLibraryEntry('code-share.json', { id: 'code-share', name: 'Broken', repo: 'file:///a%2Fb/code-share.git' });
    const cloneCalls = [];
    const lib = createPluginLibrary({ _cloneImpl: async (url) => { cloneCalls.push(url); return { code: 0, stdout: '', stderr: '' }; } });
    const { entries, skipped } = await lib.list();
    assert.ok(!entries.some(r => r.id === 'code-share'), 'the list and install agree on which entry owns the id');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].file, 'code-share.json');
    const e = await rejectsWithStatus(lib.install('code-share'), 400);
    assert.match(e.message, /encoded '\/'/);
    assert.deepEqual(cloneCalls, []);
  } finally {
    console.warn = origWarn;
    await env.restore();
  }
});

test('update(): a CRLF working tree of cc-generated files (core.autocrlf=true, LF blobs) is proven generated and the pull succeeds', async () => {
  const env = await makePluginRoot();
  const r = await setupConventionsRepo(env);
  try {
    await git(r.clone, 'config', 'core.autocrlf', 'true');
    await fs.rm(path.join(r.clone, 'CLAUDE.md'));
    await fs.rm(path.join(r.clone, 'CONVENTIONS.md'));
    await git(r.clone, 'checkout', '--', 'CLAUDE.md', 'CONVENTIONS.md');
    assert.match(await r.read('CONVENTIONS.md'), /\r\n/, 'precondition: CRLF checkout');
    await r.regenerate();
    const before = await r.snapshot();
    assert.equal(before.local, '@CONVENTIONS.md\n', 'precondition: the import file is cc\'s new write');
    await r.pushUpstream({ 'file.txt': 'v2' });

    await createPluginLibrary().update('code-x');
    assert.equal(await r.head(), await r.remoteHead());
    assert.equal(await r.read('file.txt'), 'v2');
    assert.deepEqual(await r.snapshot(), before);
  } finally {
    await r.cleanup();
    await env.restore();
  }
});

test('list(): an infoBranch reaches the row; an unusable one is a notice on an entry that still installs', async () => {
  const env = await makePluginRoot();
  try {
    const drop = (id, infoBranch) => dropLibraryEntry(`${id}.json`, { id, name: id, repo: `https://example.com/org/${id}`, infoBranch });
    await drop('paged', 'pages/info');
    const unusable = { spaced: 'a b', empty: '', nul: 'a\0b', number: 7, nothing: null };
    for (const [id, value] of Object.entries(unusable)) await drop(id, value);
    const lib = createPluginLibrary({
      _cloneImpl: async (_url, destDir) => { await fs.mkdir(destDir, { recursive: true }); return { code: 0, stdout: '', stderr: '' }; },
    });

    const { entries, skipped, notices } = await lib.list();
    assert.equal(entries.find(r => r.id === 'paged').infoBranch, 'pages/info');
    assert.deepEqual(skipped, []);
    assert.equal(notices.length, Object.keys(unusable).length);
    for (const id of Object.keys(unusable)) {
      const row = entries.find(r => r.id === id);
      assert.ok(row, `${id} keeps its row`);
      assert.equal('infoBranch' in row, false, `${id} carries no infoBranch`);
      assert.ok(notices.some(n => n.startsWith(path.join(libraryDir(), `${id}.json`))), `${id}'s file is named`);
    }
    assert.equal((await lib.install('spaced')).project, 'spaced');
  } finally {
    await env.restore();
  }
});

test('list(): the infoBranch of an overridden entry is not reported', async () => {
  const env = await makePluginRoot();
  try {
    await dropLibraryEntry('1.json', { id: OWN_ID, name: 'Old', repo: OWN_REPO, infoBranch: 'a b' });
    await dropLibraryEntry('2.json', { id: OWN_ID, name: 'New', repo: OWN_REPO });
    const { entries, notices } = await createPluginLibrary().list();
    assert.equal(ownRow(entries).name, 'New');
    assert.deepEqual(notices, []);
  } finally {
    await env.restore();
  }
});

test('list(): a drop-in\'s category and icon reach the row, the category with its whitespace normalised', async () => {
  const env = await makePluginRoot();
  try {
    await dropOwnEntry({ category: '  Plan  &\n track ', icon: 'rocket' });
    await dropLibraryEntry('bare.json', { id: 'bare', name: 'Bare', repo: 'https://example.com/org/bare' });
    const { entries, skipped, notices } = await createPluginLibrary().list();
    assert.equal(ownRow(entries).category, 'Plan & track');
    assert.equal(ownRow(entries).icon, 'rocket');
    const bare = entries.find(r => r.id === 'bare');
    assert.ok(bare, 'a file without the fields still loads');
    assert.equal('category' in bare, false);
    assert.equal('icon' in bare, false);
    assert.deepEqual(skipped, []);
    assert.deepEqual(notices, []);
  } finally {
    await env.restore();
  }
});

test('list(): an unusable category or icon is a notice, and the entry stays without it', async () => {
  const env = await makePluginRoot();
  try {
    const unusable = { blankcat: { category: '  ' }, numcat: { category: 7 }, nocat: { category: null }, noicon: { icon: 'rocket-ship' }, numicon: { icon: 7 } };
    for (const [id, over] of Object.entries(unusable)) await dropLibraryEntry(`${id}.json`, { id, name: id, repo: `https://example.com/org/${id}`, ...over });
    const { entries, skipped, notices } = await createPluginLibrary().list();
    assert.equal(notices.length, Object.keys(unusable).length);
    for (const [id, over] of Object.entries(unusable)) {
      const [field] = Object.keys(over);
      const row = entries.find(r => r.id === id);
      assert.ok(row, `${id} keeps its row`);
      assert.equal(field in row, false, `${id} carries no ${field}`);
      assert.ok(notices.some(n => n.startsWith(`${path.join(libraryDir(), `${id}.json`)}: ${field} `)), `${id}'s file and field are named`);
    }
    assert.deepEqual(skipped, []);
  } finally {
    await env.restore();
  }
});

test('list(): the unusable category and icon of an overridden entry are not reported', async () => {
  const env = await makePluginRoot();
  try {
    await dropLibraryEntry('1.json', { id: OWN_ID, name: 'Old', repo: OWN_REPO, category: '', icon: 'nope' });
    await dropLibraryEntry('2.json', { id: 'other', name: 'Other', repo: 'https://example.com/org/other', category: '' });
    await dropLibraryEntry('3.json', { id: OWN_ID, name: 'New', repo: OWN_REPO });
    const { entries, notices } = await createPluginLibrary().list();
    assert.equal(ownRow(entries).name, 'New');
    assert.equal(notices.length, 1, 'only the entry that is offered is reported');
    assert.ok(notices[0].startsWith(path.join(libraryDir(), '2.json')));
  } finally {
    await env.restore();
  }
});

test('info(): the entry\'s own repo is asked — a URL as remote, a file: or catalog: repo as a local path', async () => {
  const env = await makePluginRoot();
  try {
    const opened = [];
    const kept = [];
    const lib = createPluginLibrary({
      _infoPages: {
        prune: async (keep) => { kept.push(keep); }, idle: async () => {},
        open: async (src) => { opened.push(src); return { commit: 'c', markdown: '', images: [] }; },
        image: async () => { throw new Error('not asked'); },
      },
    });
    const expected = [
      ['remote', 'https://example.com/org/remote', { source: 'https://example.com/org/remote', local: false, branch: 'remote-info' }],
      ['file', fileUrl(env.root, 'x.git'), { source: path.join(env.root, 'x.git'), local: true, branch: 'file-info' }],
      ['cat', 'catalog:y.bundle', { source: path.join(libraryDir(), 'y.bundle'), local: true, branch: 'cat-info' }],
    ];
    for (const [id, repo] of expected) await dropLibraryEntry(`${id}.json`, { id, name: id, repo, infoBranch: `${id}-info` });
    // Neither can have a cache: no branch, and a repo that is refused.
    await dropLibraryEntry('plain.json', { id: 'plain', name: 'Plain', repo: 'https://example.com/org/plain' });
    await dropLibraryEntry('bad.json', { id: 'bad', name: 'Bad', repo: 'ssh://example.com/x', infoBranch: 'info' });

    for (const [id] of expected) await lib.info(id);
    const sources = expected.map(([, , src]) => src);
    assert.deepEqual(opened, sources);
    const bySource = (a, b) => (a.source < b.source ? -1 : 1);
    // The built-in entries that name cc-info are kept too, so they are left out of the comparison.
    for (const keep of kept) assert.deepEqual(keep.filter(k => k.branch !== 'cc-info').sort(bySource), [...sources].sort(bySource));
  } finally {
    await env.restore();
  }
});
