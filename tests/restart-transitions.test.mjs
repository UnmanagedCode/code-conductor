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
import { bootServer, api, waitFor, seedSessionJsonl } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { listen, say, textOf, endTurn } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { WAKE_CALLBACK_MARKER } from '../shared/wakeCallback.ts';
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

const interrupts = (msgs) => msgs.filter((m) => m.type === 'control_request' && m.request.subtype === 'interrupt');
// What the child was sent after the first user message holding `text`.
const sentAfter = (child, text) => child.sent.slice(child.sent.findIndex((m) => textOf(m).includes(text)) + 1);
const wasSent = (child, text) => waitFor(() => child.sent.some((m) => textOf(m).includes(text)));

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
  const restart = (action = 'restart', ctxExtra = {}, options = {}) => track(runRestart({
    action,
    ctx: { instances, log, graceMs: 60_000, ...ctxExtra },
    flags: { buildWeb: false, syncDeps: false },
    prep: { drift: () => null, installDeps: async () => {}, stageWeb: async () => {} },
    spawnAndExit: () => {},
    exitForShutdown: () => {},
    ...options,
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

// ── the wait ─────────────────────────────────────────────────────────────────

// Invariant: the drain does not end while a conductor's rewind is replacing its
// process, and ends once the rewind has.
test('1: a restart waits for a conductor\'s rewind to end', async (t) => {
  const r = await boot(t);
  const { held, rewinding } = await conductorMidRewind(r);
  const w = r.drain();
  await ticks();
  assert.equal(w.done, false, 'the drain ended during the rewind');
  held.open();
  assert.equal((await within(rewinding, 'rewind')).error, undefined);
  await within(w.promise, 'drain');
});

// Invariant: a session with no process because it is being replaced keeps its
// entry, its worker list and its busy mark when the drain gives up on it.
test('2: limit reached mid-rewind: the conductor is carried, with its workers, marked busy', async (t) => {
  const r = await boot(t);
  const { conductor, worker } = await conductorMidRewind(r);
  // The wake armed on the worker's turn is what makes the conductor busy.
  await turn(worker);
  const w = r.drain({ limitMs: 100 });
  await waitFor(() => interrupts(worker.proc.sent).length === 1);
  endTurn(worker);
  const facts = await within(w.promise, 'drain');
  const entry = entryFor(finishDrain({ instances: r.instances, log: r.log }, facts), conductor);
  assert.ok(entry, 'the conductor has an entry');
  assert.deepEqual(entry.workers.map((x) => x.sessionId), [worker.sessionId]);
  assert.equal(entry.wasBusy, true);
});

// Invariant: a wake held for a conductor when a restart stops its rewind is
// carried as the restart notice: the conductor is marked busy, and no wake is
// sent.
test('2b: a wake held mid-rewind when the limit is reached: the conductor is marked busy', async (t) => {
  const r = await boot(t);
  const { conductor, worker } = await conductorMidRewind(r);
  await turn(worker);
  endTurn(worker);
  await waitFor(() => worker.status === 'idle');
  await quiesceHub(r.instances._idleHub);
  const facts = await within(r.drain({ limitMs: 100 }).promise, 'drain');
  const entry = entryFor(finishDrain({ instances: r.instances, log: r.log }, facts), conductor);
  assert.equal(entry.wasBusy, true);
  const sent = r.launcher.children.flatMap((c) => c.sent);
  assert.equal(sent.some((m) => textOf(m).includes(WAKE_CALLBACK_MARKER)), false, 'a wake was sent');
});

// Invariant: a turn that ends into an armed renewal does not end the drain: the
// `/clear` and its reseed are waited for, a turn end without a rotation included.
test('3: an armed renewal: the wait does not end during the /clear', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  await turn(inst);
  r.instances.armSessionRenew(inst.id, { summary: 'HANDOFF' });
  const w = r.drain();
  await waitFor(() => interrupts(inst.proc.sent).length === 1);
  endTurn(inst);
  await wasSent(inst.proc, '/clear');
  await ticks();
  assert.equal(w.done, false, 'the drain ended during the /clear');
  // A turn end that rotated nothing: the `/clear` is still to run.
  endTurn(inst);
  await waitFor(() => inst.status === 'idle');
  await ticks();
  assert.equal(w.done, false, 'the drain ended between the /clear and its rotation');
  rotate(inst);
  await wasSent(inst.proc, 'HANDOFF');
  endTurn(inst);
  await within(w.promise, 'drain');
});

// Invariant: the `/clear` turn gets neither the soft nor the forced interrupt,
// while the grace loop forces every other turn, also one on a session that had
// no process when the drain began.
test('4: a /clear that outlasts the grace is not interrupted; the wait ends after the seed turn', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  const late = await r.session();
  await late.kill({ graceMs: 50 });
  await turn(inst);
  r.instances.armSessionRenew(inst.id, { summary: 'HANDOFF' });
  endTurn(inst);
  await wasSent(inst.proc, '/clear');

  const w = r.drain({ graceMs: 50 });
  await waitFor(() => r.warns.some((l) => l.includes('drain grace')));
  await ticks();
  assert.equal(interrupts(sentAfter(inst.proc, '/clear')).length, 0, 'the /clear was interrupted');
  assert.equal(inst.turnForceAborted, false);

  await r.instances.respawn(late.id);
  await waitFor(() => late.status === 'idle' && late.proc);
  await turn(late, 'late work');
  await waitFor(() => late.turnForceAborted);
  assert.equal(interrupts(late.proc.sent).length, 2, 'one soft stop, then one forced');
  assert.equal(interrupts(sentAfter(inst.proc, '/clear')).length, 0, 'the escalation reached the /clear');
  assert.equal(inst.turnForceAborted, false);
  endTurn(late);

  await waitFor(() => late.status === 'idle');
  assert.equal(w.done, false);
  rotate(inst);
  await wasSent(inst.proc, 'HANDOFF');
  endTurn(inst);
  await within(w.promise, 'drain');
});

// A session whose renewal is past its `/clear` and waiting on the lineage write:
// idle, with the reseed still to send.
async function midReseed(r) {
  const inst = await r.session();
  await turn(inst);
  r.instances.armSessionRenew(inst.id, { summary: 'HANDOFF' });
  const held = r.holdNext(inst, 'flushLineage');
  endTurn(inst);
  await wasSent(inst.proc, '/clear');
  rotate(inst);
  await held.entered;
  await waitFor(() => inst.status === 'idle');
  return { inst, held };
}

// Invariant: a turn that begins during the drain is softly stopped, once, and
// its session is marked busy.
test('5: the turn a reseed opens gets one soft interrupt; the session is busy', async (t) => {
  const r = await boot(t);
  const { inst, held } = await midReseed(r);
  const w = r.drain();
  await ticks();
  assert.equal(w.done, false, 'the drain ended before the reseed');
  held.open();
  await waitFor(() => interrupts(sentAfter(inst.proc, 'HANDOFF')).length === 1);
  // A second look at the same turn adds no second stop.
  r.instances.emit('status', inst.summary());
  await ticks();
  assert.equal(interrupts(sentAfter(inst.proc, 'HANDOFF')).length, 1);
  assert.equal(inst.turnForceAborted, false);
  endTurn(inst);
  const facts = await within(w.promise, 'drain');
  assert.ok(facts.busy.has(inst.id));
});

// Invariant: the end of a respawn alone ends the drain — no status frame has to
// follow it.
test('6: a held respawn is waited for, and its end ends the wait', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  await inst.kill({ graceMs: 50 });
  const held = r.holdNext(inst, 'launch', { after: true });
  const respawning = r.track(r.instances.respawn(inst.id));
  await held.entered;
  await waitFor(() => inst.status === 'idle' && inst.proc);
  const w = r.drain();
  await ticks();
  assert.equal(w.done, false, 'the drain ended during the respawn');
  held.open();
  await within(respawning, 'respawn');
  await within(w.promise, 'drain');
});

