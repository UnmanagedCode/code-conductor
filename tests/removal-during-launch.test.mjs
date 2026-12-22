// A session removed from the registry while a launch of it is under way: no CLI
// may start behind the removal, on a first launch or inside a rewind, prune or
// model-switch relaunch. A launch is held on a gate the test opens.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { settleSessionWrites, getModelSwitchesForSegment } from '../src/sessionStore.ts';
import { segmentsFor } from '../src/sessionLineage.ts';
import { sessionTmpDir } from '../src/instances.ts';
import { localPlace, sessionFilePath } from '../src/projects.ts';
import { addCustomModel } from '../src/appSettings.ts';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-resume-strict.json');

let ctx, baseUrl, instances, launcher, home, projectsRoot, unhook;

before(async () => {
  launcher = new SwitchLauncher();
  ctx = await bootServer({ scenarioPath: SCENARIO, claudeLauncher: launcher });
  ({ baseUrl, instances } = ctx);
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home, projectsRoot } = await freshProjectsRoot());
  launcher.plan = [];
  unhook = [];
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
});
afterEach(async () => {
  for (const fn of unhook) fn();
  await instances.shutdown(); await settleSessionWrites(); await rmrf(home);
});

const prompt = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, text) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const TWO_TURNS = [prompt('u1', 'p1'), reply('a1', 'one'), prompt('u2', 'p2'), reply('a2', 'two')];

let n = 0;
const newSid = () => `aa11bb22-0000-4000-8000-${String(++n).padStart(12, '0')}`;

async function seedSession() {
  const sid = newSid();
  await seedSessionJsonl(localPlace(path.join(projectsRoot, 'p')), sid, TWO_TURNS);
  return sid;
}

// Track an instance so a CLI leaked past its removal is still stopped: the
// manager's shutdown cannot reach it.
function reap(inst) {
  unhook.push(() => { if (inst.proc) inst.proc.kill('SIGKILL'); });
  return inst;
}

async function resumed({ persistent = false, ...extra } = {}) {
  const sid = await seedSession();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid, persistent, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = reap(instances.get(r.body.id));
  await waitFor(() => inst.status === 'idle' && inst.proc);
  inst._relaunchGraceMs = 30;
  return { inst, sid };
}

function gate() {
  let open;
  const opened = new Promise((r) => { open = r; });
  return { open, opened };
}

// Holds the next call of `inst[method]` until `open()`; `entered` resolves once
// the call is being held.
function holdNext(inst, method) {
  const { open, opened } = gate();
  const entered = gate();
  const orig = inst[method];
  inst[method] = async function held(...args) {
    inst[method] = orig;
    entered.open();
    await opened;
    return orig.apply(inst, args);
  };
  return { open, entered: entered.opened };
}

// Runs `fn(inst)` synchronously as the next instance registers, before its
// first launch.
function onRegister(fn) {
  const set = instances.byId.set;
  const restore = () => { instances.byId.set = set; };
  instances.byId.set = function (id, inst) {
    restore();
    const out = set.call(this, id, inst);
    fn(reap(inst));
    return out;
  };
  unhook.push(restore);
}

const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));

const REMOVALS = {
  remove: (inst) => instances.remove(inst.id),
  removeAllForProject: (inst) => instances.removeAllForProject(inst.project),
};

for (const [how, removal] of Object.entries(REMOVALS)) {
  for (const persistent of [true, false]) {
    test(`${how} during a ${persistent ? 'persistent' : 'normal'} session's rewind relaunch leaves no live process`, async () => {
      const { inst } = await resumed({ persistent });
      const launch = holdNext(inst, 'launch');
      const rewinding = settled(inst.rewindToUserMessage(1, 'p2'));
      await launch.entered;
      await removal(inst);
      launch.open();
      const { error } = await rewinding;
      assert.equal(inst.proc, null, 'no process behind the removal');
      assert.equal(instances.get(inst.id), undefined);
      assert.equal(error?.code, 'SESSION_REMOVED');
    });
  }

  test(`${how} during a first launch leaves no live process and the create rejects`, async () => {
    let inst, launch;
    onRegister((i) => { inst = i; launch = holdNext(i, 'launch'); });
    const creating = settled(instances.create({ project: 'p', mode: 'bypassPermissions' }));
    await waitFor(() => inst);
    await launch.entered;
    await removal(inst);
    launch.open();
    const { error } = await creating;
    assert.equal(inst.proc, null, 'no process behind the removal');
    assert.equal(instances.get(inst.id), undefined);
    assert.equal(error?.code, 'SESSION_REMOVED');
  });
}

