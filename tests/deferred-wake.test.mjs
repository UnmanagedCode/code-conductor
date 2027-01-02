// IdleSubscriptionHub against models that cannot take a mid-turn injection.
//
// Two independent behaviours, both keyed on the per-model capability flag:
//   RECIPIENT side — a wake for a conductor that is mid-turn on a flagged model
//     is HELD (never a block-edge stop: an idle report is not urgent, and
//     aborting a conductor would sever its in-flight orchestration) and
//     delivered at that conductor's own next turn_end.
//   TARGET side — the turn_end an armed stop produces on a worker must NOT
//     consume the armed wake: the worker was cut off to deliver a steer, it did
//     not finish.
//
// Drives the REAL InstanceManager → IdleSubscriptionHub edge with injected fake
// instances, same layer as tests/idle-subagent-defer.test.mjs.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { InstanceManager } from '../src/instances.ts';
import { parseWakeCallback } from '../shared/wakeCallback.ts';
import { waitFor } from './poll.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { SessionTransition } from '../src/sessionTransition.ts';
import { noteOwner } from './placeUnder.mjs';

const instances = new InstanceManager();
after(() => instances.shutdown().catch(() => {}));

// `acceptsMidTurnSteering` defaults TRUE — the pre-flag behaviour, and the
// polarity every read site uses (only an explicit false diverts).
function makeFake({ id, sessionId, status = 'idle', acceptsMidTurnSteering = true, steerPending = false }) {
  const _promptCalls = [];
  const inst = {
    id,
    sessionId,
    project: 'test-project',
    proc: { pid: 999 },
    status,
    acceptsMidTurnSteering,
    steerPending,
    activeAgentTaskCount: 0,
    taskNotificationPending: false,
    transition: new SessionTransition(),
    _emitUi() {},
    ring: { trimmedBefore: 0 },
    ringSnapshot() { return []; },
    async prompt(text, _atts, opts) { _promptCalls.push({ text, opts }); },
    // The overage-stop surface (_directOverageStop): the fields it writes plus the
    // abort it fires. `interrupt` is a no-op here — these tests are about the
    // idle-wake graph, not the wire.
    async interrupt() { inst._interrupts++; },
    autoStoppedForOverage: false,
    _overageWasStopped: false,
    _overageDroppedCallbacks: false,
    _overageResetsAt: null,
  };
  inst._interrupts = 0;
  inst._promptCalls = _promptCalls;
  return inst;
}

// Ownership + the turn that arms it. `noteDispatch` records the ownership edge;
// the ARM happens when the target enters a turn — in production that is
// Instance._setStatus's 'turn_start' emit, which these injected fakes never run,
// so the test drives onTurnStart directly.
function armWake(callerSid, targetSid, timeoutMs) {
  noteOwner(instances, callerSid, targetSid, timeoutMs);
  instances._idleHub.onTurnStart(instances.liveForSession(targetSid).id);
}

const emit = (id, ev) => instances.emit('event', { id, ev });
const emitTurnEnd = (id) => emit(id, { kind: 'turn_end', isError: false, stopReason: 'end_turn' });
const emitSteerSettled = (id) => emit(id, { kind: 'system', subtype: 'steer_settled', data: {} });
const tick = () => new Promise(r => setTimeout(r, 20));
// A delivered wake has LANDED: first its positive signal, then no wake to
// `recipient` still in flight (deliver() sets _inFlight synchronously and
// clears it after prompt() resolves or the wake is requeued). Never the drain
// alone — before the wake is decided the drain is vacuously true. An exact
// count after this reads "no duplicate by drain time", not "never" (card 2026-0872).
async function landed(hub, positive, recipient) {
  await waitFor(positive, { interval: 2 });
  await waitFor(() => !hub._inFlight.has(recipient), { interval: 2 });
}

function inject(...insts) { for (const i of insts) instances.byId.set(i.id, i); }
function cleanup(...insts) {
  instances._idleSubscribers.clear();
  instances._idleHub._owners.clear();
  instances._idleHub._deferredWakes.clear();
  for (const i of insts) instances.byId.delete(i.id);
}
const stubOf = (call) => parseWakeCallback(call.text);