// Invariant: the end of a renewal alone ends the drain — a reseed that fails
// emits no status frame.
test('7: a held reseed that then fails is waited for, and its end ends the wait', async (t) => {
  const r = await boot(t);
  const { inst, held } = await midReseed(r);
  const w = r.drain();
  await ticks();
  assert.equal(w.done, false, 'the drain ended before the reseed');
  inst.prompt = async () => { throw new Error('refused'); };
  held.open();
  await within(w.promise, 'drain');
});

// Invariant: the drain gives up at its limit, naming each session still
// unsettled, and no CLI starts once the stop has begun.
test('8: a rewind that never ends: the wait gives up at the limit and a late launch is refused', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  const held = r.holdNext(inst, 'launch');
  const rewinding = r.track(settled(inst.rewindToUserMessage(1, 'p2')));
  await held.entered;
  const launched = r.launcher.children.length;
  const w = r.drain({ limitMs: 100 });
  await ticks();
  assert.equal(w.done, false, 'the drain ended before its limit');
  const facts = await within(w.promise, 'drain');
  assert.equal(facts.limitReached, true);
  assert.ok(r.warns.some((l) => l.includes(inst.sessionId) && l.includes(inst.status)), r.warns.join('\n'));
  finishDrain({ instances: r.instances, log: r.log }, facts);
  held.open();
  const { error } = await within(rewinding, 'rewind');
  assert.equal(error?.code, 'SERVER_RESTARTING');
  assert.equal(inst.proc, null);
  assert.equal(r.launcher.children.length, launched);
});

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

