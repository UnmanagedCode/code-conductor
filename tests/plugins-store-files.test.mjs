import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createPluginHost } from '../src/plugins/registry.ts';
import { createPluginStore } from '../src/plugins/store.ts';
import { pidAlive } from '../src/plugins/ports.ts';
import { orchStoreRoot, writeFileAtomic } from '../src/projects.ts';
import { makePluginRoot, stopHosts } from './plugin-helpers.mjs';

// Characterization pin for the ON-DISK envelopes of the two persisted files
// the plugin host owns:
//
//   <orchStoreRoot()>/plugins/registry.json  {plugins: {<id>: {project, enabled, activeVersion, autoStart}}}
//   <orchStoreRoot()>/plugins/runtime.json   {<id>: {pid, pgid, port, startedAt, gitHead}}
//
// Existing coverage only round-trips this state through the same code that
// wrote it (a second host sees the first host's enable), so a change to the
// envelope — a renamed key, a dropped nesting level, a reset record — would
// stay invisible. These assertions read the raw JSON instead.
//
// Every expected shape is HAND-TYPED. A shape derived from the file it is
// checking would pin nothing.

const registryFile = () => path.join(orchStoreRoot(), 'plugins', 'registry.json');
const runtimeFile = () => path.join(orchStoreRoot(), 'plugins', 'runtime.json');

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

test('registry.json envelope: enable + setActiveVersion, then disable retains project and pin', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    await host.enable('fake-plugin');
    await host.setActiveVersion('fake-plugin', { type: 'main' });

    assert.deepEqual(await readJson(registryFile()), {
      plugins: {
        'fake-plugin': { project: 'aplug', enabled: true, activeVersion: { type: 'main' }, autoStart: false },
      },
    }, 'the registry.json envelope is {plugins:{<id>:{project, enabled, activeVersion, autoStart}}}');

    // disable is a flag flip, not a record reset — losing `activeVersion` here
    // would silently unpin a worktree-pinned plugin on the next enable.
    await host.disable('fake-plugin');
    assert.deepEqual(await readJson(registryFile()), {
      plugins: {
        'fake-plugin': { project: 'aplug', enabled: false, activeVersion: { type: 'main' }, autoStart: false },
      },
    });
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('runtime.json record shape after a start', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    await host.enable('fake-plugin');
    await host.ensureStarted('fake-plugin');

    const runtime = await readJson(runtimeFile());
    assert.deepEqual(Object.keys(runtime), ['fake-plugin']);
    assert.deepEqual(Object.keys(runtime['fake-plugin']).sort(),
      ['gitHead', 'pgid', 'pid', 'port', 'startedAt'],
      'describeRow, runtimeInfo and mcpBridge.portFor all read these keys by name');
    const rec = runtime['fake-plugin'];
    assert.equal(typeof rec.pid, 'number');
    assert.equal(typeof rec.pgid, 'number');
    assert.equal(typeof rec.port, 'number');
    assert.equal(typeof rec.startedAt, 'string');
    assert.equal(rec.gitHead, null, 'the tmp project copy is not a git repo');
  } finally {
    await stopHosts(host);
    await env.restore();
  }
});