test('a normal CLI dying while a rewind is still checking: the rewind rejects, the transcript is untouched, no process starts', async () => {
  launcher.plan.push({ hold: true });
  const { inst, sid } = await resumed();
  const child = launcher.ctl.last;
  const file = sessionFilePath(inst.transcriptPlace, sid);
  const bytes = await fs.readFile(file, 'utf8');
  const check = holdNext(inst, '_fileOrdinalFor');
  const rewinding = settled(inst.rewindToUserMessage(1, 'p2'));
  await check.entered;
  child.crash('boom');
  await waitFor(() => instances.get(inst.id) === undefined);
  check.open();
  const { error } = await rewinding;
  assert.equal(inst.proc, null, 'no process behind the removal');
  assert.equal(error?.code, 'SESSION_REMOVED');
  assert.equal(await fs.readFile(file, 'utf8'), bytes);
});

test('removal during a prune relaunch leaves no process, and the chain keeps only the original segment', async () => {
  const { inst, sid } = await resumed({ persistent: true });
  const launch = holdNext(inst, 'launch');
  const pruning = settled(inst.pruneSession({ cutTurnIndex: 1 }));
  await launch.entered;
  await instances.remove(inst.id);
  launch.open();
  const { error } = await pruning;
  assert.equal(inst.proc, null, 'no process behind the removal');
  assert.equal(error?.code, 'SESSION_REMOVED');
  assert.deepEqual((await segmentsFor(sid)).map((s) => s.id), [sid]);
});

test('removal during a model-switch relaunch leaves no process and records no failed switch', async () => {
  for (const model of ['alpha:cloud', 'beta:cloud']) {
    await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
  }
  const { inst, sid } = await resumed({ persistent: true, model: 'alpha:cloud', backend: 'ollama' });
  const launches = launcher.count;
  const launch = holdNext(inst, 'launch');
  await inst.switchModel({ model: 'beta:cloud', backend: 'ollama', effort: null });
  await launch.entered;
  await instances.remove(inst.id);
  launch.open();
  await inst._modelSwitchRun;
  assert.equal(inst.proc, null, 'no process behind the removal');
  assert.equal(launcher.count, launches, 'neither the target nor the previous pair was launched');
  assert.equal(inst.summary().modelSwitchFailure, null);
  assert.deepEqual((await getModelSwitchesForSegment(sid)).filter((e) => !e.ok && !e.cancelled), []);
});

test('a remove that fails to close the remote shells leaves the session registered and able to respawn', async () => {
  const { inst } = await resumed({ persistent: true });
  // Stopped first: an exit handler closes the shells too, and awaits nothing.
  await inst.kill({ graceMs: 50 });
  inst._redirect = { close: async () => { throw new Error('close refused'); } };
  await assert.rejects(instances.remove(inst.id), /close refused/);
  assert.equal(instances.get(inst.id), inst);
  inst._redirect = null;
  await instances.respawn(inst.id);
  assert.ok(inst.proc);
});

test('a remove that fails before the session leaves the registry leaves it able to respawn', async () => {
  const { inst } = await resumed({ persistent: true });
  await inst.kill({ graceMs: 50 });
  inst.ringSnapshot = () => { throw new Error('boom'); };
  await assert.rejects(instances.remove(inst.id), /boom/);
  delete inst.ringSnapshot;
  assert.equal(instances.get(inst.id), inst);
  await instances.respawn(inst.id);
  assert.ok(inst.proc);
});

test('a remove that fails after the session has left the registry keeps it refused', async () => {
  const { inst } = await resumed({ persistent: true });
  await inst.kill({ graceMs: 50 });
  const purge = instances._sessionRenew.purge;
  instances._sessionRenew.purge = () => { throw new Error('boom'); };
  try { await assert.rejects(instances.remove(inst.id), /boom/); }
  finally { instances._sessionRenew.purge = purge; }
  assert.equal(instances.get(inst.id), undefined);
  await assert.rejects(inst.launch({ resume: inst.backingSessionId }), { code: 'SESSION_REMOVED' });
  assert.equal(inst.proc, null);
});