// Invariant: a CLI still in a turn when the limit is reached is stopped by the
// time the drain is finished, by SIGTERM first, and its session is marked busy.
async function limitWithATurnRunning(t, action) {
  const r = await boot(t, { realProcess: true });
  const inst = await r.session();
  const real = inst.proc._real;
  const pid = real.pid;
  const died = once(real, 'exit');
  // The fake child's kill() no longer reaches the real process.
  r.launcher.orphanAll();
  await turn(inst);
  r.instances._syncStop = { ...r.instances._syncStop, graceMs: 50, termGraceMs: 100 };
  await within(r.restart(action, { limitMs: 100 }), action);
  const [, signal] = await within(died, `CLI pid ${pid} outlived the ${action}`);
  assert.equal(signal, 'SIGTERM');
  assert.equal(pidIsAlive(pid), false);
  assert.equal(entryFor(readResumeManifest().instances, inst).wasBusy, true);
}

test('10: the limit reached with a turn running, Restart: the CLI is stopped', (t) => limitWithATurnRunning(t, 'restart'));
test('11: the limit reached with a turn running, Shut down: the CLI is stopped', (t) => limitWithATurnRunning(t, 'shutdown'));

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

// Invariant: a restart aborted after the drain gave up leaves nothing blocked:
// sessions can be created, the recorder writes, wakes are delivered, the wait
// has unsubscribed and the operation it gave up on runs to its end.
test('16: an install that fails after the limit leaves nothing blocked', async (t) => {
  const r = await boot(t);
  const rewound = await r.session();
  const busy = await r.session();
  const caller = await r.session();
  const recorder = createRunningRecorder({ instances: r.instances, platform: hostPlatform, log: r.log, debounceMs: 10 });
  t.after(() => recorder.stop());
  recorder.start();
  const held = r.holdNext(rewound, 'launch');
  const rewinding = r.track(settled(rewound.rewindToUserMessage(1, 'p2')));
  await held.entered;
  await turn(busy);
  const listeners = r.instances.listenerCount('transition_settled');

  await assert.rejects(within(r.restart('restart', { limitMs: 100 }, {
    flags: { buildWeb: false, syncDeps: true },
    prep: {
      drift: () => ({ reason: 'a test' }),
      installDeps: async () => { throw new Error('install failed'); },
      stageWeb: async () => {},
    },
    recorder,
  }), 'restart'), /install failed/);
  for (const inst of [rewound, busy]) {
    assert.ok(r.warns.some((l) => l.includes('drain limit') && l.includes(inst.sessionId)), 'premise: the limit was reached');
  }
  assert.equal(r.instances.listenerCount('transition_settled'), listeners);

  const fresh = await within(r.instances.create({ project: 'p', mode: 'bypassPermissions' }), 'create');
  await waitFor(() => fresh.status === 'idle' && fresh.proc);
  await waitFor(() => readRunningRecord().instances.some((e) => e.sessionId === fresh.sessionId));

  r.instances.noteDispatch(caller.sessionId, fresh.sessionId, 600_000);
  await turn(fresh);
  endTurn(fresh);
  await wasSent(caller.proc, fresh.sessionId);

  held.open();
  assert.equal((await within(rewinding, 'rewind')).error, undefined);
  assert.ok(rewound.proc);
});