// Adopt-don't-drain has two halves. The in-memory half (the row goes back to
// 'stopped') is covered elsewhere; the PERSISTENCE half — writing the pruned
// record set back out — is not, so an adopt pass that forgot to save would
// leave a resurrectable dead record on disk and still pass today.
//
// The dead record is HAND-WRITTEN rather than produced by killing a child this
// process started: a host that spawned the child also owns the supervisor exit
// handler, which clears runtime.json on its own and would mask a broken adopt.
// A record left behind by a previous conductor process (which is exactly what
// adopt exists for) has no such handler.
test('adopt clears an orphaned dead record FROM DISK', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    assert.ok(dead && !pidAlive(dead), 'the fabricated pid is genuinely dead');

    await fs.mkdir(path.dirname(registryFile()), { recursive: true });
    await fs.writeFile(registryFile(), JSON.stringify({
      plugins: { 'fake-plugin': { project: 'aplug', enabled: true, activeVersion: { type: 'main' } } },
    }));
    await fs.writeFile(runtimeFile(), JSON.stringify({
      'fake-plugin': { pid: dead, pgid: dead, port: 1, startedAt: new Date().toISOString(), gitHead: null },
    }));

    assert.equal((await host.list()).find(r => r.id === 'fake-plugin').state, 'stopped');
    assert.deepEqual(await readJson(runtimeFile()), {},
      'the stale record is written out as cleared, not just dropped in memory');
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('adopt leaves a LIVE record on disk untouched', async () => {
  const env = await makePluginRoot();
  const host1 = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    await host1.enable('fake-plugin');
    await host1.ensureStarted('fake-plugin');
    const { pid } = await host1.status('fake-plugin');

    const before = await readJson(runtimeFile());
    const host2 = createPluginHost();
    assert.equal((await host2.list()).find(r => r.id === 'fake-plugin').state, 'ready');
    assert.deepEqual(await readJson(runtimeFile()), before,
      'adopting a live child must not rewrite or clear its record');
    assert.ok(pidAlive(pid), 'the adopted child is still running');
  } finally {
    await stopHosts(host1);
    await env.restore();
  }
});

// exits.json {<id>: ExitRecord[]}, newest first, capped; independent of runtime.json.
const exitsFile = () => path.join(orchStoreRoot(), 'plugins', 'exits.json');
const exitRec = (pid) => ({
  pid, startedAt: '2026-01-01T00:00:00.000Z', at: '2026-01-01T00:01:00.000Z', how: 'exit',
  code: 1, signal: null, stopRequested: false, lastAliveAt: null,
});

test('exits.json envelope: newest first, capped per id, and concurrent recordExits both land', async () => {
  const env = await makePluginRoot();
  try {
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    // Not awaited one by one: the last write must carry the newest state.
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.recordExit('fake-plugin', exitRec(i + 1))));
    const onDisk = await readJson(exitsFile());
    assert.deepEqual(Object.keys(onDisk), ['fake-plugin']);
    assert.equal(onDisk['fake-plugin'].length, 10, 'capped at ten per plugin');
    assert.equal(onDisk['fake-plugin'][0].pid, 12, 'newest first');
    assert.equal(onDisk['fake-plugin'][9].pid, 3);
    assert.deepEqual(Object.keys(onDisk['fake-plugin'][0]).sort(),
      ['at', 'code', 'how', 'lastAliveAt', 'pid', 'signal', 'startedAt', 'stopRequested']);
    assert.deepEqual(store.exits('fake-plugin'), onDisk['fake-plugin']);
  } finally { await env.restore(); }
});

test('a corrupt exits.json is preserved as .corrupt and reported as a notice', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(exitsFile()), { recursive: true });
    await fs.writeFile(exitsFile(), '{not json');
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.equal(await fs.readFile(`${exitsFile()}.corrupt`, 'utf8'), '{not json');
    assert.deepEqual(store.exits('fake-plugin'), []);
    assert.equal(store.notices().some(n => n.file === 'exits.json' && n.backup), true);
  } finally { await env.restore(); }
});

test('a wrong-shaped exits.json is dropped per id with a notice, never thrown at a reader', async () => {
  const env = await makePluginRoot();
  try {
    const good = { pid: 1, startedAt: 'a', at: 'b', how: 'exit', code: 1, signal: null, stopRequested: false, lastAliveAt: null };
    await fs.mkdir(path.dirname(exitsFile()), { recursive: true });
    await fs.writeFile(exitsFile(), JSON.stringify({ 'fake-plugin': 'x', mixed: [good, 7, null], fine: [good] }));
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.deepEqual(store.exits('fake-plugin'), []);
    assert.deepEqual(store.exits('mixed'), [good], 'only the well-formed entries survive');
    assert.deepEqual(store.exits('fine'), [good]);
    assert.ok(store.notices().some(n => n.file === 'exits.json'), 'the drop is reported');
  } finally { await env.restore(); }
});

