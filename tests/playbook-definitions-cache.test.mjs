// The definition cache behind loadPlaybooks (src/playbooks.ts → "definition
// cache"): every call revalidates the last result against a stat fingerprint
// of the files it was read from, plus the plugin records, and reloads on any
// difference.
//
// PINS:
//   * an unchanged set costs one stat batch and no read, and returns the same
//     result object;
//   * exactness: each kind of change is seen by the very next call;
//   * racy entries: a fingerprint taken within RACY_WINDOW_MS of a change is
//     never trusted;
//   * coalescing: concurrent calls share at most two batches, and a call that
//     starts after an edit never joins a batch that started before it;
//   * a non-ENOENT stat error takes the full load rather than the cache;
//   * time box: a revalidation that never settles is abandoned; a call queued
//     behind it, or arriving after it, gets a fresh one; and an abandoned batch
//     that completes late never makes the cache serve older content;
//   * the worker-tools gate warns a load-time rejection once per load result.
//
// The clock is pushed past RACY_WINDOW_MS for every test but the racy ones,
// so a green exactness test is the fingerprint's doing, not the racy guard's.

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  loadPlaybooks, setPluginPlaybooksProvider, _setDefinitionsClockForTest, RACY_WINDOW_MS, SEED_PLAYBOOK_IDS,
  DEFINITIONS_REVALIDATE_TIMEOUT_MS,
} from '../src/playbooks.ts';
import { HOOK_HTTP_TIMEOUT_S } from '../src/settings.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { createPlaybookGate } from '../src/mcp/playbookGate.ts';
import { CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { freshProjectsRoot } from './helpers.mjs';
import { OPEN_LEASE, bindRow } from './playbook-fixtures.mjs';
import { mkdtemp } from './tmpRegistry.mjs';

const def = (id, description) => ({
  id, name: id, description,
  entryStages: ['work'],
  stages: { work: { description: 'Work.', tools: { spawn_instance: 'allow' } } },
  transitions: [],
});

const overlay = () => path.join(orchStoreRoot(), 'playbooks');
const fileOf = (id) => path.join(overlay(), `${id}.json`);
const write = (id, description) => fsp.writeFile(fileOf(id), JSON.stringify(def(id, description)));
const descOf = (res, id) => res.playbooks.get(id)?.description;

// Spies on the fs.promises object src/playbooks.ts and src/fragmentCatalog.ts
// read through; each call passes through to the real fs.
function spyFs() {
  const spies = {
    stat: mock.method(fsp, 'stat'),
    readFile: mock.method(fsp, 'readFile'),
    readdir: mock.method(fsp, 'readdir'),
  };
  return {
    ...spies,
    reset: () => { for (const s of Object.values(spies)) s.mock.resetCalls(); },
  };
}

// The stat batch over an overlay of `n` playbook files: every seed, the store
// file, the overlay directory, each overlay file.
const batchSize = (n) => SEED_PLAYBOOK_IDS.length + 2 + n;

beforeEach(async () => {
  await freshProjectsRoot();
  await fsp.mkdir(overlay(), { recursive: true });
  setPluginPlaybooksProvider(null);
  _setDefinitionsClockForTest(() => Date.now() + 10 * RACY_WINDOW_MS);
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  setPluginPlaybooksProvider(null);
  _setDefinitionsClockForTest(null);
});

test('an unchanged definition set costs one stat batch and no read, and returns the same result', async () => {
  await write('alpha', 'a');
  await write('beta', 'b');
  const first = await loadPlaybooks();
  assert.equal(descOf(first, 'alpha'), 'a');
  const fsSpy = spyFs();
  const second = await loadPlaybooks();
  assert.equal(second, first, 'the cached result object');
  assert.equal(fsSpy.readFile.mock.callCount(), 0, 'no file read');
  assert.equal(fsSpy.readdir.mock.callCount(), 0, 'no directory listing');
  assert.equal(fsSpy.stat.mock.callCount(), batchSize(2), 'one stat per fingerprinted path');
});

// The overlay files' mtime before each change: a whole second, so restoring it
// with utimes (millisecond precision) reproduces it exactly.
const WHOLE_SECOND = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);

