// What may arrive while a session is being rewound, pruned, switched, respawned,
// forked or renewed. Operations are held on a gate the test opens and are driven
// through the same entry points production uses.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { localPlace, sessionFilePath } from '../src/projects.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { noteOwner } from './placeUnder.mjs';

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
const newSid = () => `bb11bb22-0000-4000-8000-${String(++n).padStart(12, '0')}`;

// A session resumed onto a child the test can crash.
async function resumed({ persistent = true, ...extra } = {}) {
  const sid = newSid();
  await seedSessionJsonl(localPlace(path.join(projectsRoot, 'p')), sid, TWO_TURNS);
  launcher.plan.push({ hold: true });
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid, persistent, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id);
  unhook.push(() => { if (inst.proc) inst.proc.kill('SIGKILL'); });
  await waitFor(() => inst.status === 'idle' && inst.proc);
  inst._relaunchGraceMs = 30;
  return { inst, sid };
}

async function spawned(extra = {}) {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle');
  return inst;
}

// An owner with a wake armed on `w`, which is left idle. `sent` records the
// wakes; the owner opens no turn.
async function owned(w) {
  const o = await spawned();
  const sent = [];
  o.prompt = async (t) => { sent.push(t); };
  noteOwner(instances, o.sessionId, w.sessionId, 600_000);
  w._setStatus('turn');
  w._setStatus('idle');
  assert.ok(instances._idleHub.hasArmedWake(w.id));
  return sent;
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
  unhook.push(open);
  return { open, entered: entered.opened };
}

// Like holdNext, but the real call runs first: what it started is up while its
// caller is still waiting on it.
function holdAfter(inst, method) {
  const { open, opened } = gate();
  const entered = gate();
  const orig = inst[method];
  inst[method] = async function held(...args) {
    inst[method] = orig;
    const result = await orig.apply(inst, args);
    entered.open();
    await opened;
    return result;
  };
  unhook.push(open);
  return { open, entered: entered.opened };
}

const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));

// Each operation: the method its hold sits on, how it is started, and whether a
// process of its own (`attempt`) is up while it is held.
const switched = async (inst) => {
  await inst.switchModel({ model: 'beta:cloud', backend: 'ollama', effort: null });
  return inst._modelSwitchRun;
};
const ALTERNATE = { model: 'alpha:cloud', backend: 'ollama' };
const PHASES = {
  'a rewind is checking': { hold: '_fileOrdinalFor', start: (i) => i.rewindToUserMessage(1, 'p2') },
  'a rewind is relaunching': { hold: '_awaitRelaunchConfirmed', attempt: true, start: (i) => i.rewindToUserMessage(1, 'p2') },
  'a prune is relaunching': { hold: '_awaitRelaunchConfirmed', attempt: true, start: (i) => i.pruneSession({ cutTurnIndex: 1 }) },
  'a model switch is relaunching': { hold: '_awaitRelaunchConfirmed', attempt: true, spawn: ALTERNATE, start: switched },
  'a model switch is settling': { hold: '_announceOverageDrop', attempt: true, spawn: ALTERNATE, start: switched },
  'a fork is reading': { hold: '_readForkSnapshot', start: (i) => i.forkAtUserMessage(1, 'p2') },
};

// Wakes the owner gets, per phase and event, for a persistent and a normal
// worker.
const WAKES = {
  'a rewind is checking': { crash: 1, terminate: 0 },
  'a rewind is relaunching': { crash: 0, terminate: 0 },
  // The recovery relaunch completes the prune's rotation, which wakes.
  'a prune is relaunching': { crash: 1, terminate: 1 },
  'a model switch is relaunching': { crash: 0, terminate: 0 },
  'a model switch is settling': { crash: 1, terminate: 0 },
  'a fork is reading': { crash: 1, terminate: 0 },
};

async function recovers(inst, sid) {
  if (instances.get(inst.id) === inst && inst.proc) return;
  const r = instances.get(inst.id) === inst
    ? await api(baseUrl, 'POST', `/api/instances/${inst.id}/respawn`, {})
    : await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid });
  assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
}

for (const [phase, spec] of Object.entries(PHASES)) {
  for (const event of Object.keys(WAKES[phase])) {
    for (const persistent of [true, false]) {
      const kind = persistent ? 'persistent' : 'normal';
      // Invariant: a crash or Terminate in any phase leaves the session able to
      // run again, and wakes the owner exactly as often as this table says.
      test(`${event} of a ${kind} worker while ${phase}: wakes ${WAKES[phase][event]}, then it runs again`, async () => {
        if (spec.spawn) {
          for (const model of ['alpha:cloud', 'beta:cloud']) {
            await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
          }
        }
        const { inst, sid } = await resumed({ persistent, ...spec.spawn });
        const sent = await owned(inst);
        const held = holdNext(inst, spec.hold);
        if (spec.attempt) launcher.plan.push({ hold: true });
        const running = settled(spec.start(inst));
        await held.entered;
        const child = launcher.ctl.last;
        if (event === 'crash') child.crash('boom'); else await inst.kill({ graceMs: 50 });
        await waitFor(() => !inst.proc);
        await quiesceHub(instances._idleHub);
        // While a switch holds the session its end is not yet the session's.
        if (phase === 'a model switch is settling') assert.equal(sent.length, 0, sent.join('\n---\n'));
        held.open();
        await running;
        await quiesceHub(instances._idleHub);
        assert.equal(sent.length, WAKES[phase][event], sent.join('\n---\n'));
        if (phase === 'a model switch is settling') assert.equal(instances.get(inst.id) === inst, persistent);
        await recovers(inst, sid);
      });
    }
  }
}