// tools.json {<id>: {tools, reportedAt}} — the last tools set each dynamic plugin's backend reported.
const toolsFile = () => path.join(orchStoreRoot(), 'plugins', 'tools.json');
const reported = (name) => ({ name, description: `tool ${name}`, inputSchema: { type: 'object' }, audience: 'all' });

// PINS: commitReportedTools persists {<id>: {tools, reportedAt}} and a fresh store's load() serves the same set back.
test('tools.json envelope after commitReportedTools, and a fresh store loads the same set', async () => {
  const env = await makePluginRoot();
  try {
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.equal(store.reportedTools('dyn'), undefined, 'nothing reported yet');
    assert.equal(await store.commitReportedTools('dyn', [reported('a'), reported('b')], () => true), true);
    const onDisk = await readJson(toolsFile());
    assert.deepEqual(Object.keys(onDisk), ['dyn']);
    assert.deepEqual(Object.keys(onDisk.dyn).sort(), ['reportedAt', 'tools']);
    assert.deepEqual(onDisk.dyn.tools, [reported('a'), reported('b')]);
    assert.ok(!Number.isNaN(Date.parse(onDisk.dyn.reportedAt)), 'reportedAt is a timestamp');
    // An empty set is a set: kept, distinct from "none reported".
    await store.commitReportedTools('empty', [], () => true);

    const fresh = createPluginStore({ onRegistryChange() {} });
    await fresh.load();
    assert.deepEqual(fresh.reportedTools('dyn'), [reported('a'), reported('b')]);
    assert.deepEqual(fresh.reportedTools('empty'), []);
    assert.equal(fresh.reportedTools('other'), undefined);
  } finally { await env.restore(); }
});

// PINS: a corrupt tools.json is moved aside as .corrupt with a notice, like the other store files.
test('a corrupt tools.json is preserved as .corrupt and reported as a notice', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(toolsFile()), { recursive: true });
    await fs.writeFile(toolsFile(), '{not json');
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.equal(await fs.readFile(`${toolsFile()}.corrupt`, 'utf8'), '{not json');
    assert.equal(store.reportedTools('dyn'), undefined);
    assert.equal(store.notices().some(n => n.file === 'tools.json' && n.backup), true);
  } finally { await env.restore(); }
});

// PINS: an id whose stored set fails report validation is dropped with a notice naming it; the other ids are kept.
test('a malformed tools.json entry is dropped with a notice while the others are kept', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(toolsFile()), { recursive: true });
    await fs.writeFile(toolsFile(), JSON.stringify({
      good: { tools: [reported('a')], reportedAt: '2026-01-01T00:00:00.000Z' },
      bad: { tools: [{ name: 'bad name', description: 'd', inputSchema: { type: 'object' } }], reportedAt: 'x' },
      shapeless: 7,
    }));
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.deepEqual(store.reportedTools('good'), [reported('a')]);
    assert.equal(store.reportedTools('bad'), undefined);
    assert.equal(store.reportedTools('shapeless'), undefined);
    const notes = store.notices().filter(n => n.file === 'tools.json');
    assert.ok(notes.some(n => n.reason.startsWith('bad: ') && n.reason.endsWith('; dropped') && n.backup === null), JSON.stringify(notes));
    assert.ok(notes.some(n => n.reason.startsWith('shapeless: ')), JSON.stringify(notes));
  } finally { await env.restore(); }
});

// PINS: reportedTools hands out a copy — mutating it does not change the stored set.
test('reportedTools returns a copy', async () => {
  const env = await makePluginRoot();
  try {
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    await store.commitReportedTools('dyn', [reported('a')], () => true);
    store.reportedTools('dyn').push(reported('b'));
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')]);
  } finally { await env.restore(); }
});