// One top-level test per change kind, so each row's red is its own.
const CHANGES = [
  {
    name: 'an overlay edit at the same size, mtime restored (only ctime moves)',
    async change() {
      const before = await fsp.stat(fileOf('alpha'));
      await write('alpha', 'z');
      await fsp.utimes(fileOf('alpha'), WHOLE_SECOND, WHOLE_SECOND);
      const after = await fsp.stat(fileOf('alpha'));
      assert.equal(after.size, before.size, 'precondition: same size');
      assert.equal(after.mtimeMs, before.mtimeMs, 'precondition: same mtime');
    },
    check: (res) => assert.equal(descOf(res, 'alpha'), 'z'),
  },
  {
    name: 'an overlay file added',
    change: () => write('gamma', 'g'),
    check: (res) => assert.equal(descOf(res, 'gamma'), 'g'),
  },
  {
    name: 'an overlay file removed',
    change: () => fsp.rm(fileOf('beta')),
    check: (res) => assert.equal(res.playbooks.has('beta'), false),
  },
  {
    name: 'an overlay file replaced by rename',
    async change() {
      const tmp = path.join(overlay(), 'alpha.json.tmp');
      await fsp.writeFile(tmp, JSON.stringify(def('alpha', 'r')));
      await fsp.rename(tmp, fileOf('alpha'));
    },
    check: (res) => assert.equal(descOf(res, 'alpha'), 'r'),
  },
  {
    name: 'the catalog store file appearing',
    change: () => fsp.writeFile(path.join(overlay(), 'custom.json'),
      JSON.stringify({ rules: [{ slug: 'stored', body: JSON.stringify(def('stored', 's')) }] })),
    check: (res) => assert.equal(descOf(res, 'stored'), 's'),
  },
];

for (const c of CHANGES) {
  test(`exactness: ${c.name} is seen by the very next call`, async () => {
    await write('alpha', 'a');
    await write('beta', 'b');
    for (const id of ['alpha', 'beta']) await fsp.utimes(fileOf(id), WHOLE_SECOND, WHOLE_SECOND);
    const first = await loadPlaybooks();
    await c.change();
    const next = await loadPlaybooks();
    assert.notEqual(next, first, 'a fresh result');
    c.check(next);
  });
}

test('exactness: a plugin body change is seen by the very next call', async () => {
  const rec = (description) => ({ id: 'acme/flow', slug: 'flow', plugin: 'acme', body: JSON.stringify(def('flow', description)) });
  let current = rec('one');
  setPluginPlaybooksProvider(async () => [current]);
  assert.equal(descOf(await loadPlaybooks(), 'acme/flow'), 'one');
  current = rec('two');
  assert.equal(descOf(await loadPlaybooks(), 'acme/flow'), 'two');
});

test('exactness: a plugin record whose slug alone changes is revalidated against the new slug', async () => {
  const body = JSON.stringify(def('flow', 'one'));
  let slug = 'flow';
  setPluginPlaybooksProvider(async () => [{ id: 'acme/flow', slug, plugin: 'acme', body }]);
  assert.equal(descOf(await loadPlaybooks(), 'acme/flow'), 'one');
  slug = 'renamed';
  const next = await loadPlaybooks();
  assert.equal(next.playbooks.has('acme/flow'), false, "the body's id no longer matches the slug");
  assert.ok(next.errors.some(e => e.id === 'acme/flow'));
});

test('exactness: a throwing plugin provider is reported by the very next call, and its recovery by the one after', async () => {
  const flow = { id: 'acme/flow', slug: 'flow', plugin: 'acme', body: JSON.stringify(def('flow', 'one')) };
  let fail = false;
  setPluginPlaybooksProvider(async () => { if (fail) throw new Error('host down'); return [flow]; });
  const ok = await loadPlaybooks();
  assert.equal(ok.errors.length, 0);
  fail = true;
  const down = await loadPlaybooks();
  assert.equal(down.playbooks.has('acme/flow'), false);
  assert.deepEqual(down.errors.map(e => e.id), ['plugins']);
  fail = false;
  const back = await loadPlaybooks();
  assert.equal(descOf(back, 'acme/flow'), 'one');
  assert.equal(back.errors.length, 0);
});

test('racy: a fingerprint taken within RACY_WINDOW_MS of a change is not trusted', async () => {
  await write('alpha', 'a');
  _setDefinitionsClockForTest(null); // the real clock: the file was written just now
  await loadPlaybooks();
  const fsSpy = spyFs();
  await loadPlaybooks();
  assert.ok(fsSpy.readFile.mock.callCount() > 0, 'a fresh change makes the next call reload');
  _setDefinitionsClockForTest(() => Date.now() + 10 * RACY_WINDOW_MS);
  await loadPlaybooks();
  fsSpy.reset();
  await loadPlaybooks();
  assert.equal(fsSpy.readFile.mock.callCount(), 0, 'once the window has passed, the fingerprint is trusted');
});

