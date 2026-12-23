// A worker finishes while its conductor has no process, or cannot be prompted:
// a held wake is kept until it is delivered or its conductor leaves the
// registry; a wake that arrives when there is no process and none on its way is
// dropped.
//
// Real server and real Instances; the test plays the CLI (a ControllableLauncher
// child per launch). Every dispatch is MCP `send_prompt` as the conductor. An
// operation is held on a gate the test opens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { bootServer, api, waitFor, seedSessionJsonl } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { listen, textOf, endTurn } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { localPlace } from '../src/projects.ts';
import { ensureConductProject, CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { DEFAULT_SUBSCRIBE_TIMEOUT_MS } from '../src/idleSubscriptions.ts';
import { WAKE_CALLBACK_MARKER, parseWakeCallback } from '../shared/wakeCallback.ts';

const userLine = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, text) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const TWO_TURNS = [userLine('u1', 'p1'), reply('a1', 'one'), userLine('u2', 'p2'), reply('a2', 'two')];

let seeds = 0;

async function boot(t) {
  const launcher = new ControllableLauncher();
  const launch = launcher.launch.bind(launcher);
  launcher.launch = (spec) => { const child = launch(spec); listen(child); return child; };
  const ctx = await bootServer({ claudeLauncher: launcher });
  const { instances, baseUrl } = ctx;
  const hub = instances._idleHub;
  const gates = [];
  const running = [];
  t.after(async () => {
    for (const open of gates) open();
    for (const child of launcher.children) if (!child._exited) child.crash('test over');
    await Promise.allSettled(running);
    await ctx.close();
  });
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });

  // An operation the test starts and settles later.
  const track = (p) => { running.push(p); p.catch(() => {}); return p; };

  // A session resumed from a two-prompt transcript, idle.
  async function session({ project = 'p', persistent = true, ...extra } = {}) {
    if (project === CONDUCT_PROJECT_NAME) await ensureConductProject();
    const sid = `ee11ee22-0000-4000-8000-${String(++seeds).padStart(12, '0')}`;
    await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, project)), sid, TWO_TURNS);
    const inst = await instances.create({ project, resume: sid, mode: 'bypassPermissions', persistent, ...extra });
    await waitFor(() => inst.status === 'idle' && inst.proc);
    inst._relaunchGraceMs = 30;
    return inst;
  }
  const conductor = (extra = {}) => session({ project: CONDUCT_PROJECT_NAME, playbookEnforcement: 'warn', ...extra });

  async function dispatch(caller, target) {
    const res = await fetch(`${baseUrl}/mcp/${encodeURIComponent(caller.sessionId)}?format=text`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'send_prompt', arguments: { sessionId: target.sessionId, text: 'go' } } }),
    });
    const { result } = await res.json();
    assert.equal(result.isError ?? false, false, result.content?.[0]?.text);
    await waitFor(() => target.status === 'turn');
  }

  // A conductor, and a worker it has dispatched to, mid-turn.
  async function pair({ cond = {}, work = {} } = {}) {
    const c = await conductor(cond);
    const w = await session(work);
    await dispatch(c, w);
    return { c, w };
  }

  // Holds the next call of `target[method]` until `open()`, before the real call
  // or, with `after`, once it has run; with `fail`, the held call then throws
  // instead of running.
  function holdNext(target, method, { fail = null, after = false } = {}) {
    let open;
    const opened = new Promise((r) => { open = r; });
    let enter;
    const entered = new Promise((r) => { enter = r; });
    let called = false;
    const orig = target[method];
    target[method] = async function held(...args) {
      target[method] = orig;
      const result = after ? await orig.apply(target, args) : undefined;
      called = true;
      enter();
      await opened;
      if (fail) throw new Error(fail);
      return after ? result : orig.apply(target, args);
    };
    gates.push(open);
    return { open, entered: () => waitFor(() => called, { label: `${method} to be called` }).then(() => entered) };
  }

  // Every wake written to any CLI, with the child that got it.
  const wakes = () => launcher.children.flatMap((child) => child.sent
    .map((m) => ({ child, text: textOf(m) }))
    .filter((w) => w.text.includes(WAKE_CALLBACK_MARKER)));

  async function finish(worker) {
    endTurn(worker);
    await waitFor(() => worker.status === 'idle');
    await quiesceHub(hub);
  }

  // Exactly one wake, written to the conductor's current process, and no second
  // one at the end of the turn it opens.
  async function deliveredOnce(cond) {
    await waitFor(() => wakes().length >= 1, { label: 'the wake' });
    assert.equal(wakes()[0].child, cond.proc, 'written to the current process');
    endTurn(cond);
    await waitFor(() => cond.status === 'idle');
    await quiesceHub(hub);
    assert.equal(wakes().length, 1, 'exactly one wake');
    return wakes()[0].text;
  }

  async function kept(cond) {
    await quiesceHub(hub);
    assert.equal(wakes().length, 0, 'nothing sent');
    assert.equal(hub._deferredWakes.get(cond.id)?.length, 1, 'the wake is kept');
  }

  async function nothingLeft(cond) {
    await quiesceHub(hub);
    assert.equal(wakes().length, 0, 'nothing sent');
    assert.equal(hub._deferredWakes.has(cond.id), false, 'no held wake');
    assert.equal(hub._inFlight.has(cond.id), false, 'no wake in flight');
    assert.equal(instances.isIdleCaller(cond.id), false, 'the conductor waits on nothing');
  }

  const rest = (method, urlPath, body) => track(api(baseUrl, method, urlPath, body));
  const rewind = (i) => rest('POST', `/api/instances/${i.id}/rewind`, { userMessageIndex: 1, text: 'p2' });
  const prune = (i) => rest('POST', `/api/instances/${i.id}/prune`, { cutTurnIndex: 1 });
  const respawn = (i) => rest('POST', `/api/instances/${i.id}/respawn`);
  const remove = (i) => rest('DELETE', `/api/instances/${i.id}`);

  // Starts `op` and holds it in its gap: the old process gone, the new one not
  // yet launched.
  async function gap(cond, op) {
    const held = holdNext(cond, 'launch');
    const running_ = op(cond);
    await held.entered();
    assert.equal(cond.proc, null, 'premise: the conductor has no process');
    return { open: held.open, done: running_ };
  }

  async function ok(done) {
    const res = await done;
    assert.ok(res.status < 300, JSON.stringify(res.body));
  }

  async function die(cond) {
    cond.proc.crash('fatal: conductor died');
    await waitFor(() => !cond.proc);
  }

  async function respawned(cond) {
    await ok(respawn(cond));
    await waitFor(() => cond.proc && cond.status !== 'spawning');
  }

  return { ...ctx, launcher, hub, track, session, conductor, dispatch, pair, holdNext, wakes, finish,
    deliveredOnce, kept, nothingLeft, rewind, prune, respawn, remove, gap, ok, die, respawned };
}