for (const event of ['crash', 'terminate']) {
  // Invariant: a crash of a respawned CLI wakes the owner once and Terminate
  // wakes nobody; either way the session can be respawned again.
  test(`${event} of a respawned worker: wakes ${event === 'crash' ? 1 : 0}, then it runs again`, async () => {
    const { inst, sid } = await resumed();
    const sent = await owned(inst);
    await inst.kill({ graceMs: 50 });
    launcher.plan.push({ hold: true });
    await instances.respawn(inst.id);
    await waitFor(() => inst.proc && inst.status === 'idle');
    if (event === 'crash') launcher.ctl.last.crash('boom'); else await inst.kill({ graceMs: 50 });
    await waitFor(() => !inst.proc);
    await quiesceHub(instances._idleHub);
    assert.equal(sent.length, event === 'crash' ? 1 : 0, sent.join('\n---\n'));
    await recovers(inst, sid);
  });
}

// Invariant: a refused rewind of a stopped session releases its hold before the
// last status frame, so a listener judging "is everything finished?" on that
// frame sees nothing held.
test('the last status frame of a refused rewind on a stopped session shows nothing held', async () => {
  const root = await spawned();
  await root.prompt('go');
  await waitFor(() => root.status === 'idle' && (root.summary().liveTurnEnds ?? 0) >= 1);
  const { inst } = await resumed();
  noteOwner(instances, root.sessionId, inst.sessionId, 600_000);
  await inst.kill({ graceMs: 50 });
  await quiesceHub(instances._idleHub);
  const frames = [];
  inst.on('status', (s) => frames.push({ quiescent: instances.isTreeQuiescent(root.id), blocks: s.rewriteBlocksPrompts }));
  await assert.rejects(inst.rewindToUserMessage(1, 'not the prompt'));
  assert.deepEqual(frames.at(-1), { quiescent: true, blocks: false });
});

// Invariant: a prune announces its end in this order — prompts accepted, status,
// rotation_complete, final status — and only then is a dead normal session
// removed, so the wake goes out while the session is still registered.
for (const ok of [true, false]) {
  test(`a prune that ${ok ? 'succeeds' : 'fails'} announces its end while the session is registered`, async () => {
    const { inst } = await resumed({ persistent: false });
    const log = [];
    inst.prependListener('prompts_unblocked', () => log.push('unblocked'));
    inst.prependListener('status', () => log.push('status'));
    inst.on('event', (ev) => { if (ev?.subtype === 'rotation_complete') log.push(`rotation_complete ${ev.data.ok}`); });
    const onList = () => { if (!instances.get(inst.id)) log.push('removed'); };
    instances.on('list_changed', onList);
    unhook.push(() => instances.off('list_changed', onList));
    if (!ok) launcher.plan.push({ crash: 'first' }, { crash: 'second' });
    const { error } = await settled(inst.pruneSession({ cutTurnIndex: 1 }));
    assert.equal(!error, ok, String(error));
    const at = log.lastIndexOf('unblocked');
    assert.deepEqual(log.slice(at, at + 5), ok
      ? ['unblocked', 'status', 'rotation_complete true', 'status']
      : ['unblocked', 'status', 'rotation_complete false', 'status', 'removed']);
  });
}

// Invariant: a renewal armed while an earlier one is still being reseeded stays
// armed when the earlier one finishes.
test('a second renewal armed while the first reseeds is still armed after the first ends', async () => {
  const { inst } = await resumed();
  instances.armSessionRenew(inst.id, { summary: 'first' });
  inst._setStatus('turn'); inst._setStatus('idle'); inst._emitUi({ kind: 'turn_end' });
  assert.equal(instances._sessionRenew.pending.get(inst.id).state, 'clearing');
  const flush = holdNext(inst, 'flushLineage');
  const rotated = newSid();
  await seedSessionJsonl(inst.transcriptPlace, rotated, TWO_TURNS);
  inst.backingSessionId = rotated; inst._setStatus('idle'); inst._emitUi({ kind: 'turn_end' });
  await flush.entered;
  instances.armSessionRenew(inst.id, { summary: 'second' });
  flush.open();
  await waitFor(() => inst.status === 'turn');
  const r = await api(baseUrl, 'POST', `/api/instances/${inst.id}/prune`, { cutTurnIndex: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'SESSION_ROTATING', JSON.stringify(r.body));
});

const transcript = async (inst) => readFile(sessionFilePath(inst.transcriptPlace, inst.backingSessionId), 'utf8');

// A persistent session whose process has stopped.
async function stopped() {
  const r = await resumed();
  await r.inst.kill({ graceMs: 50 });
  await quiesceHub(instances._idleHub);
  return r;
}

// Invariant: while a stopped session's rewind is still checking, nothing else
// starts a CLI on the transcript it is about to rewrite.
for (const [name, again, text] of [
  ['respawn', (inst) => api(baseUrl, 'POST', `/api/instances/${inst.id}/respawn`, {}), /a relaunch is in progress/],
  ['resume', (inst, sid) => api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid }), /a relaunch is in flight/],
]) {
  test(`a ${name} is refused while a stopped session's rewind is checking`, async () => {
    const { inst, sid } = await stopped();
    const held = holdNext(inst, '_fileOrdinalFor');
    const running = settled(inst.rewindToUserMessage(1, 'p2'));
    await held.entered;
    launcher.plan.push({ hold: true });
    const r = await again(inst, sid);
    held.open();
    await running;
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, text);
  });
}