// PINS: a tools.json key that is not a plugin id (`__proto__`) is dropped with a notice and never becomes the
// map's prototype; an id naming an inherited Object member (`constructor`) reads as "none reported".
test('tools.json: prototype keys never reach the map', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(toolsFile()), { recursive: true });
    const entry = { tools: [reported('a')], reportedAt: '2026-01-01T00:00:00.000Z' };
    await fs.writeFile(toolsFile(), `{"__proto__": ${JSON.stringify(entry)}, "good": ${JSON.stringify(entry)}}`);
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.deepEqual(store.reportedTools('good'), [reported('a')]);
    for (const id of ['__proto__', 'tools', 'reportedAt', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.equal(store.reportedTools(id), undefined, id);
    }
    assert.ok(store.notices().some(n => n.file === 'tools.json' && n.reason.startsWith('__proto__: ')), JSON.stringify(store.notices()));
  } finally { await env.restore(); }
});

// PINS: a commit is all or nothing under its ownership predicate — refused up front it writes nothing; lost while
// tools.json is written, the file is put back and memory keeps the previous set.
test('commitReportedTools: no ownership, no change — in memory or on disk', async () => {
  const env = await makePluginRoot();
  try {
    let owner = true;
    const store = createPluginStore({ onRegistryChange() {}, _afterToolsWrite: () => { owner = false; } });
    await store.load();
    assert.equal(await store.commitReportedTools('dyn', [reported('a')], () => true), true);
    const before = await fs.readFile(toolsFile(), 'utf8');

    assert.equal(await store.commitReportedTools('dyn', [reported('b')], () => false), false);
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')]);
    assert.equal(await fs.readFile(toolsFile(), 'utf8'), before);

    owner = true;
    let checks = 0;
    assert.equal(await store.commitReportedTools('dyn', [reported('c')], () => { checks++; return owner; }), false);
    assert.equal(checks, 2, 'owned before the write, lost after it');
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')]);
    assert.deepEqual((await readJson(toolsFile())).dyn.tools, [reported('a')]);
  } finally { await env.restore(); }
});

// A tools.json writer whose calls fail by number (1-based), for the rollback paths.
const failingWrites = (failOn) => {
  const w = { calls: 0 };
  w.write = (file, text) => (failOn.includes(++w.calls) ? Promise.reject(new Error(`write ${w.calls} refused`)) : writeFileAtomic(file, text));
  return w;
};

// PINS (round 2, A3): a failed rollback write is retried — once it lands, the file holds the owned set again and no
// notice is raised.
test('commitReportedTools: a failed rollback write is retried', async () => {
  const env = await makePluginRoot();
  try {
    let owner = true;
    // Write 1: the owned commit; 2: the unowned commit; 3: its rollback (refused); 4: the retry.
    const writes = failingWrites([3]);
    const store = createPluginStore({ onRegistryChange() {}, _afterToolsWrite: () => { owner = false; }, _writeToolsFile: writes.write });
    await store.load();
    assert.equal(await store.commitReportedTools('dyn', [reported('a')], () => true), true);
    owner = true;
    assert.equal(await store.commitReportedTools('dyn', [reported('b')], () => owner), false);
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')]);
    assert.equal(writes.calls, 4, 'the refused rollback was retried once');
    assert.deepEqual((await readJson(toolsFile())).dyn.tools, [reported('a')], 'the retry put the file back');
    assert.deepEqual(store.notices().filter(n => n.file === 'tools.json'), []);
  } finally { await env.restore(); }
});