async function ollamaModels() {
  for (const model of ['alpha:cloud', 'beta:cloud']) {
    await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
  }
}
const ALPHA = { model: 'alpha:cloud', backend: 'ollama' };
const TO_BETA = { model: 'beta:cloud', backend: 'ollama', effort: null };

// ── a wake arriving during a replacement ─────────────────────────────────────

// Invariant: a wake survives any replacement of its conductor's process.
test('1: a worker finishing in a rewind\'s gap wakes the new process once', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.rewind);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await r.deliveredOnce(c);
});

test('2: a worker finishing in a prune\'s gap wakes the new process once', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.prune);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await r.deliveredOnce(c);
});

test('3: a worker finishing in a model switch\'s gap wakes the new process once', async (t) => {
  const r = await boot(t);
  await ollamaModels();
  const { c, w } = await r.pair({ cond: ALPHA });
  const g = await r.gap(c, (i) => r.track(i.switchModel(TO_BETA)));
  await r.finish(w);
  g.open();
  await g.done;
  await c._modelSwitchRun;
  await r.deliveredOnce(c);
});

test('4: a worker finishing in a respawn\'s gap wakes the new process once', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const g = await r.gap(c, r.respawn);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await r.deliveredOnce(c);
});

// Invariant: a missing process is not the end while one is coming back.
test('5: a stopped conductor whose rewind is still checking keeps the wake', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const held = r.holdNext(c, '_fileOrdinalFor');
  const rewinding = r.rewind(c);
  await held.entered();
  assert.equal(c.proc, null, 'premise: no process');
  await r.finish(w);
  held.open();
  await r.ok(rewinding);
  await r.deliveredOnce(c);
});