// Invariant: a launch already past its own checks when the stop begins starts
// no CLI.
test('17: a respawn hydrating when the stop begins starts no CLI', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  await inst.kill({ graceMs: 50 });
  // The last await of launch() ahead of spawn().
  const held = r.holdNext(inst, '_hydrateAwaitingUser');
  const respawning = r.track(settled(r.instances.respawn(inst.id)));
  await held.entered;
  const launched = r.launcher.children.length;
  finishDrain({ instances: r.instances, log: r.log }, captureResumeFacts(r.instances));
  held.open();
  const { error } = await within(respawning, 'respawn');
  assert.equal(error?.code, 'SERVER_RESTARTING');
  assert.equal(inst.proc, null);
  assert.equal(r.launcher.children.length, launched);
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

// ── what a restart carries ───────────────────────────────────────────────────

// Invariant: a prune under way is waited for, and the entry then resolves to the
// pruned transcript.
test('14a: a restart during a prune carries the pruned transcript', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  const original = inst.backingSessionId;
  const held = r.holdNext(inst, '_awaitRelaunchConfirmed');
  const pruning = r.track(settled(inst.pruneSession({ cutTurnIndex: 1 })));
  await held.entered;
  const w = r.drain();
  await ticks();
  assert.equal(w.done, false, 'the drain ended during the prune');
  held.open();
  assert.equal((await within(pruning, 'prune')).error, undefined);
  const entry = entryFor(buildResumeEntries(r.instances, await within(w.promise, 'drain')), inst);
  assert.notEqual(await resolveBacking(entry.sessionId), original);
  assert.equal(await resolveBacking(entry.sessionId), inst.backingSessionId);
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

async function ollamaModels() {
  for (const model of ['alpha:cloud', 'beta:cloud']) {
    await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
  }
}
const TO_BETA = { model: 'beta:cloud', backend: 'ollama', effort: null };

// Invariant: a switch not yet confirmed is carried on the pair it was leaving —
// no model, where it was never known — and a restart records no failed switch.
test('14c: a restart during an unconfirmed switch carries the previous pair', async (t) => {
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
    await within(r.restart('restart', { limitMs: 100 }), 'restart');
    const { model, backend } = entryFor(readResumeManifest().instances, inst);
    assert.deepEqual({ model, backend }, want);
    held.open();
    await within(inst._modelSwitchRun, 'switch');
    const ledger = await getModelSwitchesForSegment(inst.backingSessionId);
    assert.deepEqual(ledger.map((e) => [e.ok, e.cancelled]), [[false, true]]);
    assert.equal(inst.summary().modelSwitchFailure, null);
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

// Invariant: an armed renewal that background work is holding back is not waited
// for, and stays armed.
test('15: an armed renewal behind a background task is not waited for', async (t) => {
  const r = await boot(t);
  const inst = await r.session();
  await turn(inst);
  r.instances.armSessionRenew(inst.id, { summary: 'HANDOFF' });
  say(inst.proc, { type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'tu1', description: 'bg', subagent_type: 'Explore', task_type: 'local_agent', prompt: 'look' });
  endTurn(inst);
  await waitFor(() => inst.status === 'idle' && inst.activeAgentTaskCount === 1);
  await within(r.drain().promise, 'drain');
  assert.equal(inst.transition.renewing, true);
  assert.equal(inst.proc.sent.some((m) => textOf(m) === '/clear'), false);
});
