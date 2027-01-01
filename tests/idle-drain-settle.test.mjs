// Tests for the idle task-drain settle wake path (IdleSubscriptionHub
// _onTaskEvent / _fireSettle) — the fix for the orphaned-subscription
// deadlock: a background task completing while its worker is ALREADY idle,
// with NO re-invocation turn ever following (verified real trace: a nested
// Monitor's completion emits only task_updated + task_notification and the
// stream goes silent), used to leave the subscription waiting for a turn_end
// that never comes, until the 30-min watchdog.
//
// The settle must ALSO not reintroduce the wake-one-turn-early bug: an idle
// completion that DOES get a re-invocation turn (2nd system/init + status →
// message_start → turn_end) must wake at that turn's turn_end, not at the
// task event. Guarded two-sided: pre-arm via Instance.idleWindowDirty
// (re-invocation already opening when the drain lands), post-arm via the
// ring-seq freeze check (re-invocation opening after the arm).
//
// Three layers, mirroring tests/idle-subagent-defer.test.mjs +
// tests/mcp-subscribe-to-idle.test.mjs:
//   1. Hub-gate tests (fake instances on the manager 'event' edge)
//   2. Instance-lifecycle tests (_idleWindowDirty edges via _handleStdoutLine)
//   3. End-to-end tests (fake-claude scenarios through the MCP surface)

// The settle length is a module-load-time constant, so the env var must be
// set BEFORE src/instances.ts (→ idleSubscriptions.ts) is imported — hence
// the dynamic imports below.
process.env.ORCH_IDLE_DRAIN_SETTLE_MS = '400';
const SETTLE_MS = 400;

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { fileURLToPath } from 'node:url';
import { sleep } from './poll.mjs';
import { SessionTransition } from '../src/sessionTransition.ts';
import { noteOwner, placeUnder } from './placeUnder.mjs';

const { InstanceManager, Instance } = await import('../src/instances.ts');
const { bootServer, api, waitFor, settle, instForSession, freshProjectsRoot, rmrf, driveTurn, seedSessionJsonl } =
  await import('./helpers.mjs');
const { taskNotificationEvent } = await import('../src/taskNotification.ts');
const { WAKE_CALLBACK_MARKER, WAKE_BODY_SEP } = await import('../shared/wakeCallback.ts');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO_WS = path.join(__dirname, 'fixtures', 'scenario-ws.json');
const SCENARIO_IDLE_DRAIN = path.join(__dirname, 'fixtures', 'scenario-bg-task-idle-drain.json');
const SCENARIO_IDLE_REINVOKE = path.join(__dirname, 'fixtures', 'scenario-bg-task-idle-reinvoke.json');

// Past the settle deadline with margin, so "did the settle fire?" is decided.
const pastSettle = () => sleep(SETTLE_MS + 250);

// ---------------------------------------------------------------------------
// Layer 1: hub-gate tests with fake instances (pattern of
// idle-subagent-defer.test.mjs, extended with the settle-path surface:
// ring.nextSeq for the freeze check, idleWindowDirty for the pre-arm guard).
// ---------------------------------------------------------------------------

const instances = new InstanceManager();
after(() => instances.shutdown().catch(() => {}));

function makeFake({ id, sessionId, activeAgentTaskCount = 0, taskNotificationPending = false, idleWindowDirty = false, turnForceAborted = false }) {
  const _promptCalls = [];
  const inst = {
    id,
    sessionId,
    project: 'test-project',
    transition: new SessionTransition(),
    proc: { pid: 999 },
    status: 'idle',
    activeAgentTaskCount,
    taskNotificationPending,
    idleWindowDirty,
    _emitUi() {},
    // nextSeq present so the settle path can arm (the hub refuses to arm on a
    // ring whose freeze baseline it can't verify). Tests simulate "an event
    // arrived after the arm" by bumping nextSeq directly.
    ring: { trimmedBefore: 0, nextSeq: 0 },
    ringSnapshot() { return []; },
    // The force-abort qualifier the hub reads on EVERY consuming path, and its
    // read-and-clear. Mirrors Instance's real pair.
    turnForceAborted,
    consumeTurnForceAborted() { const was = inst.turnForceAborted; inst.turnForceAborted = false; return was; },
    async prompt(text, _atts, opts) { _promptCalls.push({ text, opts }); },
  };
  inst._promptCalls = _promptCalls;
  return inst;
}

function emitTurnEnd(id) {
  instances.emit('event', { id, ev: { kind: 'turn_end', isError: false, stopReason: 'end_turn' } });
}
function emitTaskEvent(id, subtype = 'task_notification') {
  instances.emit('event', { id, ev: { kind: 'system', subtype, data: { task_id: 'tX' } } });
}

const tick = () => sleep(20);
// _pendingSettles + subscribers are keyed by the stable instanceId; the fakes
// use id 'wN'/'cN' with sessionId 'wsN'/'csN', so probes pass the 'wN'/'cN' id.
const pendingSettles = () => instances._idleHub._pendingSettles;