// Invariant: a fallback relaunch counts as the replacement.
test('6: a prune whose first relaunch crashes wakes the recovered process once', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.prune);
  await r.finish(w);
  r.launcher.crashNext('fatal: first relaunch');
  g.open();
  assert.equal((await g.done).status >= 400, true, 'premise: the prune failed');
  assert.ok(c.proc, 'premise: the original was recovered');
  await r.deliveredOnce(c);
});

// Invariant: a send overtaken by a replacement is kept.
test('7: a wake whose stub is still building when a rewind stops the process is kept', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const stub = r.holdNext(r.hub, '_buildFoldedStub');
  endTurn(w);
  await stub.entered();
  const g = await r.gap(c, r.rewind);
  stub.open();
  await quiesceHub(r.hub);
  g.open();
  await r.ok(g.done);
  await r.deliveredOnce(c);
});

// Invariant: another operation's end neither releases nor drops a wake a
// respawn still owes.
test('8: a fork ending inside a respawn\'s gap leaves the wake for the respawn', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const fork = r.holdNext(c, '_readForkSnapshot');
  const forking = r.track(api(r.baseUrl, 'POST', `/api/instances/${c.id}/fork`, { userMessageIndex: 1, text: 'p2' }));
  await fork.entered();
  await r.die(c);
  const g = await r.gap(c, r.respawn);
  await r.finish(w);
  fork.open();
  await forking;
  await quiesceHub(r.hub);
  g.open();
  await r.ok(g.done);
  await r.deliveredOnce(c);
});

// Invariant: exit wakes follow the same rule.
test('9: a normal worker crashing in the gap is reported once as EXITED', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair({ work: { persistent: false } });
  const sid = w.sessionId;
  const g = await r.gap(c, r.rewind);
  w.proc.crash('fatal: worker died');
  await waitFor(() => !w.proc);
  await quiesceHub(r.hub);
  g.open();
  await r.ok(g.done);
  const text = await r.deliveredOnce(c);
  assert.ok(text.includes(sid) && text.includes('EXITED'), text);
});

// Invariant: the last heartbeat of a worker that can report nothing else is not
// lost.
test('10: the final heartbeat of a stopped worker, due in the gap, arrives once', async (t) => {
  const r = await boot(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { c, w } = await r.pair();
  await w.kill({ graceMs: 50 });
  assert.equal(r.instances.hasArmedWake(w.id), true, 'premise: a commanded stop leaves the wake armed');
  const g = await r.gap(c, r.rewind);
  t.mock.timers.tick(DEFAULT_SUBSCRIBE_TIMEOUT_MS);
  assert.equal(r.instances.hasArmedWake(w.id), false, 'the heartbeat is retired');
  await quiesceHub(r.hub);
  g.open();
  await r.ok(g.done);
  assert.match(await r.deliveredOnce(c), /did NOT finish/);
});

// Invariant: a held wake follows the replayed history it is appended to.
test('11: a wake held over a respawn is sent after the history replay', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const replay = r.holdNext(c, 'loadHistory');
  const g = await r.gap(c, r.respawn);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await replay.entered();
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'sent before the replay ended');
  replay.open();
  await r.deliveredOnce(c);
  const ring = c.ringSnapshot();
  const replayed = ring.findIndex((ev) => ev.kind === 'system' && ev.subtype === 'history_replayed');
  const echo = ring.findIndex((ev) => ev.kind === 'user_echo' && ev.text.includes(WAKE_CALLBACK_MARKER));
  assert.ok(replayed !== -1 && echo > replayed, `replayed at ${replayed}, wake at ${echo}`);
});

// The wake is in the ring after the last replayed history.
function followsReplay(cond) {
  const ring = cond.ringSnapshot();
  const replayed = ring.findLastIndex((ev) => ev.kind === 'system' && ev.subtype === 'history_replayed');
  const echo = ring.findIndex((ev) => ev.kind === 'user_echo' && ev.text.includes(WAKE_CALLBACK_MARKER));
  assert.ok(replayed !== -1 && echo > replayed, `replayed at ${replayed}, wake at ${echo}`);
}

// A whole fork of the conductor: its end announces that prompts are unblocked.
async function forked(r, cond) {
  await r.ok(r.track(api(r.baseUrl, 'POST', `/api/instances/${cond.id}/fork`, { userMessageIndex: 1, text: 'p2' })));
}