// ── recipient side: hold the wake, deliver it at the recipient's own boundary ──

test('a flagged, mid-turn conductor gets NOTHING now and exactly one folded wake at its own turn_end', async () => {
  const cond = makeFake({ id: 'c1', sessionId: 'cs1', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w1', sessionId: 'ws1' });
  inject(cond, work);
  armWake('cs1', 'ws1');

  emitTurnEnd('w1');
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'nothing may be injected into the running turn');

  // The conductor finishes its own turn — now it can receive.
  cond.status = 'idle';
  emitTurnEnd('c1');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c1');
  assert.equal(cond._promptCalls.length, 1, 'delivered exactly once');
  const stub = stubOf(cond._promptCalls[0]);
  assert.ok(stub, 'still a wake-callback stub');
  assert.match(stub.summary, /finished its turn/);
  assert.ok(stub.body !== '', 'delivered to an idle recipient ⇒ folded, not the plain pointer');

  // …and not again on the next boundary.
  emitTurnEnd('c1');
  await tick();
  assert.equal(cond._promptCalls.length, 1, 'the held queue is consumed, not replayed');
  cleanup(cond, work);
});

test('an UNFLAGGED mid-turn conductor is unchanged: a live plain-stub injection', async () => {
  const cond = makeFake({ id: 'c2', sessionId: 'cs2', status: 'turn' });
  const work = makeFake({ id: 'w2', sessionId: 'ws2' });
  inject(cond, work);
  armWake('cs2', 'ws2');

  emitTurnEnd('w2');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c2');
  assert.equal(cond._promptCalls.length, 1, 'delivered live into the running turn');
  assert.equal(stubOf(cond._promptCalls[0]).body, '', 'the plain pointer stub, not a fold');
  assert.equal(cond._promptCalls[0].opts.annotateIfMidTurn, false);
  assert.equal(cond._promptCalls[0].opts.internal, true);
  cleanup(cond, work);
});

test('a held wake whose worker went busy again is MARKED stale, not folded and not dropped', async () => {
  const cond = makeFake({ id: 'c3', sessionId: 'cs3', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w3', sessionId: 'ws3' });
  inject(cond, work);
  armWake('cs3', 'ws3');

  emitTurnEnd('w3');
  assert.equal(instances._idleHub._deferredWakes.get('c3')?.length, 1, 'premise: the wake is held for c3');
  work.status = 'turn';          // the worker picked up new work while we waited
  cond.status = 'idle';
  emitTurnEnd('c3');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c3');

  assert.equal(cond._promptCalls.length, 1, 'marked, never dropped — the conductor may be blocked on it');
  const stub = stubOf(cond._promptCalls[0]);
  assert.match(stub.summary, /no longer idle/, 'the stale note leads the summary');
  assert.equal(stub.body, '', 'a busy worker\'s mid-flight output must not be folded in as its result');
  cleanup(cond, work);
});

test('a held wake for a conductor that dies is kept, and delivered once its process is back', async () => {
  const cond = makeFake({ id: 'c4', sessionId: 'cs4', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w4', sessionId: 'ws4' });
  inject(cond, work);
  armWake('cs4', 'ws4');
  emitTurnEnd('w4');
  assert.equal(instances._idleHub._deferredWakes.get('c4')?.length, 1, 'premise: the wake is held for c4');

  const proc = cond.proc;
  cond.proc = null;
  emitTurnEnd('c4');
  await quiesceHub(instances._idleHub);
  assert.equal(cond._promptCalls.length, 0, 'no delivery without a process');
  assert.equal(instances._idleHub._deferredWakes.get('c4')?.length, 1, 'and the wake is kept');

  cond.proc = proc;
  cond.status = 'idle';
  instances._idleHub.onPromptsUnblocked('c4');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c4');
  assert.equal(cond._promptCalls.length, 1, 'delivered exactly once');
  assert.equal(instances._idleHub._deferredWakes.has('c4'), false);
  cleanup(cond, work);
});

test('purging a dead conductor drops the wake held for it', async () => {
  const cond = makeFake({ id: 'c11', sessionId: 'cs11', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w11', sessionId: 'ws11' });
  inject(cond, work);
  armWake('cs11', 'ws11');
  emitTurnEnd('w11');
  cond.proc = null;
  emitTurnEnd('c11');
  assert.equal(instances._idleHub._deferredWakes.get('c11')?.length, 1, 'premise: kept for the dead conductor');

  instances._idleHub.purge('c11');
  assert.equal(instances._idleHub._deferredWakes.has('c11'), false);
  cleanup(cond, work);
});

// ── recipient side: a wake held BEHIND a queued steer ────────────────────────

test('a wake held behind a queued steer waits for the steered turn, then lands once', async () => {
  const cond = makeFake({ id: 'c5', sessionId: 'cs5', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w5', sessionId: 'ws5' });
  inject(cond, work);
  armWake('cs5', 'ws5');
  emitTurnEnd('w5');
  assert.equal(instances._idleHub._deferredWakes.get('c5')?.length, 1, 'premise: the wake is held for c5');

  // The conductor's turn ends, but a steer is parked on it — its own fresh turn
  // is a microtask away, so delivering here would race a second prompt().
  cond.steerPending = true;
  cond.status = 'idle';
  emitTurnEnd('c5');
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'the wake re-defers behind the steer');

  cond.steerPending = false;
  emitTurnEnd('c5');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c5');
  assert.equal(cond._promptCalls.length, 1, 'delivered at the steered turn\'s end');
  cleanup(cond, work);
});

// The strand this guards: the steer failed (or was overage-queued), so NO
// turn_end is ever coming and the subscription's watchdog was already cancelled
// when the worker's turn_end consumed it.
test('a steer that settles with no turn at all still flushes the held wake', async () => {
  const cond = makeFake({ id: 'c6', sessionId: 'cs6', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w6', sessionId: 'ws6' });
  inject(cond, work);
  armWake('cs6', 'ws6');
  emitTurnEnd('w6');
  assert.equal(instances._idleHub._deferredWakes.get('c6')?.length, 1, 'premise: the wake is held for c6');

  cond.steerPending = true;
  cond.status = 'idle';
  emitTurnEnd('c6');
  await tick();
  assert.equal(cond._promptCalls.length, 0);

  cond.steerPending = false;     // the queue drained without starting a turn
  emitSteerSettled('c6');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c6');
  assert.equal(cond._promptCalls.length, 1, 'the wake is not stranded');
  cleanup(cond, work);
});

// ── recipient side: a background program's wake ──────────────────────────────

const REPORT = { meta: { exitCode: 0 }, result: 'the answer', logs: 'a log line' };
// A run of `inst` that has already ended, so its wake is decided on return.
async function endedRun(inst) {
  let finish;
  const run = instances.backgroundRuns.start({
    inst, title: 'job', timeoutMs: 1000, execute: () => new Promise((res) => { finish = res; }),
  });
  finish(REPORT);
  await waitFor(() => instances.backgroundRuns.listFor(inst.id)[0]?.state !== 'running', { interval: 1 });
  return run;
}

test('a program that ends during a steerable turn is reported into it, with its result', async () => {
  const cond = makeFake({ id: 'r1', sessionId: 'rs1', status: 'turn' });
  inject(cond);
  await endedRun(cond);
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'r1');
  assert.equal(cond._promptCalls.length, 1);
  assert.match(stubOf(cond._promptCalls[0]).body, /the answer[\s\S]*a log line/, 'nothing else keeps the result');
  cleanup(cond);
});

// Each row is a caller that cannot take a program's wake now. `enter` puts it in
// that state and returns what ends it, by the path production uses.
const HELD_ROWS = [
  ['mid-turn on a model that cannot be steered', (c) => {
    c.status = 'turn'; c.acceptsMidTurnSteering = false;
    return () => { c.status = 'idle'; emitTurnEnd(c.id); };
  }],
  ['wakes suspended by a restart drain', () => { instances.suspendWakes(); return () => instances.resumeWakes(); }],
  ['a renewal under way', (c) => {
    const renewal = c.transition.openRenewal();
    return () => { renewal.end(); instances._idleHub.onPromptsUnblocked(c.id); };
  }],
  ['no process', (c) => {
    const { proc } = c; c.proc = null;
    return () => { c.proc = proc; instances._idleHub.onPromptsUnblocked(c.id); };
  }],
  ['the overage lockout', (c) => {
    c.overageLocked = true;
    return () => { c.overageLocked = false; instances._idleHub.onPromptsUnblocked(c.id); };
  }],
];
for (const [i, [name, enter]] of HELD_ROWS.entries()) {
  test(`a program's wake is held through: ${name}`, async () => {
    const cond = makeFake({ id: `h${i}`, sessionId: `hs${i}` });
    inject(cond);
    const leave = enter(cond);
    await endedRun(cond);
    // A flush in the middle of the hold must not lose or send it.
    instances._idleHub.onPromptsUnblocked(cond.id);
    await quiesceHub(instances._idleHub);
    assert.equal(cond._promptCalls.length, 0, 'held');
    assert.equal(instances.isIdleCaller(cond.id), true, 'and still owed');
    leave();
    await landed(instances._idleHub, () => cond._promptCalls.length >= 1, cond.id);
    assert.equal(cond._promptCalls.length, 1, 'sent once');
    assert.equal(instances.isIdleCaller(cond.id), false);
    cleanup(cond);
  });
}

test('a program\'s wake decided just before the caller stops taking wakes is held, not lost', async () => {
  const cond = makeFake({ id: 'r2', sessionId: 'rs2' });
  inject(cond);
  const sent = instances._idleHub.deliver('r2', 'run-x', { run: { ...REPORT, title: 'job', cancelReason: null } });
  cond.proc = null;                  // before the send's microtask
  assert.equal(await sent, 'held');
  cleanup(cond);
});

test('a program whose caller left the registry wakes nobody', async () => {
  const cond = makeFake({ id: 'r3', sessionId: 'rs3' });
  inject(cond);
  let finish;
  instances.backgroundRuns.start({ inst: cond, title: 'job', timeoutMs: 1000, execute: () => new Promise((res) => { finish = res; }) });
  instances.backgroundRuns.drop('r3');
  finish(REPORT);
  await waitFor(() => !instances.backgroundRuns.owes('r3'), { interval: 1 });
  await quiesceHub(instances._idleHub);
  assert.equal(cond._promptCalls.length, 0);
  cleanup(cond);
});

test('an overage stop keeps the held wake of a program, and does not count it as a lost callback', async () => {
  const cond = makeFake({ id: 'r4', sessionId: 'rs4', status: 'turn', acceptsMidTurnSteering: false });
  inject(cond);
  await endedRun(cond);
  instances._directOverageStop(cond, { resume: false, resetsAt: null });
  assert.equal(cond._overageDroppedCallbacks, false);
  cond.status = 'idle';
  emitTurnEnd('r4');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'r4');
  assert.equal(cond._promptCalls.length, 1);
  cleanup(cond);
});

// ── target side: the stop's own turn_end must not spend the subscription ─────

test('a worker with a steer parked does NOT consume its subscription at that turn_end', async () => {
  const cond = makeFake({ id: 'c7', sessionId: 'cs7' });
  const work = makeFake({ id: 'w7', sessionId: 'ws7', steerPending: true });
  inject(cond, work);
  armWake('cs7', 'ws7');

  emitTurnEnd('w7');             // the turn_end the block-edge stop produced
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'the worker was cut off — it did not finish');
  assert.equal(instances._idleHub.hasArmedWake('w7'), true, 'the one-shot is still armed');

  work.steerPending = false;
  emitTurnEnd('w7');             // the steered turn's real end
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c7');
  assert.equal(cond._promptCalls.length, 1, 'delivered exactly once, one turn later');
  assert.equal(instances._idleHub.hasArmedWake('w7'), false);
  cleanup(cond, work);
});

// ── the overage stop severs the subscription graph around a stopped session ──
//
// Card 2026-0183 A2. Stopping a session must leave nothing able to wake it and
// nothing it can wake: the idle wake is `internal:true`, which the overage queue
// intercept deliberately does NOT hold, so a delivered wake starts a fresh turn
// INSIDE the lockout — the burn the stop exists to prevent.

test('stopping a session drops a subscription held by a caller with no live spawn link to it', async () => {
  // Invariant: `_directOverageStop` severs on the SUBSCRIPTION graph, not on live
  // spawn links: a conductor can be waiting on a session below it that it prompted
  // but did not spawn. The caller loses its wait, is marked so its own resume
  // prompt says so, and the stopped session's turn_end wakes nobody.
  const cond = makeFake({ id: 'c8', sessionId: 'cs8' });
  // Deliberately NOT conducted and with no callerInstanceId: only its recorded
  // parent and the prompt make the caller its owner.
  const other = makeFake({ id: 'o8', sessionId: 'os8', status: 'turn' });
  inject(cond, other);
  armWake('cs8', 'os8');
  assert.equal(instances._idleHub.hasArmedWake('o8'), true, 'precondition: subscribed');

  instances._directOverageStop(other, { resume: true, resetsAt: null, armResume: false });

  assert.equal(instances._idleHub.hasArmedWake('o8'), false, 'the subscription is severed');
  assert.equal(cond._overageDroppedCallbacks, true, 'the caller is told its callback is gone');
  assert.equal(other._interrupts, 1, 'and the session was actually stopped');

  emitTurnEnd('o8');
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'no wake reaches the stopped caller');
  cleanup(cond, other);
});

test('stopping a session also drops a wake ALREADY deferred behind a mid-turn caller', async () => {
  // Invariant: a wake held in `_deferredWakes` because its recipient was mid-turn
  // on a flagged model is dropped too. Otherwise _flushDeferredWakes delivers it at
  // the recipient's next boundary, well after the stop, and restarts the burn.
  const cond = makeFake({ id: 'c9', sessionId: 'cs9', status: 'turn', acceptsMidTurnSteering: false });
  const work = makeFake({ id: 'w9', sessionId: 'ws9', status: 'turn' });
  inject(cond, work);
  armWake('cs9', 'ws9');

  emitTurnEnd('w9');                 // the worker finished; the wake DEFERS
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'held, not delivered');
  assert.equal(instances._idleHub._deferredWakes.has('c9'), true, 'precondition: one wake deferred');

  instances._directOverageStop(work, { resume: true, resetsAt: null, armResume: false });
  assert.equal(instances._idleHub._deferredWakes.has('c9'), false, 'the deferred wake is dropped');

  cond.status = 'idle';
  emitTurnEnd('c9');                 // the recipient's own boundary
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'nothing is delivered after the stop');
  cleanup(cond, work);
});

test('an unrelated subscription is untouched by a stop elsewhere', async () => {
  // PIN: severForOverageStop is scoped to the stopped session's own edges. Driving
  // it false: widening it to a blanket clear would silently disarm every conductor
  // in the process on any single overage stop.
  const cond = makeFake({ id: 'c10', sessionId: 'cs10' });
  const keep = makeFake({ id: 'k10', sessionId: 'ks10' });
  const stop = makeFake({ id: 's10', sessionId: 'ss10', status: 'turn' });
  inject(cond, keep, stop);
  armWake('cs10', 'ks10');

  instances._directOverageStop(stop, { resume: false, resetsAt: null });

  assert.equal(instances._idleHub.hasArmedWake('k10'), true, 'the unrelated wait survives');
  assert.equal(cond._overageDroppedCallbacks, false, 'and its caller is not falsely marked');
  emitTurnEnd('k10');
  await landed(instances._idleHub, () => cond._promptCalls.length >= 1, 'c10');
  assert.equal(cond._promptCalls.length, 1, 'it still delivers normally');
  cleanup(cond, keep, stop);
});