function inject(cond, work) {
  instances.byId.set(cond.id, cond);
  instances.byId.set(work.id, work);
}
// Ownership + the turn that arms it. `noteDispatch` records the ownership edge;
// the ARM happens when the target enters a turn — in production that is
// Instance._setStatus's 'turn_start' emit, which these injected fakes never run,
// so the test drives onTurnStart directly.
function armWake(callerSid, targetSid, timeoutMs) {
  noteOwner(instances, callerSid, targetSid, timeoutMs);
  instances._idleHub.onTurnStart(instances.liveForSession(targetSid).id);
}
function cleanup(cond, work) {
  instances._idleSubscribers.clear();
  instances._idleHub._owners.clear();
  instances._idleHub._cancelAllSettles();
  instances.byId.delete(cond.id);
  instances.byId.delete(work.id);
}

test('orphan repro: idle task-drain with no following turn_end wakes via the settle', async () => {
  const cond = makeFake({ id: 'c1', sessionId: 'cs1' });
  const work = makeFake({ id: 'w1', sessionId: 'ws1', activeAgentTaskCount: 1 });
  inject(cond, work);
  armWake('cs1', 'ws1', 3000); // watchdog well past the settle
  const subChanges = [];
  const onSub = (e) => subChanges.push(e);
  instances.on('subscription_changed', onSub);

  // Turn ends while the bg task is live → classic defer, subscription kept.
  emitTurnEnd('w1'); await tick();
  assert.equal(cond._promptCalls.length, 0, 'deferred while the subagent runs');
  assert.equal(instances._idleHub.hasArmedWake('w1'), true);

  // The task drains while the worker is idle — the stream's last words.
  work.activeAgentTaskCount = 0;
  emitTaskEvent('w1', 'task_updated');
  emitTaskEvent('w1', 'task_notification'); // re-arms
  assert.equal(pendingSettles().size, 1, 'settle armed on the idle drain');
  await tick();
  assert.equal(cond._promptCalls.length, 0, 'no wake before the settle window elapses');

  await pastSettle();
  assert.equal(cond._promptCalls.length, 1, 'settle delivered the wake exactly once');
  assert.equal(instances._idleHub.hasArmedWake('w1'), false, 'subscription consumed');
  assert.equal(pendingSettles().size, 0, 'settle entry self-cleaned');
  assert.ok(subChanges.some(e => e.targetId === 'w1'), 'subscription_changed emitted on settle-consume');

  // The watchdog was cancelled by the consume — no second delivery at its deadline.
  await sleep(3200 - SETTLE_MS);
  assert.equal(cond._promptCalls.length, 1, 'watchdog cancelled — still exactly one delivery');

  instances.off('subscription_changed', onSub);
  cleanup(cond, work);
});

test('trap (post-arm evidence): any event after the arm freezes out the settle; turn_end delivers', async () => {
  const cond = makeFake({ id: 'c2', sessionId: 'cs2' });
  const work = makeFake({ id: 'w2', sessionId: 'ws2' });
  inject(cond, work);
  armWake('cs2', 'ws2');

  emitTaskEvent('w2', 'task_notification');
  assert.equal(pendingSettles().size, 1, 'idle drain armed the settle');
  // The re-invocation's CLI-local init/status writes advance the ring before
  // the settle fires (status stays 'idle' until message_start — the API-bound
  // part the settle must NOT outwait).
  work.ring.nextSeq += 2;

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'frozen-stream check failed → no early wake');
  assert.equal(instances._idleHub.hasArmedWake('w2'), true, 'one-shot subscription NOT consumed');

  // The re-invocation turn completes — the classic path owns the wake.
  emitTurnEnd('w2'); await waitFor(() => cond._promptCalls.length >= 1); await settle();
  assert.equal(cond._promptCalls.length, 1, 'woken exactly once, at the re-invocation turn_end');
  cleanup(cond, work);
});

// I1 (CHARACTERIZATION, not regression — it cannot red before the change that
// motivates it). `system/model_changed` is retained by EventLog.push, so a UI
// "Change model" landing inside the settle window advances ring.nextSeq and
// freezes the settle out exactly like any other retained idle-time event. That
// is accepted and documented (components/idle-wake.md → the idle task-drain settle):
// the cost is DELAY — the wake falls back to the heartbeat — never a spurious,
// early or doubled wake. This test exists so a future "fix" that force-fires
// the settle, or that makes the announce seq-less to dodge this interaction,
// trips a named test instead of surprising someone.
test('characterization: a UI model switch inside the settle window delays the wake, never loses it', async () => {
  const cond = makeFake({ id: 'c2b', sessionId: 'cs2b' });
  const work = makeFake({ id: 'w2b', sessionId: 'ws2b' });
  inject(cond, work);
  armWake('cs2b', 'ws2b');

  emitTaskEvent('w2b', 'task_notification');
  assert.equal(pendingSettles().size, 1, 'idle drain armed the settle');
  // Instance._announceModelSwitch emits ONE retained event, so the ring
  // advances by exactly one — the whole footprint a setModel switch has here.
  work.ring.nextSeq += 1;

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'the settle dropped — no early wake');
  assert.equal(instances._idleHub.hasArmedWake('w2b'), true,
    'the subscription is kept, not consumed');
  const entry = instances._idleHub.subscribers.get('w2b')?.get('c2b');
  assert.ok(entry?.timerId, 'the heartbeat stays armed, so the wake is delayed rather than lost');

  // And the ordinary path still delivers it, exactly once.
  emitTurnEnd('w2b'); await waitFor(() => cond._promptCalls.length >= 1); await settle();
  assert.equal(cond._promptCalls.length, 1, 'woken exactly once, at the next turn_end');
  cleanup(cond, work);
});