// Invariant: another operation ending while a respawn's replay still runs does
// not send the held wake ahead of the history.
test('15: a fork ending during a respawn\'s replay leaves the wake until the replay ends', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const fork = r.holdNext(c, '_readForkSnapshot');
  const forking = r.track(api(r.baseUrl, 'POST', `/api/instances/${c.id}/fork`, { userMessageIndex: 1, text: 'p2' }));
  await fork.entered();
  await r.die(c);
  const replay = r.holdNext(c, 'loadHistory');
  const g = await r.gap(c, r.respawn);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await replay.entered();
  fork.open();
  await forking;
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'sent before the replay ended');
  replay.open();
  await r.deliveredOnce(c);
  followsReplay(c);
});

// Invariant: only the current process's replay releases a held wake — neither a
// crashed run's late replay end, nor anything ending after it, does.
test('16: a crashed run\'s late replay end does not release the wake into the next replay', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const first = r.holdNext(c, 'loadHistory');
  await r.ok(r.respawn(c));
  await first.entered();
  await r.die(c);
  const second = r.holdNext(c, 'loadHistory');
  const g = await r.gap(c, r.respawn);
  await r.finish(w);
  g.open();
  await r.ok(g.done);
  await second.entered();
  first.open();
  await waitFor(() => c.ringSnapshot().some((ev) => ev.subtype === 'history_replayed'), { label: 'the old replay to end' });
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'released by the old replay\'s end');
  await forked(r, c);
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'released by a fork during the replay');
  second.open();
  await r.deliveredOnce(c);
  followsReplay(c);
});

// Invariant: a replay that ends before the respawn does leaves nothing held for
// good.
test('17: a replay ending while the respawn still holds: the respawn\'s end sends the wake', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const launched = r.holdNext(c, 'launch', { after: true });
  const respawning = r.respawn(c);
  await launched.entered();
  await waitFor(() => c.status === 'idle');
  await r.finish(w);
  await r.kept(c);
  launched.open();
  await r.ok(respawning);
  await r.deliveredOnce(c);
});

// ── what a held wake carries ─────────────────────────────────────────────────

// Invariant: a held wake names its worker by sessionId after the worker has left
// the registry, to the conductor and to the event log.
async function namesRemovedWorker(t, { building }) {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const sid = w.sessionId;
  const delivered = [];
  r.instances.on('wake_delivered', (ev) => delivered.push(ev.targetSessionId));
  let g;
  if (building) {
    // Held by the requeue of a send the rewind refused.
    const stub = r.holdNext(r.hub, '_buildFoldedStub');
    endTurn(w);
    await stub.entered();
    g = await r.gap(c, r.rewind);
    await r.ok(r.remove(w));
    stub.open();
    await quiesceHub(r.hub);
  } else {
    g = await r.gap(c, r.rewind);
    await r.finish(w);
    await r.ok(r.remove(w));
  }
  g.open();
  await r.ok(g.done);
  const text = await r.deliveredOnce(c);
  assert.ok(text.includes(sid), text);
  assert.ok(!text.includes(w.id), `names the internal id: ${text}`);
  assert.deepEqual(delivered, [sid]);
}

test('18: a held wake for a removed worker names its sessionId', (t) => namesRemovedWorker(t, { building: false }));
test('19: a requeued wake for a removed worker names its sessionId', (t) => namesRemovedWorker(t, { building: true }));

// Invariant: a removed worker resumed under its sessionId is judged by that
// live session — a held wake is marked stale while it is mid-turn, and not while
// it is idle.
for (const [label, busy] of [['23: busy', true], ['24: idle', false]]) {
  test(`${label}: a held wake for a removed worker that was resumed`, async (t) => {
    const r = await boot(t);
    const { c, w } = await r.pair();
    const sid = w.sessionId;
    const g = await r.gap(c, r.rewind);
    await r.finish(w);
    await r.ok(r.remove(w));
    const resumed = await r.instances.create({ project: 'p', resume: sid, mode: 'bypassPermissions', persistent: true });
    await waitFor(() => resumed.status === 'idle' && resumed.proc);
    assert.equal(resumed.sessionId, sid, 'premise: the same session');
    assert.notEqual(resumed.id, w.id, 'premise: a new instance');
    if (busy) {
      await resumed.prompt('again');
      assert.equal(resumed.status, 'turn', 'premise: mid-turn');
    }
    g.open();
    await r.ok(g.done);
    const wake = parseWakeCallback(await r.deliveredOnce(c));
    if (busy) {
      assert.match(wake.summary, /no longer idle/);
      assert.equal(wake.body, '', 'partial output is not folded in as the result');
    } else {
      assert.doesNotMatch(wake.summary, /no longer idle/);
      assert.notEqual(wake.body, '', 'folded');
    }
  });
}

