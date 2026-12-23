// A cc restart or shut down while a session is being rewound, pruned, switched,
// respawned, forked or renewed: what the drain waits for and stops, what it
// writes into the manifest, and what may still start once the stop has begun.
//
// The test plays the CLI itself (a ControllableLauncher child per launch): it
// ends turns, rotates on `/clear` or stays silent. An operation is held on a
// gate the test opens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { bootServer, api, waitFor, seedSessionJsonl } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { drainToIdle, finishDrain, captureResumeFacts, buildResumeEntries } from '../src/resumeRestart.ts';
import { runRestart } from '../src/restart.ts';
import { createRunningRecorder } from '../src/runningRecord.ts';
import { readResumeManifest, readRunningRecord } from '../src/resumeManifest.ts';
import { getModelSwitchesForSegment, isArchived } from '../src/sessionStore.ts';
import { resolveBacking } from '../src/sessionLineage.ts';
import { localPlace, sessionFilePath, subAgentDirPath } from '../src/projects.ts';
import { ensureConductProject, CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { hostPlatform } from '../src/platform/index.ts';
import { pidIsAlive } from '../src/systems/fuse/driver.ts';

// How long anything that should happen may take before it is a failure.
const CEILING_MS = 5000;

function within(promise, label) {
  let timer;
  const ceiling = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: still waiting after ${CEILING_MS}ms`)), CEILING_MS);
  });
  return Promise.race([promise, ceiling]).finally(() => clearTimeout(timer));
}

// A few turns of the event loop: enough for a wait with nothing left to wait for
// to end.
async function ticks(n = 5) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

function watch(promise) {
  const w = { done: false, promise: null };
  w.promise = promise.finally(() => { w.done = true; });
  w.promise.catch(() => {});
  return w;
}

const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));

// ── the played CLI ───────────────────────────────────────────────────────────

// Reads what cc writes to the child, and acks every control request.
function listen(child) {
  child.sent = [];
  readline.createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    child.sent.push(msg);
    if (msg.type === 'control_request') {
      say(child, { type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: null } });
    }
  });
}

function say(child, ev) {
  if (!child._exited) child.stdout.write(`${JSON.stringify(ev)}\n`);
}

const textOf = (msg) => (msg.type === 'user' ? msg.message.content.map((c) => c.text ?? '').join(' ') : '');
const interrupts = (msgs) => msgs.filter((m) => m.type === 'control_request' && m.request.subtype === 'interrupt');
// What the child was sent after the first user message holding `text`.
const sentAfter = (child, text) => child.sent.slice(child.sent.findIndex((m) => textOf(m).includes(text)) + 1);
const wasSent = (child, text) => waitFor(() => child.sent.some((m) => textOf(m).includes(text)));

const endTurn = (inst) => say(inst.proc, {
  type: 'result', subtype: 'success', stop_reason: 'end_turn', is_error: false, duration_ms: 1, total_cost_usd: 0.0001,
});

let rotations = 0;
// What a `/clear` makes the CLI do: announce a new session id, then end the turn.
function rotate(inst) {
  const sid = `c0000000-0000-4000-8000-${String(++rotations).padStart(12, '0')}`;
  say(inst.proc, { type: 'system', subtype: 'init', session_id: sid, cwd: inst.cwd, model: 'claude-sonnet-4-6', permissionMode: inst.mode });
  endTurn(inst);
  return sid;
}

async function turn(inst, text = 'go') {
  await inst.prompt(text);
  assert.equal(inst.status, 'turn');
}

// ── the rig ──────────────────────────────────────────────────────────────────

const userLine = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, text) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const TWO_TURNS = [userLine('u1', 'p1'), reply('a1', 'one'), userLine('u2', 'p2'), reply('a2', 'two')];

let seeds = 0;

// One server per test: a drain suspends wakes and a stop refuses creates for the
// rest of a manager's life. `realProcess` backs each child with a real idle node
// process, which ignores the end of its stdin.
async function boot(t, { realProcess = false } = {}) {
  const launcher = new ControllableLauncher({ realProcess });
  const launch = launcher.launch.bind(launcher);
  launcher.launch = (spec) => { const child = launch(spec); listen(child); return child; };
  const ctx = await bootServer({ claudeLauncher: launcher });
  const { instances } = ctx;
  const gates = [];
  const running = [];
  const warns = [];
  const log = { warn: (...a) => warns.push(a.join(' ')), log() {}, error: (...a) => warns.push(a.join(' ')) };
  t.after(async () => {
    for (const open of gates) open();
    for (const child of launcher.children) {
      // crash() ends only the fake child, never the real process behind it.
      child._real?.kill('SIGKILL');
      if (!child._exited) child.crash('test over');
    }
    await Promise.allSettled(running.map((p) => within(p, 'teardown')));
    await ctx.close();
    // Only pids this test's own launcher spawned.
    for (const pid of launcher.orphans) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  });
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'p' });

  const track = (p) => { running.push(p); return p; };

  // A session resumed from a two-prompt transcript, idle.
  async function session({ project = 'p', persistent = true, ...extra } = {}) {
    if (project === CONDUCT_PROJECT_NAME) await ensureConductProject();
    const sid = `dd11dd22-0000-4000-8000-${String(++seeds).padStart(12, '0')}`;
    await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, project)), sid, TWO_TURNS);
    const inst = await instances.create({ project, resume: sid, mode: 'bypassPermissions', persistent, ...extra });
    await waitFor(() => inst.status === 'idle' && inst.proc);
    inst._relaunchGraceMs = 30;
    return inst;
  }

  // Holds the next call of `target[method]` until `open()`, before the real call
  // or, with `after`, once it has run.
  function holdNext(target, method, { after = false } = {}) {
    let open;
    const opened = new Promise((r) => { open = r; });
    let enter;
    const entered = new Promise((r) => { enter = r; });
    const orig = target[method];
    target[method] = async function held(...args) {
      target[method] = orig;
      const result = after ? await orig.apply(target, args) : undefined;
      enter();
      await opened;
      return after ? result : orig.apply(target, args);
    };
    gates.push(open);
    return { open, entered: within(entered, `${method} was never called`) };
  }

  const drain = (opts = {}) => watch(track(drainToIdle({ instances, log, graceMs: 60_000, ...opts })));

  // The production Restart or Shut down, with nothing prepared, spawned or exited.
  const restart = (action = 'restart', ctxExtra = {}) => track(runRestart({
    action,
    ctx: { instances, log, graceMs: 60_000, ...ctxExtra },
    flags: { buildWeb: false, syncDeps: false },
    prep: { drift: () => null, installDeps: async () => {}, stageWeb: async () => {} },
    spawnAndExit: () => {},
    exitForShutdown: () => {},
  }));

  return { ...ctx, launcher, warns, log, session, holdNext, drain, restart, track };
}

const entryFor = (entries, inst) => entries.find((e) => e.sessionId === inst.sessionId);

// A conductor resumed with a rewind held after the old process has gone.
async function conductorMidRewind(r) {
  const conductor = await r.session({ project: CONDUCT_PROJECT_NAME });
  const worker = await r.session({ conducted: true, callerInstanceId: conductor.id });
  r.instances.noteDispatch(conductor.sessionId, worker.sessionId, 600_000);
  const held = r.holdNext(conductor, 'launch');
  const rewinding = r.track(settled(conductor.rewindToUserMessage(1, 'p2')));
  await held.entered;
  assert.equal(conductor.proc, null, 'premise: the old process is gone');
  return { conductor, worker, held, rewinding };
}

// ── the stop ─────────────────────────────────────────────────────────────────

// Invariant: a session carried over mid-replacement is in the manifest, and the
// replacement failing afterwards archives nothing.
test('9: carried over, then the replacement fails: not archived, sub-agent files kept, entry written', async (t) => {
  const r = await boot(t);
  const inst = await r.session({ persistent: false });
  assert.equal(inst.persistent, false, 'premise: a normal session');
  const sid = inst.backingSessionId;
  const subAgents = subAgentDirPath(inst.transcriptPlace, sid);
  const held = r.holdNext(inst, 'launch');
  const rewinding = r.track(settled(inst.rewindToUserMessage(1, 'p2')));
  await held.entered;
  await fs.mkdir(subAgents, { recursive: true });
  await fs.writeFile(path.join(subAgents, 'agent-a1.jsonl'), '{}\n');
  const entries = finishDrain({ instances: r.instances, log: r.log }, captureResumeFacts(r.instances));
  held.open();
  const { error } = await within(rewinding, 'rewind');
  await Promise.all([...r.instances._exitArchives]);
  assert.equal(await isArchived(sid), false, 'the carried session was archived');
  assert.ok(existsSync(path.join(subAgents, 'agent-a1.jsonl')));
  assert.ok(entryFor(entries, inst), 'the session has an entry');
  assert.equal(error?.code, 'SERVER_RESTARTING');
});

// Invariant: once the stop has begun, a rewind still at its checks rewrites
// nothing.
test('8b: a rewind still at its checks when the stop begins cuts no transcript', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  const transcript = sessionFilePath(inst.transcriptPlace, inst.backingSessionId);
  const before = await fs.readFile(transcript, 'utf8');
  const held = r.holdNext(inst, '_fileOrdinalFor');
  const rewinding = r.track(settled(inst.rewindToUserMessage(1, 'p2')));
  await held.entered;
  finishDrain({ instances: r.instances, log: r.log }, captureResumeFacts(r.instances));
  held.open();
  const { error } = await within(rewinding, 'rewind');
  assert.equal(error?.code, 'SERVER_RESTARTING');
  assert.equal(await fs.readFile(transcript, 'utf8'), before);
});

// Invariant: a create that had already started when the stop began registers no
// session and starts no process.
test('13: a create under way when the stop begins is refused', async (t) => {
  for (const action of ['restart', 'shutdown']) {
    const r = await boot(t);
    const held = r.holdNext(r.instances, '_doCreateResolved');
    const creating = r.track(settled(r.instances.create({ project: 'p', mode: 'bypassPermissions' })));
    await held.entered;
    await within(r.restart(action), action);
    held.open();
    const { error } = await within(creating, 'create');
    assert.equal(error?.code, 'SERVER_RESTARTING', action);
    assert.equal(error.statusCode, 409, action);
    assert.equal(r.instances.byId.size, 0, action);
    assert.equal(r.launcher.children.length, 0, action);
  }
});

// Invariant: a fork still reading when the stop begins creates no session, and
// its source is carried.
test('14b: a restart during a fork refuses the fork and carries its source', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  const held = r.holdNext(inst, '_readForkSnapshot');
  const forking = r.track(api(r.baseUrl, 'POST', `/api/instances/${inst.id}/fork`, { userMessageIndex: 1, text: 'p2' }));
  await held.entered;
  await within(r.restart(), 'restart');
  held.open();
  const res = await within(forking, 'fork');
  assert.equal(res.body.code, 'SERVER_RESTARTING');
  assert.equal(res.status, 409);
  assert.equal(r.instances.byId.size, 1);
  assert.deepEqual(readResumeManifest().instances.map((e) => e.sessionId), [inst.sessionId]);
});

// ── what a restart carries ───────────────────────────────────────────────────

// Invariant: a session with no process because it is being replaced keeps its
// entry, its worker list and its busy mark.
test('2: a conductor mid-rewind has an entry, with its workers, marked busy', async (t) => {
  const r = await boot(t);
  const { conductor, worker } = await conductorMidRewind(r);
  // The wake armed on the worker's turn is what makes the conductor busy.
  await turn(worker);
  const entry = entryFor(buildResumeEntries(r.instances, captureResumeFacts(r.instances)), conductor);
  assert.ok(entry, 'the conductor has an entry');
  assert.deepEqual(entry.workers.map((x) => x.sessionId), [worker.sessionId]);
  assert.equal(entry.wasBusy, true);
});

// Invariant: a CLI started while the recorder is paused has a start time in the
// rows the manifest takes, so the next boot can reap it; nothing is written.
test('12: a CLI relaunched while the recorder is paused has a start time', async (t) => {
  const r = await boot(t, { realProcess: true });
  const inst = await r.session();
  await inst.kill({ graceMs: 50 });
  const recorder = createRunningRecorder({ instances: r.instances, platform: hostPlatform, log: r.log });
  t.after(() => recorder.stop());
  recorder.start();
  recorder.pause();
  await r.instances.respawn(inst.id);
  await waitFor(() => inst.proc);
  await waitFor(() => recorder.clis().find((c) => c.pid === inst.pid)?.start, { timeout: CEILING_MS });
  assert.deepEqual(readRunningRecord().clis, [], 'the paused recorder wrote');
});

async function ollamaModels() {
  for (const model of ['alpha:cloud', 'beta:cloud']) {
    await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
  }
}
const TO_BETA = { model: 'beta:cloud', backend: 'ollama', effort: null };

// Invariant: a switch not yet confirmed is carried on the pair it was leaving —
// no model, where it was never known.
test('14c: an unconfirmed switch\'s entry carries the previous pair', async (t) => {
  for (const [from, want] of [
    [{ model: 'alpha:cloud', backend: 'ollama' }, { model: 'alpha:cloud', backend: 'ollama' }],
    [{}, { model: null, backend: 'claude' }],
  ]) {
    const r = await boot(t);
    await ollamaModels();
    const inst = await r.session(from);
    const held = r.holdNext(inst, 'launch');
    await inst.switchModel(TO_BETA);
    await held.entered;
    const { model, backend } = entryFor(buildResumeEntries(r.instances, captureResumeFacts(r.instances)), inst);
    assert.deepEqual({ model, backend }, want);
    held.open();
    await within(inst._modelSwitchRun, 'switch');
  }
});

// Invariant: once a switch is confirmed, its new pair is what is carried.
test('14d: a confirmed switch still settling is carried on the new pair', async (t) => {
  const r = await boot(t);
  await ollamaModels();
  const inst = await r.session({ model: 'alpha:cloud', backend: 'ollama' });
  const held = r.holdNext(inst, '_announceOverageDrop');
  await inst.switchModel(TO_BETA);
  await held.entered;
  const entry = entryFor(buildResumeEntries(r.instances, captureResumeFacts(r.instances)), inst);
  assert.deepEqual([entry.model, entry.backend], ['beta:cloud', 'ollama']);
});