test('trap (pre-arm evidence): a dirty idle window refuses to arm; turn_end delivers', async () => {
  // Review Finding 1: task B drains while task A's re-invocation is ALREADY
  // opening (its init/status written before B's drain events, its
  // message_start still waiting on the API). The freeze check cannot see
  // evidence behind the arm point — idleWindowDirty does.
  const cond = makeFake({ id: 'c3', sessionId: 'cs3' });
  const work = makeFake({ id: 'w3', sessionId: 'ws3', idleWindowDirty: true });
  inject(cond, work);
  armWake('cs3', 'ws3');

  emitTaskEvent('w3', 'task_updated');
  emitTaskEvent('w3', 'task_notification');
  assert.equal(pendingSettles().size, 0, 'dirty idle window → no arm');

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'no wake while the re-invocation is pending');
  assert.equal(instances._idleHub.hasArmedWake('w3'), true);

  // The re-invocation turn_end (which also resets the dirty flag on a real
  // Instance) delivers through the unchanged path.
  work.idleWindowDirty = false;
  emitTurnEnd('w3'); await waitFor(() => cond._promptCalls.length >= 1); await settle();
  assert.equal(cond._promptCalls.length, 1);
  cleanup(cond, work);
});

test('gate blocks arming: mid-turn / pending notification / live tasks / no ring baseline', async () => {
  const cond = makeFake({ id: 'c4', sessionId: 'cs4' });
  const work = makeFake({ id: 'w4', sessionId: 'ws4' });
  inject(cond, work);
  armWake('cs4', 'ws4');

  // P2: a task draining MID-TURN arms nothing (that turn's turn_end wakes).
  work.status = 'turn';
  emitTaskEvent('w4', 'task_notification');
  assert.equal(pendingSettles().size, 0, 'mid-turn drain → no arm');
  work.status = 'idle';

  // P3: idle with an owed re-invocation (taskNotificationPending) arms nothing.
  work.taskNotificationPending = true;
  emitTaskEvent('w4', 'task_notification');
  assert.equal(pendingSettles().size, 0, 'pending notification → no arm');
  work.taskNotificationPending = false;

  // Live tasks remaining arms nothing.
  work.activeAgentTaskCount = 1;
  emitTaskEvent('w4', 'task_updated');
  assert.equal(pendingSettles().size, 0, 'tasks still live → no arm');
  work.activeAgentTaskCount = 0;

  // No verifiable freeze baseline (ring without nextSeq) arms nothing.
  const bare = makeFake({ id: 'w4b', sessionId: 'ws4b' });
  bare.ring = { trimmedBefore: 0 }; // pre-settle fake shape
  instances.byId.set('w4b', bare);
  armWake('cs4', 'ws4b');
  emitTaskEvent('w4b', 'task_notification');
  assert.equal(pendingSettles().size, 0, 'no ring.nextSeq → no arm');

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'nothing armed → nothing fired');
  instances.byId.delete('w4b');
  cleanup(cond, work);
});

test('a gate-false task event cancels a pending settle', async () => {
  const cond = makeFake({ id: 'c5', sessionId: 'cs5' });
  const work = makeFake({ id: 'w5', sessionId: 'ws5' });
  inject(cond, work);
  armWake('cs5', 'ws5');

  emitTaskEvent('w5', 'task_notification');
  assert.equal(pendingSettles().size, 1);
  // A new bg task starts before the settle fires; its task_updated progress
  // patch arrives with count > 0 → the pending settle is stale.
  work.activeAgentTaskCount = 1;
  work.ring.nextSeq += 1;
  emitTaskEvent('w5', 'task_updated');
  assert.equal(pendingSettles().size, 0, 'gate-false task event cancelled the settle');

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0);
  assert.equal(instances._idleHub.hasArmedWake('w5'), true);
  cleanup(cond, work);
});