// Invariant: a worker's own mid-turn message survives its conductor's
// replacement: it is reported as held and written once, whole, to the new process.
test('25: a message sent in a rewind\'s gap reaches the new process once', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.rewind);
  assert.deepEqual(await r.instances.notifyOwners(w.sessionId, 'found the cause'), { delivered: 0, held: 1 });
  await r.kept(c);
  g.open();
  await r.ok(g.done);
  const wake = parseWakeCallback(await r.deliveredOnce(c));
  assert.equal(wake.kind, 'message');
  assert.equal(wake.body, 'found the cause');
});

// Invariant: an operation ending while the session still waits leaves the held
// wake alone, so a renewal decline still rides it.
test('20: forks ending during a respawn keep the decline note on the held wake', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await r.session();
  const res = await fetch(`${r.baseUrl}/mcp/${encodeURIComponent(c.sessionId)}?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'renew_session', arguments: { sessionId: w.sessionId } } }),
  });
  const { result } = await res.json();
  assert.equal(result.isError ?? false, false, result.content?.[0]?.text);
  await waitFor(() => w.status === 'turn');
  await r.die(c);
  const launched = r.holdNext(c, 'launch', { after: true });
  const respawning = r.respawn(c);
  await launched.entered();
  await waitFor(() => c.status === 'idle');
  await r.finish(w);
  await forked(r, c);
  await forked(r, c);
  launched.open();
  await r.ok(respawning);
  assert.match(await r.deliveredOnce(c), /Renewal request DECLINED/);
});

// Invariant: a send that fails after its conductor was removed leaves no queue
// behind once the operation it was requeued for ends.
for (const [label, op] of [['21: rewind', 'rewind'], ['22: respawn', 'respawn']]) {
  test(`${label}: a conductor removed while a wake is building leaves no queue`, async (t) => {
    const r = await boot(t);
    const { c, w } = await r.pair();
    const stub = r.holdNext(r.hub, '_buildFoldedStub');
    endTurn(w);
    await stub.entered();
    if (op === 'respawn') await r.die(c);
    const g = await r.gap(c, r[op]);
    await r.ok(r.remove(c));
    stub.open();
    await quiesceHub(r.hub);
    assert.equal(r.hub._deferredWakes.get(c.id)?.length, 1, 'premise: the refused send was requeued');
    g.open();
    await g.done;
    await r.nothingLeft(c);
  });
}

// ── a conductor that dies ────────────────────────────────────────────────────

// A persistent conductor mid-turn on a model that takes no mid-turn message,
// with its worker's wake held for it.
async function heldMidTurn(r) {
  await addCustomModel({ label: 'gamma:cloud', model: 'gamma:cloud', backend: 'ollama', contextWindow: 100_000, midTurnSteering: false });
  const { c, w } = await r.pair({ cond: { model: 'gamma:cloud', backend: 'ollama' } });
  await c.prompt('busy');
  await r.finish(w);
  await r.kept(c);
  return { c, w };
}

// Invariant: a held wake outlives its conductor's process.
test('12: a wake held mid-turn survives the conductor\'s crash and is sent at its respawn', async (t) => {
  const r = await boot(t);
  const { c } = await heldMidTurn(r);
  await r.die(c);
  await r.kept(c);
  await r.respawned(c);
  await r.deliveredOnce(c);
});

test('13a: a wake held over a rewind that fails to relaunch is sent at a later respawn', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.rewind);
  await r.finish(w);
  r.launcher.crashNext('fatal: relaunch');
  g.open();
  assert.equal((await g.done).status >= 400, true, 'premise: the rewind failed');
  await r.kept(c);
  await r.respawned(c);
  await r.deliveredOnce(c);
});

test('13b: a wake held over a respawn that fails to launch is sent at the next one', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await c.kill({ graceMs: 50 });
  const held = r.holdNext(c, 'launch', { fail: 'launch refused' });
  const first = r.respawn(c);
  await held.entered();
  await r.finish(w);
  held.open();
  assert.equal((await first).status >= 400, true, 'premise: the respawn failed');
  await r.kept(c);
  await r.respawned(c);
  await r.deliveredOnce(c);
});

test('13c: a wake held over a prune that relaunches nothing is sent at a later respawn', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.prune);
  await r.finish(w);
  r.launcher.onLaunch = () => r.launcher.crashNext('fatal: relaunch');
  g.open();
  assert.equal((await g.done).status >= 400, true, 'premise: the prune failed');
  r.launcher.onLaunch = null;
  assert.equal(c.proc, null, 'premise: nothing was recovered');
  await r.kept(c);
  await r.respawned(c);
  await r.deliveredOnce(c);
});

test('13d: a wake held over a confirmed switch that dies while settling is sent at a later respawn', async (t) => {
  const r = await boot(t);
  await ollamaModels();
  const { c, w } = await r.pair({ cond: ALPHA });
  const settle = r.holdNext(c, '_announceOverageDrop');
  const g = await r.gap(c, (i) => r.track(i.switchModel(TO_BETA)));
  await r.finish(w);
  g.open();
  await settle.entered();
  assert.equal(c.model, 'beta:cloud', 'premise: the switch is confirmed');
  await r.die(c);
  settle.open();
  await c._modelSwitchRun;
  await r.kept(c);
  await r.respawned(c);
  await r.deliveredOnce(c);
});

// Invariant: a held wake does not outlive its conductor.
test('13e: deleting a conductor in the gap leaves nothing behind', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  const g = await r.gap(c, r.rewind);
  await r.finish(w);
  await r.ok(r.remove(c));
  g.open();
  await g.done;
  assert.equal(r.instances.byId.has(c.id), false);
  await r.nothingLeft(c);
});

test('13i: deleting a dead conductor with a held wake leaves nothing behind', async (t) => {
  const r = await boot(t);
  const { c } = await heldMidTurn(r);
  await r.die(c);
  await r.ok(r.remove(c));
  await r.nothingLeft(c);
});

test('13f: a normal conductor whose prune relaunches nothing is forgotten with its wake', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair({ cond: { persistent: false } });
  const g = await r.gap(c, r.prune);
  await r.finish(w);
  r.launcher.onLaunch = () => r.launcher.crashNext('fatal: relaunch');
  g.open();
  await g.done;
  r.launcher.onLaunch = null;
  await waitFor(() => !r.instances.byId.has(c.id));
  await r.nothingLeft(c);
});

// Invariant: a wake arriving with no process and none on its way is dropped.
test('13g: a worker finishing after its conductor crashed wakes nobody, then or later', async (t) => {
  const r = await boot(t);
  const { c, w } = await r.pair();
  await r.die(c);
  await r.finish(w);
  await r.nothingLeft(c);
  await r.respawned(c);
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0);
});

// Invariant: a kept wake that cannot open a turn does not hold back an owner.
test('13h: a dead section lead with a kept wake does not hold back its owner\'s wake', async (t) => {
  const r = await boot(t);
  const owner = await r.conductor();
  const lead = await r.conductor();
  const w = await r.session();
  await r.dispatch(owner, lead);
  await r.dispatch(lead, w);
  await r.finish(lead);
  assert.equal(r.wakes().length, 0, 'premise: the owner\'s wake is held while the lead waits');
  const g = await r.gap(lead, r.prune);
  await r.finish(w);
  r.launcher.onLaunch = () => r.launcher.crashNext('fatal: relaunch');
  g.open();
  await g.done;
  r.launcher.onLaunch = null;
  assert.equal(lead.proc, null, 'premise: nothing was recovered');
  assert.equal(r.hub._deferredWakes.get(lead.id)?.length, 1, 'premise: a wake is kept for the lead');
  await waitFor(() => r.wakes().length >= 1, { label: 'the owner\'s wake' });
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 1);
  assert.equal(r.wakes()[0].child, owner.proc);
  assert.doesNotMatch(r.wakes()[0].text, /did NOT finish/, 'not a heartbeat');
});