test('a project deletion that fails on a session leaves it able to respawn', async () => {
  const { inst } = await resumed({ persistent: true });
  await inst.kill({ graceMs: 50 });
  inst.ringSnapshot = () => { throw new Error('boom'); };
  await assert.rejects(instances.removeAllForProject(inst.project), /boom/);
  delete inst.ringSnapshot;
  await instances.respawn(inst.id);
  assert.ok(inst.proc);
});

test('a shutdown during a launch leaves no live process', async () => {
  const { inst } = await resumed({ persistent: true });
  await inst.kill({ graceMs: 50 });
  const launch = holdNext(inst, 'launch');
  const respawning = settled(instances.respawn(inst.id));
  await launch.entered;
  await instances.shutdown();
  launch.open();
  const { error } = await respawning;
  assert.equal(inst.proc, null, 'no process behind the shutdown');
  assert.equal(error?.code, 'SESSION_REMOVED');
});

test('a launch refused on entry mints no session id', async () => {
  let inst, removing;
  onRegister((i) => {
    inst = i;
    const orig = i.launch;
    i.launch = (...args) => { removing = instances.remove(i.id); return orig.apply(i, args); };
  });
  const { error } = await settled(instances.create({ project: 'p', mode: 'bypassPermissions' }));
  await removing;
  assert.equal(error?.code, 'SESSION_REMOVED');
  assert.equal(inst.sessionId, null);
  assert.equal(inst.backingSessionId, null);
});

for (const [when, removeAt] of Object.entries({
  'before the launch': (inst, removal) => {
    const orig = inst.launch;
    inst.launch = (...args) => { removal(); return orig.apply(inst, args); };
  },
  'while the launch prepares': (inst, removal) => {
    const orig = inst.launch;
    inst.launch = (...args) => { const p = orig.apply(inst, args); removal(); return p; };
  },
})) {
  test(`a launch refused by a removal ${when} is never announced`, async () => {
    const announced = [];
    const onLaunched = (e) => announced.push(e);
    instances.on('session_launched', onLaunched);
    unhook.push(() => instances.off('session_launched', onLaunched));
    let inst, removing;
    onRegister((i) => { inst = i; removeAt(i, () => { removing = instances.remove(i.id); }); });
    const { error } = await settled(instances.create({ project: 'p', mode: 'bypassPermissions' }));
    await removing;
    assert.equal(error?.code, 'SESSION_REMOVED');
    assert.deepEqual(announced, []);
  });
}

// The removal stays held on its remote-shell close, so only the refused launch
// can have reclaimed the directories.
function heldRemoval(inst) {
  const close = gate();
  inst._redirect = { close: () => close.opened };
  const removing = instances.remove(inst.id);
  unhook.push(close.open);
  return { open: async () => { close.open(); await removing; } };
}

test('a launch refused while it prepares reclaims the session temp directory', async () => {
  let inst, removal;
  onRegister((i) => {
    inst = i;
    const orig = i.launch;
    i.launch = (...args) => {
      const p = orig.apply(i, args);
      removal = heldRemoval(i);
      mkdirSync(sessionTmpDir(i.id), { recursive: true });
      return p;
    };
  });
  const { error } = await settled(instances.create({ project: 'p', mode: 'bypassPermissions', persistent: true }));
  assert.equal(error?.code, 'SESSION_REMOVED');
  assert.equal(existsSync(sessionTmpDir(inst.id)), false);
  await removal.open();
});

test('a launch refused after its announcement reclaims both session directories', async () => {
  const { inst } = await resumed({ persistent: true });
  await inst.kill({ graceMs: 50 });
  const hydrate = holdNext(inst, '_hydrateAwaitingUser');
  const respawning = settled(instances.respawn(inst.id));
  await hydrate.entered;
  const removal = heldRemoval(inst);
  const dirs = [sessionTmpDir(inst.id), inst._conventionSkillsDir];
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  hydrate.open();
  const { error } = await respawning;
  assert.equal(inst.proc, null, 'no process behind the removal');
  assert.equal(error?.code, 'SESSION_REMOVED');
  assert.deepEqual(dirs.filter((dir) => existsSync(dir)), []);
  await removal.open();
});