test('fire-time drops: status flip (P8), instance removal, proc replacement (respawn/rewind)', async () => {
  const cond = makeFake({ id: 'c6', sessionId: 'cs6' });

  // (a) P8 — a prompt() flips status to 'turn' before the settle fires.
  const w6a = makeFake({ id: 'w6a', sessionId: 'ws6a' });
  inject(cond, w6a);
  armWake('cs6', 'ws6a');
  emitTaskEvent('w6a', 'task_notification');
  w6a.status = 'turn';
  // (b) removal — the instance disappears from byId before the settle fires.
  const w6b = makeFake({ id: 'w6b', sessionId: 'ws6b' });
  instances.byId.set('w6b', w6b);
  armWake('cs6', 'ws6b');
  emitTaskEvent('w6b', 'task_notification');
  instances.byId.delete('w6b');
  // (c) respawn/rewind — same Instance and instanceId, NEW proc (and a reset
  // ring that could coincidentally land on armSeq — the proc pin must drop it).
  const w6c = makeFake({ id: 'w6c', sessionId: 'ws6c' });
  instances.byId.set('w6c', w6c);
  armWake('cs6', 'ws6c');
  emitTaskEvent('w6c', 'task_notification');
  w6c.proc = { pid: 1000 }; // ring.nextSeq left equal to armSeq on purpose

  assert.equal(pendingSettles().size, 3);
  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'all three fire-time checks dropped the settle');
  assert.equal(instances._idleHub.hasArmedWake('w6a'), true);
  assert.equal(instances._idleHub.hasArmedWake('w6b'), true);
  assert.equal(instances._idleHub.hasArmedWake('w6c'), true);
  assert.equal(pendingSettles().size, 0, 'dropped settles self-cleaned');

  // P8 tail: the prompted turn's turn_end delivers normally.
  w6a.status = 'idle';
  emitTurnEnd('w6a'); await waitFor(() => cond._promptCalls.length >= 1); await settle();
  assert.equal(cond._promptCalls.length, 1);

  instances._idleSubscribers.clear();
  instances._idleHub._cancelAllSettles();
  for (const id of ['c6', 'w6a', 'w6b', 'w6c']) instances.byId.delete(id);
});

test('re-arm: a later task event resets the freeze baseline', async () => {
  const cond = makeFake({ id: 'c7', sessionId: 'cs7' });
  const work = makeFake({ id: 'w7', sessionId: 'ws7' });
  inject(cond, work);
  armWake('cs7', 'ws7');

  emitTaskEvent('w7', 'task_updated'); // arms at nextSeq 0
  work.ring.nextSeq = 5;               // events arrived since (e.g. the notification itself)
  emitTaskEvent('w7', 'task_notification'); // re-arms at nextSeq 5
  assert.equal(pendingSettles().size, 1);

  await pastSettle();
  assert.equal(cond._promptCalls.length, 1, 're-armed baseline matches → fires');
  cleanup(cond, work);
});

test('P5: settle armed-then-dropped still falls back to the watchdog, exactly once', async () => {
  const cond = makeFake({ id: 'c8', sessionId: 'cs8' });
  const work = makeFake({ id: 'w8', sessionId: 'ws8' });
  inject(cond, work);
  armWake('cs8', 'ws8', 1200); // watchdog past the settle

  emitTaskEvent('w8', 'task_notification');
  work.ring.nextSeq += 1; // stream moved → settle will drop; no turn_end ever follows

  await pastSettle();
  assert.equal(cond._promptCalls.length, 0, 'settle dropped, watchdog not yet due');
  await sleep(1200 - SETTLE_MS + 200);
  assert.equal(cond._promptCalls.length, 1, 'watchdog fired exactly once');
  assert.match(cond._promptCalls[0].text, /did NOT finish/);
  assert.equal(pendingSettles().size, 0);
  cleanup(cond, work);
});