// PINS (round 2, A3): a rollback that fails twice is surfaced as a tools.json notice naming the plugin; memory keeps
// the owned set and the commit still reports false.
test('commitReportedTools: a rollback that fails twice raises a notice', async () => {
  const env = await makePluginRoot();
  try {
    let owner = true;
    const store = createPluginStore({ onRegistryChange() {}, _afterToolsWrite: () => { owner = false; }, _writeToolsFile: failingWrites([3, 4]).write });
    await store.load();
    assert.equal(await store.commitReportedTools('dyn', [reported('a')], () => true), true);
    owner = true;
    assert.equal(await store.commitReportedTools('dyn', [reported('b')], () => owner), false);
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')], 'memory keeps the owned set');
    assert.deepEqual((await readJson(toolsFile())).dyn.tools, [reported('b')], 'the file still holds the unowned set');
    const notes = store.notices().filter(n => n.file === 'tools.json');
    assert.equal(notes.length, 1, JSON.stringify(notes));
    assert.match(notes[0].reason, /^dyn: /);
    assert.match(notes[0].reason, /write 4 refused/);
    assert.equal(notes[0].backup, null);

    // PINS (round 3, B4): the next tools.json write that lands makes the file match memory again, and clears the notice.
    assert.equal(await store.commitReportedTools('other', [reported('c')], () => true), true);
    assert.deepEqual((await readJson(toolsFile())).dyn.tools, [reported('a')]);
    assert.deepEqual(store.notices().filter(n => n.file === 'tools.json'), []);
  } finally { await env.restore(); }
});

// PINS (round 2, D): an id naming an inherited Object member reads as absent from every persisted map, and a
// `__proto__` key in a store file never becomes a map's prototype.
test('registry, runtime and exits maps: prototype keys never reach a reader', async () => {
  const env = await makePluginRoot();
  try {
    const rec = { project: 'p', enabled: true, activeVersion: { type: 'main' }, autoStart: true };
    const run = { pid: 1, pgid: 1, port: 1, startedAt: 'a', gitHead: null };
    await fs.mkdir(path.dirname(registryFile()), { recursive: true });
    await fs.writeFile(registryFile(), `{"plugins": {"__proto__": ${JSON.stringify(rec)}, "good": ${JSON.stringify(rec)}}}`);
    await fs.writeFile(runtimeFile(), `{"__proto__": ${JSON.stringify(run)}}`);
    await fs.writeFile(exitsFile(), `{"__proto__": [${JSON.stringify(exitRec(1))}]}`);
    const store = createPluginStore({ onRegistryChange() {} });
    await store.load();
    assert.equal(store.get('good')?.project, 'p');
    for (const id of ['constructor', 'toString', 'hasOwnProperty', 'project', 'pid', 'length', 'map']) {
      assert.equal(store.get(id), undefined, `get(${id})`);
      assert.equal(store.has(id), false, `has(${id})`);
      assert.equal(store.isEnabled(id), false, `isEnabled(${id})`);
      assert.equal(store.autoStart(id), false, `autoStart(${id})`);
      assert.equal(store.runtimeRecord(id), undefined, `runtimeRecord(${id})`);
      assert.deepEqual(store.exits(id), [], `exits(${id})`);
    }
  } finally { await env.restore(); }
});

// PINS (round 4): a later rollback whose write lands also makes the file match memory again, and clears the
// rollback-failure notice — not only a later owned commit.
test('commitReportedTools: a later successful rollback clears the rollback-failure notice', async () => {
  const env = await makePluginRoot();
  try {
    let owner = true;
    // Write 1: owned commit; 2: unowned commit; 3, 4: its rollback and retry (refused); 5: a second unowned
    // commit; 6: its rollback (lands).
    const writes = failingWrites([3, 4]);
    const store = createPluginStore({ onRegistryChange() {}, _afterToolsWrite: () => { owner = false; }, _writeToolsFile: writes.write });
    await store.load();
    assert.equal(await store.commitReportedTools('dyn', [reported('a')], () => true), true);
    owner = true;
    assert.equal(await store.commitReportedTools('dyn', [reported('b')], () => owner), false);
    assert.equal(store.notices().filter(n => n.file === 'tools.json').length, 1, 'the notice is raised');

    owner = true;
    assert.equal(await store.commitReportedTools('dyn', [reported('c')], () => owner), false);
    assert.equal(writes.calls, 6, 'the second rollback wrote once and landed');
    assert.deepEqual(store.reportedTools('dyn'), [reported('a')]);
    assert.deepEqual((await readJson(toolsFile())).dyn.tools, [reported('a')], 'the file matches memory');
    assert.deepEqual(store.notices().filter(n => n.file === 'tools.json'), [], 'the notice is cleared');
  } finally { await env.restore(); }
});