test('racy: a recent ctime alone makes the fingerprint untrusted', async () => {
  await write('alpha', 'a');
  const old = new Date(Date.now() - 10 * RACY_WINDOW_MS);
  await fsp.utimes(fileOf('alpha'), old, old); // mtime old, ctime now
  _setDefinitionsClockForTest(null);
  await loadPlaybooks();
  const fsSpy = spyFs();
  await loadPlaybooks();
  assert.ok(fsSpy.readFile.mock.callCount() > 0);
});

test('concurrency: 20 concurrent calls with no change cost at most two stat batches', async () => {
  await write('alpha', 'a');
  const first = await loadPlaybooks();
  const fsSpy = spyFs();
  const all = await Promise.all(Array.from({ length: 20 }, () => loadPlaybooks()));
  assert.ok(all.every(r => r === first), 'every caller gets the cached result');
  assert.equal(fsSpy.readFile.mock.callCount(), 0);
  assert.ok(fsSpy.stat.mock.callCount() <= 2 * batchSize(1),
    `at most two batches, got ${fsSpy.stat.mock.callCount()} stats for a batch of ${batchSize(1)}`);
});

test('coalescing: a call that starts after an edit is not served a batch that started before it', async (t) => {
  await write('alpha', 'a');
  await loadPlaybooks();
  // Each stat completes against the real fs at once, but its answer is held
  // until the gate opens — so the first batch's answers are pre-edit.
  const real = fsp.stat.bind(fsp);
  let open;
  const gate = new Promise(r => { open = r; });
  t.after(() => open()); // a throw before open() must not leave the batch parked for later tests
  mock.method(fsp, 'stat', async (...args) => { const st = await real(...args); await gate; return st; });
  const before = loadPlaybooks();
  await new Promise(r => setImmediate(r)); // let the first batch issue its stats
  await write('alpha', 'edited');
  const after = loadPlaybooks();
  open();
  assert.equal(descOf(await before, 'alpha'), 'a', 'precondition: the first batch answered pre-edit');
  assert.equal(descOf(await after, 'alpha'), 'edited');
});