test('housekeeping: turn_end / purge / disarmSilently cancel a pending settle; a heartbeat does not', async () => {
  const cond = makeFake({ id: 'c9', sessionId: 'cs9' });

  // turn_end consume cancels (and delivers through the classic path, once).
  const w9a = makeFake({ id: 'w9a', sessionId: 'ws9a' });
  inject(cond, w9a);
  armWake('cs9', 'ws9a');
  emitTaskEvent('w9a', 'task_notification');
  assert.equal(pendingSettles().has('w9a'), true);
  emitTurnEnd('w9a');
  assert.equal(pendingSettles().has('w9a'), false, 'turn_end cancelled the settle');
  await waitFor(() => cond._promptCalls.length >= 1); await settle();
  assert.equal(cond._promptCalls.length, 1);
  await pastSettle();
  assert.equal(cond._promptCalls.length, 1, 'no settle double-delivery after turn_end consumed');

  // purge as target cancels.
  const w9b = makeFake({ id: 'w9b', sessionId: 'ws9b' });
  instances.byId.set('w9b', w9b);
  armWake('cs9', 'ws9b');
  emitTaskEvent('w9b', 'task_notification');
  assert.equal(pendingSettles().has('w9b'), true);
  instances._purgeIdleFor('w9b');
  assert.equal(pendingSettles().has('w9b'), false, 'purge(target) cancelled the settle');

  // purge as (sole) caller of another target cancels that target's settle.
  const w9c = makeFake({ id: 'w9c', sessionId: 'ws9c' });
  instances.byId.set('w9c', w9c);
  armWake('cs9', 'ws9c');
  emitTaskEvent('w9c', 'task_notification');
  assert.equal(pendingSettles().has('w9c'), true);
  instances._purgeIdleFor('c9'); // cond goes away as caller
  assert.equal(pendingSettles().has('w9c'), false, 'purge(caller) cancelled the orphaned settle');

  // a silent disarm (the force:true interrupt path) of the last caller cancels.
  const w9d = makeFake({ id: 'w9d', sessionId: 'ws9d' });
  instances.byId.set('w9d', w9d);
  armWake('cs9', 'ws9d');
  emitTaskEvent('w9d', 'task_notification');
  assert.equal(pendingSettles().has('w9d'), true);
  instances.disarmIdleSilently('cs9', 'w9d');
  assert.equal(pendingSettles().has('w9d'), false, 'disarmSilently cancelled the settle');

  // The HEARTBEAT deliberately does NOT: it reports without consuming, so the
  // settle it left standing still delivers the real completion wake afterwards.
  const w9e = makeFake({ id: 'w9e', sessionId: 'ws9e' });
  instances.byId.set('w9e', w9e);
  armWake('cs9', 'ws9e', 60); // heartbeat window BEFORE the settle deadline
  emitTaskEvent('w9e', 'task_notification');
  assert.equal(pendingSettles().has('w9e'), true);
  await sleep(200);
  assert.equal(pendingSettles().has('w9e'), true, 'a heartbeat must not cancel the settle');
  const beats = cond._promptCalls.filter(c => c.text.includes('ws9e') && /did NOT finish/.test(c.text)).length;
  assert.ok(beats >= 2, `the heartbeat repeats rather than self-consuming, got ${beats}`);
  await pastSettle();
  assert.equal(pendingSettles().has('w9e'), false, 'the settle then fired and self-cleaned');
  assert.equal(instances._idleHub.hasArmedWake('w9e'), false, 'and consumed the wake');
  assert.equal(cond._promptCalls.filter(c => c.text.includes('ws9e') && /finished its turn/.test(c.text)).length, 1,
    'exactly one completion wake, from the settle the heartbeat left alone');

  instances._idleSubscribers.clear();
  instances._idleHub._cancelAllSettles();
  for (const id of ['c9', 'w9a', 'w9b', 'w9c', 'w9d', 'w9e']) instances.byId.delete(id);
});

test('a FORCE-ABORTED turn resolved by the settle reports INTERRUPTED, not finished', async () => {
  // Which path resolves an armed wake is an accident of what the worker was
  // doing, and the report must not change with it. The reachable shape is
  // ordinary: worker mid-turn with a backgrounded Agent, someone forces the abort,
  // the abort's turn_end defers on activeAgentTaskCount > 0, the subagent drains,
  // and the SETTLE delivers. Before the qualifier was read here, that owner was
  // told "finished its turn" AND handed the partial aborted output folded in as
  // the result — the exact misreport the interrupted variant exists to prevent.
  const cond = makeFake({ id: 'cA', sessionId: 'csA' });
  const work = makeFake({ id: 'wA', sessionId: 'wsA' });
  inject(cond, work);
  armWake('csA', 'wsA');       // the turn armed the wake…
  work.turnForceAborted = true; // …and then it was force-aborted mid-turn

  emitTaskEvent('wA', 'task_notification');
  assert.equal(pendingSettles().has('wA'), true);
  await pastSettle();

  assert.equal(pendingSettles().has('wA'), false, 'the settle fired');
  assert.equal(cond._promptCalls.length, 1, 'exactly one wake');
  const text = cond._promptCalls[0].text;
  assert.match(text, /was INTERRUPTED/, 'the settle path carries the abort qualifier');
  assert.doesNotMatch(text, /finished its turn/);
  assert.ok(!text.includes(WAKE_BODY_SEP),
    'and is never folded — partial aborted output must not read as a result');

  instances._idleSubscribers.clear();
  instances._idleHub._cancelAllSettles();
  for (const id of ['cA', 'wA']) instances.byId.delete(id);
});

test('a FORCE-ABORTED turn resolved by rotation completion reports INTERRUPTED too', async () => {
  // A prune resolves the same deferred wake through _onRotationComplete. Third
  // consuming path, same requirement.
  const cond = makeFake({ id: 'cB', sessionId: 'csB' });
  const work = makeFake({ id: 'wB', sessionId: 'wsB' });
  inject(cond, work);
  armWake('csB', 'wsB');
  work.turnForceAborted = true;

  instances.emit('event', { id: 'wB', ev: {
    kind: 'system', subtype: 'rotation_complete', data: { comesUpIdle: true },
  } });
  await waitFor(() => cond._promptCalls.length >= 1); await settle();

  assert.equal(cond._promptCalls.length, 1);
  assert.match(cond._promptCalls[0].text, /was INTERRUPTED/);
  assert.doesNotMatch(cond._promptCalls[0].text, /finished its turn/);

  instances._idleSubscribers.clear();
  for (const id of ['cB', 'wB']) instances.byId.delete(id);
});