// setup.json {<project>: SetupRecord} — the last setup run of each installed plugin.
const setupFile = () => path.join(orchStoreRoot(), 'plugins', 'setup.json');
const setupRec = (command, result = null) => ({
  entryId: 'owned', hook: 'postClone', command, startedAt: '2026-01-01T00:00:00.000Z', result,
});
const setupResult = { at: '2026-01-01T00:01:00.000Z', code: 1, tail: 'boom' };
const loadedStore = async () => {
  const store = createPluginStore({ onRegistryChange() {} });
  await store.load();
  return store;
};

test('setup.json envelope: concurrent saves land in order, a fresh store loads the same, null deletes', async () => {
  const env = await makePluginRoot();
  try {
    const store = await loadedStore();
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.recordSetup('proj', setupRec(`c${i}`, setupResult))));
    await store.recordSetup('gone', setupRec('x'));
    await store.recordSetup('gone', null);
    assert.deepEqual(await readJson(setupFile()), { proj: setupRec('c11', setupResult) });
    assert.deepEqual((await loadedStore()).setupRecord('proj'), setupRec('c11', setupResult));
    assert.equal(store.setupRecord('gone'), null);
  } finally { await env.restore(); }
});

test('a corrupt setup.json is preserved as .corrupt and reported as a notice', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(setupFile()), { recursive: true });
    await fs.writeFile(setupFile(), '{not json');
    const store = await loadedStore();
    assert.equal(await fs.readFile(`${setupFile()}.corrupt`, 'utf8'), '{not json');
    assert.equal(store.setupRecord('proj'), null);
    assert.equal(store.notices().some(n => n.file === 'setup.json' && n.backup), true);
  } finally { await env.restore(); }
});

test('a malformed setup.json record is dropped with a notice while the others are kept', async () => {
  const env = await makePluginRoot();
  try {
    const good = setupRec('c', setupResult);
    await fs.mkdir(path.dirname(setupFile()), { recursive: true });
    await fs.writeFile(setupFile(), JSON.stringify({
      good, text: 'x', hookless: { ...good, hook: 'other' }, unresulted: { ...good, result: { code: 'x' } },
    }));
    const store = await loadedStore();
    assert.deepEqual(store.setupRecord('good'), good);
    for (const name of ['text', 'hookless', 'unresulted']) {
      assert.equal(store.setupStatus(name), null);
      assert.ok(store.notices().some(n => n.file === 'setup.json' && n.reason.startsWith(`${name}:`)), name);
    }
  } finally { await env.restore(); }
});

test('a setup.json that is not an object is ignored with a notice', async () => {
  const env = await makePluginRoot();
  try {
    await fs.mkdir(path.dirname(setupFile()), { recursive: true });
    await fs.writeFile(setupFile(), '[]');
    const store = await loadedStore();
    assert.equal(store.setupRecord('0'), null);
    assert.ok(store.notices().some(n => n.file === 'setup.json'));
  } finally { await env.restore(); }
});

test('setup.json: prototype keys never reach a reader', async () => {
  const env = await makePluginRoot();
  try {
    const store = await loadedStore();
    for (const name of ['constructor', '__proto__', 'toString']) {
      assert.equal(store.setupRecord(name), null);
      assert.equal(store.setupStatus(name), null);
    }
  } finally { await env.restore(); }
});