test('a stat error other than ENOENT takes the full load, never the cached result', async () => {
  await write('alpha', 'a');
  await loadPlaybooks();
  await write('alpha', 'changed');
  const real = fsp.stat.bind(fsp);
  mock.method(fsp, 'stat', async (p, ...rest) => {
    if (p === fileOf('alpha')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return real(p, ...rest);
  });
  assert.equal(descOf(await loadPlaybooks(), 'alpha'), 'changed', 'the loader read the file');
  const readFile = mock.method(fsp, 'readFile');
  await loadPlaybooks();
  assert.ok(readFile.mock.callCount() > 0, 'nothing was cached while the stat fails');
});

test('time box: a revalidation that never settles is abandoned, and a call queued behind it gets a fresh one', async () => {
  await write('alpha', 'a');
  mock.timers.enable({ apis: ['setTimeout'] });
  const hung = mock.method(fsp, 'stat', () => new Promise(() => {}));
  const stuck = loadPlaybooks();
  const queued = loadPlaybooks();
  await new Promise(r => setImmediate(r)); // let the first batch issue its stats
  assert.ok(hung.mock.callCount() > 0, 'precondition: the first batch is parked on stat');
  hung.mock.restore(); // the queued batch, when it starts, gets the real fs
  mock.timers.tick(DEFINITIONS_REVALIDATE_TIMEOUT_MS);
  await assert.rejects(stuck, /did not settle/);
  assert.equal(descOf(await queued, 'alpha'), 'a');
});

test('time box: a call arriving after the box abandoned a batch starts a fresh revalidation', async () => {
  await write('alpha', 'a');
  mock.timers.enable({ apis: ['setTimeout'] });
  const hung = mock.method(fsp, 'stat', () => new Promise(() => {}));
  const stuck = loadPlaybooks();
  await new Promise(r => setImmediate(r));
  assert.ok(hung.mock.callCount() > 0, 'precondition: the batch is parked on stat');
  mock.timers.tick(DEFINITIONS_REVALIDATE_TIMEOUT_MS);
  await assert.rejects(stuck, /did not settle/);
  hung.mock.restore();
  mock.timers.reset(); // a real timer for the race below
  const late = await Promise.race([
    loadPlaybooks(),
    new Promise(r => setTimeout(() => r('still queued behind the abandoned batch'), 2000).unref()),
  ]);
  assert.equal(descOf(late, 'alpha'), 'a');
});

test('time box: an abandoned batch that completes after a newer load never makes the next call see older content', async () => {
  await write('alpha', 'a');
  mock.timers.enable({ apis: ['setTimeout'] });
  // Only alpha's read is held, AFTER the real read: the abandoned batch holds
  // pre-edit content, and its stamps were taken before that read.
  const realRead = fsp.readFile.bind(fsp);
  let open;
  const gate = new Promise(r => { open = r; });
  let alphaRead = false;
  const held = mock.method(fsp, 'readFile', async (p, ...rest) => {
    const r = await realRead(p, ...rest);
    if (p === fileOf('alpha')) { alphaRead = true; await gate; }
    return r;
  });
  const stuck = loadPlaybooks();
  while (!alphaRead) await new Promise(r => setImmediate(r));
  mock.timers.tick(DEFINITIONS_REVALIDATE_TIMEOUT_MS);
  await assert.rejects(stuck, /did not settle/);
  held.mock.restore();
  await write('alpha', 'b');
  assert.equal(descOf(await loadPlaybooks(), 'alpha'), 'b', 'the newer load');
  open(); // the abandoned batch completes now, with pre-edit content and stamps
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  const fsSpy = spyFs();
  assert.equal(descOf(await loadPlaybooks(), 'alpha'), 'b');
  assert.ok(fsSpy.readFile.mock.callCount() > 0,
    "precondition: the abandoned batch's late write replaced the cache, and its stale stamps forced a reload");
});

test('time box: strictly longer than the http hook timeout, so it fires only after the CLI stopped waiting', () => {
  assert.ok(DEFINITIONS_REVALIDATE_TIMEOUT_MS > HOOK_HTTP_TIMEOUT_S * 1000);
});

// ── the worker-tools gate's rejection warnings ──────────────────────────────

function stubManager(owner) {
  const live = new Map([[owner, { project: CONDUCT_PROJECT_NAME, playbookEnforcement: 'enforce', ui: [], _emitUi() {} }]]);
  return {
    on() {}, emit() {},
    liveForSession: (sid) => live.get(sid) ?? null,
    isSessionLive: (sid) => live.has(sid),
    conductor: (sid) => live.get(sid),
  };
}

test('the worker-tools gate warns a load-time rejection only when the load result changes, never from a cached one', async () => {
  await write('lab', 'a');
  fs.writeFileSync(fileOf('bad'), JSON.stringify({ id: 'bad' }));
  const dir = await mkdtemp('cc-pbdefcache-');
  const file = path.join(dir, 'events.jsonl');
  await fsp.writeFile(file, JSON.stringify({ v: 1, ts: '2026-11-10T00:00:00Z', ...bindRow('w1', 'lab', 'work') }) + '\n');
  const gate = createPlaybookGate({ instances: stubManager('owner'), lease: OPEN_LEASE, file: () => file });
  const warn = mock.method(console, 'warn', () => {});
  const badWarnings = () => warn.mock.calls.filter(c => String(c.arguments[0]).startsWith("playbooks: 'bad' rejected")).length;
  const ask = () => gate.checkWorkerTool({ sessionId: 'w1', parentSessionId: 'owner', toolName: 'Read' });
  assert.deepEqual(await ask(), { deny: null });
  const once = badWarnings();
  assert.ok(once > 0, 'precondition: the first load warns about the invalid file');
  for (let i = 0; i < 30; i++) assert.deepEqual(await ask(), { deny: null });
  assert.equal(badWarnings(), once, 'calls served from the cached result warn nothing');
  fs.writeFileSync(fileOf('bad'), JSON.stringify({ id: 'bad' }, null, 2)); // same rejections, new bytes
  await ask();
  assert.equal(badWarnings(), 2 * once, 'the changed result warns once more');
  for (let i = 0; i < 30; i++) await ask();
  assert.equal(badWarnings(), 2 * once, 'and its cached successors warn nothing');
});