test('a caller-scoped disarm leaves a pending settle standing while another owner remains', async () => {
  // The housekeeping test above disarms the LAST watcher, so it cannot tell a
  // correctly-conditional cancel from an unconditional one. With two owners the
  // settle is still owed to the survivor: cancelling it here would strand the one
  // wake point a drained-at-idle worker will ever offer.
  const a = makeFake({ id: 'cC1', sessionId: 'csC1' });
  const b = makeFake({ id: 'cC2', sessionId: 'csC2' });
  const work = makeFake({ id: 'wC', sessionId: 'wsC' });
  instances.byId.set('cC1', a); instances.byId.set('cC2', b); instances.byId.set('wC', work);
  placeUnder(work, a, b);
  armWake('csC1', 'wsC');
  armWake('csC2', 'wsC');
  assert.equal(instances._idleSubscribers.get('wC').size, 2, 'precondition: two owners armed');

  emitTaskEvent('wC', 'task_notification');
  assert.equal(pendingSettles().has('wC'), true);

  instances.disarmIdleSilently('csC1', 'wC'); // A forces an abort; B did not ask
  assert.equal(pendingSettles().has('wC'), true,
    'the settle survives — it is still owed to the other owner');
  assert.equal(instances._idleSubscribers.get('wC').size, 1);

  await pastSettle();
  assert.equal(a._promptCalls.length, 0, 'the disarmed owner hears nothing');
  assert.equal(b._promptCalls.length, 1, 'the survivor gets its wake from the settle');
  assert.match(b._promptCalls[0].text, /finished its turn/);

  instances._idleSubscribers.clear();
  instances._idleHub._cancelAllSettles();
  for (const id of ['cC1', 'cC2', 'wC']) instances.byId.delete(id);
});

// ---------------------------------------------------------------------------
// Layer 2: Instance-lifecycle tests — the _idleWindowDirty set/clear edges,
// driven through a real (unspawned) Instance's _handleStdoutLine.
// ---------------------------------------------------------------------------

function makeInstance() {
  return new Instance({
    id: 'i-dirty', project: 'test-project', cwd: '/nonexistent-cwd',
    mode: 'plan', effort: 'high', thinking: 'adaptive', model: null,
  });
}

const line = (obj) => JSON.stringify(obj);
const MESSAGE_START = line({
  type: 'stream_event',
  event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 0 } } },
});
const TURN_END = line({
  type: 'result', subtype: 'success', stop_reason: 'end_turn', duration_ms: 1,
  total_cost_usd: 0, is_error: false,
});
const INIT = line({ type: 'system', subtype: 'init', session_id: 'sid-dirty', model: 'claude-sonnet-5' });
const STATUS = line({ type: 'system', subtype: 'status', status: 'requesting' });
const taskUpdated = (taskId) => line({
  type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed', end_time: 1 },
});
const taskNotification = (taskId) => line({
  type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', output_file: '',
});

test('lifecycle: idle-time task events keep the window clean; init/status dirty it', () => {
  const inst = makeInstance();
  assert.equal(inst.idleWindowDirty, false, 'starts clean');
  // Pure task bookkeeping while idle — stays clean (the orphan drain shape).
  inst._handleStdoutLine(taskUpdated('t1'));
  inst._handleStdoutLine(taskNotification('t1'));
  assert.equal(inst.idleWindowDirty, false, 'idle task events do not dirty the window');
  // A re-invocation announces itself: idle-time init (and status) dirty it.
  inst._handleStdoutLine(INIT);
  assert.equal(inst.idleWindowDirty, true, 'idle-time system/init dirties the window');
  inst._handleStdoutLine(STATUS);
  assert.equal(inst.idleWindowDirty, true);
});

test('lifecycle: turn_end starts a fresh clean window; mid-turn events do not dirty', () => {
  const inst = makeInstance();
  inst._handleStdoutLine(INIT); // dirty while idle
  assert.equal(inst.idleWindowDirty, true);
  inst._handleStdoutLine(MESSAGE_START); // idle→turn
  assert.equal(inst.status, 'turn');
  // Mid-turn traffic must not touch the flag (it describes the IDLE window).
  inst._handleStdoutLine(STATUS);
  inst._handleStdoutLine(taskNotification('t9')); // mid-turn completion
  inst._handleStdoutLine(TURN_END);
  assert.equal(inst.status, 'idle');
  assert.equal(inst.idleWindowDirty, false, 'turn_end resets the window clean');
  // And a subsequent pure drain keeps it clean.
  inst._handleStdoutLine(taskUpdated('t2'));
  assert.equal(inst.idleWindowDirty, false);
});

// ---------------------------------------------------------------------------
// Layer 3: end-to-end through the MCP surface with fake-claude scenarios.
// ---------------------------------------------------------------------------