// What each rewrite is refused with, leaving no trace: no status frame, and the
// transcript as it was.
const REWRITES = [
  ['rewind', (inst) => inst.rewindToUserMessage(1, 'p2')],
  ['prune', (inst) => inst.pruneSession({ cutTurnIndex: 1 })],
];

async function refusedUntouched(inst, start, text) {
  const before = await transcript(inst);
  let frames = 0;
  const count = () => { frames += 1; };
  inst.on('status', count);
  const { error } = await settled(start(inst));
  inst.off('status', count);
  assert.equal(error?.statusCode, 409, String(error));
  assert.match(error.message, text);
  assert.equal(frames, 0);
  assert.equal(await transcript(inst), before);
}

// Invariant: nothing rewrites the transcript of a session a respawn is
// attaching a process to.
for (const [name, start] of REWRITES) {
  test(`a ${name} is refused while a respawn is launching`, async () => {
    const { inst } = await stopped();
    launcher.plan.push({ hold: true });
    const held = holdNext(inst, 'launch');
    const respawning = settled(instances.respawn(inst.id));
    await held.entered;
    await refusedUntouched(inst, start, /a relaunch is in progress/);
    held.open();
    await respawning;
  });
}

// Invariant: nothing rewrites the transcript of a session a resume has claimed,
// even while the resume is still retiring the old instance.
for (const [name, start] of REWRITES) {
  test(`a ${name} is refused while a resume is reclaiming the session`, async () => {
    const { inst, sid } = await stopped();
    const orig = instances.remove;
    const entered = gate();
    const release = gate();
    instances.remove = async function (id) {
      instances.remove = orig;
      entered.open();
      await release.opened;
      return orig.call(this, id);
    };
    unhook.push(() => { instances.remove = orig; release.open(); });
    launcher.plan.push({ hold: true });
    const resuming = settled(instances.create({ project: 'p', mode: 'bypassPermissions', resume: sid }));
    await entered.opened;
    await refusedUntouched(inst, start, /is being resumed/);
    release.open();
    await resuming;
  });
}

// Invariant: a run tree with a worker that has no process only because it is
// being relaunched is not finished.
test('a tree is not quiescent while a worker in it is relaunching', async () => {
  const root = await spawned();
  await root.prompt('go');
  await waitFor(() => root.status === 'idle' && (root.summary().liveTurnEnds ?? 0) >= 1);
  const { inst } = await resumed();
  noteOwner(instances, root.sessionId, inst.sessionId, 600_000);
  assert.equal(instances.isTreeQuiescent(root.id), true, 'premise: nothing under way');
  const held = holdNext(inst, 'launch');
  launcher.plan.push({ hold: true });
  const running = settled(inst.rewindToUserMessage(1, 'p2'));
  await held.entered;
  assert.equal(inst.proc, null, 'premise: the old process is gone');
  assert.match(inst.status, /^(exited|crashed)$/, 'premise: and the worker reads dead');
  assert.equal(instances.isTreeQuiescent(root.id), false);
  held.open();
  assert.equal((await running).error, undefined);
  await waitFor(() => instances.isTreeQuiescent(root.id));
});

// Invariant: a CLI that dies while its respawn is still under way is a death the
// respawn expects: the owner is not woken for it, and its wake stays armed.
test('a crash during a respawn\'s launch does not wake the owner', async () => {
  const { inst } = await resumed();
  const sent = await owned(inst);
  await inst.kill({ graceMs: 50 });
  launcher.plan.push({ hold: true });
  const held = holdAfter(inst, 'launch');
  const respawning = settled(instances.respawn(inst.id));
  await held.entered;
  launcher.ctl.last.crash('boom');
  await waitFor(() => !inst.proc);
  await quiesceHub(instances._idleHub);
  assert.equal(sent.length, 0, sent.join('\n---\n'));
  held.open();
  await respawning;
  await quiesceHub(instances._idleHub);
  assert.equal(sent.length, 0, sent.join('\n---\n'));
  assert.ok(instances._idleHub.hasArmedWake(inst.id), 'the wake is still owed');
});