let ctx, baseUrl, srvInstances, home;
before(async () => {
  ctx = await bootServer({ scenarioPath: SCENARIO_WS });
  ({ baseUrl } = ctx);
  srvInstances = ctx.instances;
});
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); });
afterEach(async () => {
  await srvInstances.shutdown();
  srvInstances._idleSubscribers?.clear();
  srvInstances._idleHub?._owners.clear();
  srvInstances._idleHub?._cancelAllSettles();
  await rmrf(home);
});

let nextRpcId = 1;
async function rpc(method, params, { caller } = {}) {
  const id = nextRpcId++;
  // The caller is the public sessionId in the MCP URL path.
  const url = baseUrl + '/mcp' + (caller ? `/${encodeURIComponent(caller)}` : '') + '?format=text';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: res.status, body: await res.json() };
}
async function callTool(name, args, opts) {
  const { body } = await rpc('tools/call', { name, arguments: args }, opts);
  assert.ok(body?.result, `tools/call ${name} returned no result; body=${JSON.stringify(body)}`);
  return JSON.parse(body.result.content[0].text);
}
// A `.conduct` conductor — the only kind of session offered the drive tools.
async function spawnDriver() {
  const r = await api(baseUrl, 'POST', '/api/instances', {
    project: CONDUCT_PROJECT_NAME, role: 'conductor', playbookEnforcement: 'warn', mode: 'bypassPermissions',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = srvInstances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  return inst.sessionId;
}

async function spawnReadyWithScenario(project, scenarioPath) {
  const prev = process.env.FAKE_CLAUDE_SCENARIO;
  if (scenarioPath) process.env.FAKE_CLAUDE_SCENARIO = scenarioPath;
  try {
    const spawn = await callTool('spawn_instance', { project, mode: 'bypassPermissions' });
    await waitFor(() => instForSession(srvInstances, spawn.sessionId)?.status === 'idle');
    return spawn.sessionId;
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prev;
  }
}
const wakeStubs = (inst, targetId) => inst.ringSnapshot().filter(ev =>
  ev.kind === 'user_echo' && typeof ev.text === 'string'
  && ev.text.includes(targetId) && ev.text.includes('get_recent_messages'));

test('e2e orphan: bg task drains at idle with no re-invocation → settle wakes the caller', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
  const callerId = await spawnDriver();
  const targetId = await spawnReadyWithScenario('p', SCENARIO_IDLE_DRAIN);
  placeUnder(instForSession(srvInstances, targetId), instForSession(srvInstances, callerId));

  // Drive the target's single turn: the send records ownership and the turn start
  // arms the wake, then turn_end fires while the bg task is live (deferred), then
  // task_updated + task_notification arrive at idle and the stream goes silent —
  // the orphan repro.
  await driveTurn(srvInstances, targetId,
    () => callTool('send_prompt', { sessionId: targetId, text: 'go' }, { caller: callerId }));
  assert.equal(srvInstances._idleHub.hasArmedWake(instForSession(srvInstances, targetId).id), true,
    'deferred at turn_end (bg task still live)');

  const caller = instForSession(srvInstances, callerId);
  await waitFor(() => wakeStubs(caller, targetId).length > 0);
  const stubs = wakeStubs(caller, targetId);
  assert.equal(stubs.length, 1, 'exactly one wake delivered');
  assert.ok(stubs[0].text.startsWith(WAKE_CALLBACK_MARKER), 'idle caller gets the folded stub');
  assert.ok(stubs[0].text.includes(WAKE_BODY_SEP), 'folded stub carries the payload fold');
  assert.equal(srvInstances._idleHub.hasArmedWake(instForSession(srvInstances, targetId).id), false, 'subscription consumed');

  // Proves the wake came from the settle: the worker's stream ended at ONE
  // turn_end (no re-invocation turn ever ran).
  const target = instForSession(srvInstances, targetId);
  assert.equal(target.ringSnapshot().filter(ev => ev.kind === 'turn_end').length, 1);
});

test('e2e trap: idle completion WITH a re-invocation turn → no early wake, single wake at its turn_end', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
  const callerId = await spawnDriver();
  const targetId = await spawnReadyWithScenario('p', SCENARIO_IDLE_REINVOKE);
  placeUnder(instForSession(srvInstances, targetId), instForSession(srvInstances, callerId));

  await driveTurn(srvInstances, targetId,
    () => callTool('send_prompt', { sessionId: targetId, text: 'go' }, { caller: callerId }));

  const caller = instForSession(srvInstances, callerId);
  const target = instForSession(srvInstances, targetId);

  // Fixture timing (150ms spacing): notification → init(+150) → status(+300)
  // → message_start(+450) …; the 400ms settle deadline falls BEFORE the
  // re-invocation's message_start, i.e. inside the API-bound silence where a
  // broken settle would fire early. When the second message_start is visible
  // the deadline has passed — assert nothing fired.
  try {
    await waitFor(() => target.ringSnapshot().filter(ev => ev.kind === 'message_start').length >= 2);
  } catch (err) {
    err.message += ` | ring=[${target.ringSnapshot().map(e => e.kind + (e.subtype ? ':' + e.subtype : '')).join(',')}]`
      + ` | status=${target.status} proc=${!!target.proc}`;
    throw err;
  }
  assert.equal(wakeStubs(caller, targetId).length, 0,
    'no wake during the notification → re-invocation window');
  assert.equal(srvInstances._idleHub.hasArmedWake(instForSession(srvInstances, targetId).id), true, 'one-shot not consumed early');

  // The re-invocation turn's turn_end delivers — exactly once.
  await waitFor(() => wakeStubs(caller, targetId).length > 0);
  await sleep(SETTLE_MS + 250); // past any straggler settle
  assert.equal(wakeStubs(caller, targetId).length, 1, 'exactly one wake, no settle double-fire');
  assert.equal(srvInstances._idleHub.hasArmedWake(instForSession(srvInstances, targetId).id), false);
  assert.equal(target.ringSnapshot().filter(ev => ev.kind === 'turn_end').length, 2,
    'the wake corresponds to the re-invocation turn completing');
});

// Replayed history never reaches the wake hubs. The only path that routes
// replayed events into Instance._emitUi(…, { replayed: true }) is
// Instance.loadHistory, whose only caller is Instance.launch — reached from
// _doCreateResolved (create, resume, fork), respawn, rewindToUserMessage and
// pruneSession (its relaunch and its rollback). Rotation (`/clear`) and renewal
// replay nothing, and a browser reload is served from the ring and the archive
// without re-emitting. loadHistory's emit loop runs after an async transcript
// read, so it can land while the instance is `turn` (a wake delivered to a
// spawning caller calls prompt(), which has no spawning guard), `exited` /
// `crashed`, or `idle` (that prompt's turn ended before the read did) — and in
// `idle` a replayed task_notification would arm an idle-drain settle or fire an
// armed renewal's `/clear`. The filter is load-bearing: the hubs act on
// turn_end, steer_settled, rotation_complete, task_updated and
// task_notification, and replay emits task_notification. It emits none of the
// others, so filtering ALL replayed events from both hub registrations changes
// nothing else, and stops a reload from arming a settle or firing an armed
// renewal.
//
// PINS: a replayed task_notification reaches the manager's event stream (so
// clients render it) but neither hub, even while the instance is idle; the same
// event emitted live reaches both.
test('e2e: a replayed task_notification never reaches either wake hub, even while the instance is idle', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
  const sid = await spawnReadyWithScenario('p');
  const inst = instForSession(srvInstances, sid);
  assert.equal(inst.status, 'idle', 'precondition: the replay runs while idle');
  const replaySid = '7b1f9a52-3c4d-4e8f-9a01-b2c3d4e5f607';
  await seedSessionJsonl(inst.transcriptPlace, replaySid, [{
    type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-01T18:56:26.021Z', sessionId: replaySid,
    content: '<task-notification>\n<task-id>byncs4grx</task-id>\n<tool-use-id>toolu_018MKm8vtqnn6GpMTLzD3Ncu</tool-use-id>\n<output-file>/tmp/claude-UID/-workspace-project/s/tasks/byncs4grx.output</output-file>\n<status>completed</status>\n<summary>Background command "bg ok" completed (exit code 0)</summary>\n</task-notification>',
  }]);
  const seen = { manager: [], idle: [], renew: [] };
  const spy = (hub, into) => { const orig = hub.onEvent; hub.onEvent = (e) => { into.push(e); return orig.call(hub, e); }; };
  spy(srvInstances._idleHub, seen.idle);
  spy(srvInstances._sessionRenew, seen.renew);
  const onManager = (e) => seen.manager.push(e);
  srvInstances.on('event', onManager);
  const isTn = (e) => e.ev?.kind === 'system' && e.ev.subtype === 'task_notification';
  try {
    await inst.loadHistory(replaySid);
    assert.equal(seen.manager.filter(isTn).length, 1, 'the replayed event reached the manager event stream');
    assert.deepEqual(seen.idle.filter(isTn), [], 'the idle hub never saw it');
    assert.deepEqual(seen.renew.filter(isTn), [], 'the renewal controller never saw it');

    // Control: the same kind of event, emitted live, reaches both.
    inst._emitUi(taskNotificationEvent({
      taskId: 'tLive', toolUseId: 'tuLive', status: 'completed', outputFile: '', name: 'live', exitCode: 0, summary: 's', notified: true,
    }));
    assert.equal(seen.idle.filter(isTn).length, 1, 'a live notification reaches the idle hub');
    assert.equal(seen.renew.filter(isTn).length, 1, 'a live notification reaches the renewal controller');
  } finally {
    delete srvInstances._idleHub.onEvent;
    delete srvInstances._sessionRenew.onEvent;
    srvInstances.off('event', onManager);
  }
});
