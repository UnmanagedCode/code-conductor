// A session's own message to its conductors (IdleSubscriptionHub
// .notifyOwners → deliver, behind the notify_conductor tool): who gets it, when,
// how it reads, and that the sender's turn-end wake is still owed afterwards.
// Also the send-time re-check deliver() makes for every wake.
//
// Hub-level, on a real InstanceManager with plain-object fakes in byId — the rig
// of idle-wake-hold, with each send also recording the status it found.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitFor } from './poll.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { hold } from './transitionHolds.mjs';
import { InstanceManager } from '../src/instances.ts';
import { posixPlatform } from '../src/platform/posix.ts';
import { SessionTransition } from '../src/sessionTransition.ts';
import { WAKE_BODY_SEP, parseWakeCallback } from '../shared/wakeCallback.ts';
import { noteOwner, placeUnder } from './placeUnder.mjs';

function rig(t) {
  const instances = new InstanceManager({ platform: posixPlatform });
  const hub = instances._idleHub;
  const mk = (id, over = {}) => {
    const inst = {
      id, sessionId: `${id}-s`, project: 'p', proc: { pid: 1 }, status: 'idle', calls: [],
      acceptsMidTurnSteering: true, steerPending: false, activeAgentTaskCount: 0, backgroundJobs: [],
      taskNotificationPending: false, idleWindowDirty: false,
      transition: new SessionTransition(),
      _stopInterruptedTurn: false, turnForceAborted: false,
      consumeTurnForceAborted() { return false; },
      _emitUi() {}, ring: { trimmedBefore: 0, nextSeq: 0, seams: [] }, ringSnapshot() { return []; },
      summary() { return { id, sessionId: inst.sessionId, status: inst.status }; },
      // A sent wake opens a turn, as Instance.prompt → _setStatus('turn') does.
      async prompt(text) {
        inst.calls.push({ text, during: inst.status, ...parseWakeCallback(text) });
        if (inst.status !== 'turn') start(inst);
      },
      ...over,
    };
    instances.byId.set(id, inst);
    return inst;
  };
  const own = (owner, target) => noteOwner(instances, owner.sessionId, target.sessionId);
  const start = (x) => { x.status = 'turn'; hub.onTurnStart(x.id); };
  const emit = (x, ev) => instances.emit('event', { id: x.id, ev });
  const end = (x) => { x.status = 'idle'; emit(x, { kind: 'turn_end', isError: false, stopReason: 'end_turn' }); };
  const quiesce = () => quiesceHub(hub);
  // `inst` has been sent `n` texts in all, and nothing more is on its way.
  const landed = async (inst, n) => {
    await waitFor(() => inst.calls.length >= n, { interval: 2, label: `${inst.id} to get ${n}` });
    await quiesce();
    assert.equal(inst.calls.length, n);
  };
  t.after(async () => {
    for (const subs of hub.subscribers.values()) for (const { timerId } of subs.values()) clearInterval(timerId);
    hub.subscribers.clear();
    hub._cancelAllSettles();
    await instances.shutdown().catch(() => {});
  });
  const notify = (from, message) => instances.notifyOwners(from.sessionId, message);
  return { instances, hub, mk, own, start, end, emit, quiesce, landed, notify };
}

// P owns C, and C is mid-turn.
function pair(r, over = {}) {
  const P = r.mk('P', over), C = r.mk('C');
  r.own(P, C);
  r.start(C);
  return { P, C };
}
const UNSTEERABLE_BUSY = { status: 'turn', acceptsMidTurnSteering: false };
const DELIVERED = { delivered: 1, held: 0 };
const HELD = { delivered: 0, held: 1 };

// Invariant: every conductor waiting on the sender gets the message — its spawner,
// and one further up that prompted it — and one that did not prompt it does not.
test('both kinds of owner get the message; a grand-owner does not', async (t) => {
  const r = rig(t);
  const A = r.mk('A'), B = r.mk('B'), G = r.mk('G');
  const C = r.mk('C', { callerInstanceId: 'B' });
  placeUnder(C, B, A, G);
  r.own(A, C);
  r.own(G, A);
  r.start(C);
  assert.deepEqual(await r.notify(C, 'found it'), { delivered: 2, held: 0 });
  await r.quiesce();
  assert.deepEqual([A, B, G].map(x => x.calls.map(c => c.body)), [['found it'], ['found it'], []]);
});

// Invariant: a message nobody will get is refused, never reported as delivered.
test('no live conductor: NO_CONDUCTOR', async (t) => {
  await t.test('no owner', async (t) => {
    const r = rig(t);
    const C = r.mk('C');
    r.start(C);
    assert.equal((await r.notify(C, 'm')).code, 'NO_CONDUCTOR');
  });
  await t.test("the sender is a background program's agent", async (t) => {
    const r = rig(t);
    const P = r.mk('P');
    const C = r.mk('C', { callerInstanceId: 'P', runId: 'run-00000001' });
    r.start(C);
    assert.equal((await r.notify(C, 'm')).code, 'NO_CONDUCTOR');
    assert.equal(P.calls.length, 0);
  });
  await t.test('the owner has no process and none coming', async (t) => {
    const r = rig(t);
    const { P, C } = pair(r);
    P.proc = null;
    assert.equal((await r.notify(C, 'm')).code, 'NO_CONDUCTOR');
    assert.equal(P.calls.length, 0);
  });
  await t.test('the owner dies before the send', async (t) => {
    const r = rig(t);
    const { P, C } = pair(r);
    const result = r.notify(C, 'm');
    P.proc = null;
    assert.equal((await result).code, 'NO_CONDUCTOR');
    assert.equal(P.calls.length, 0);
  });
});

// Invariant: an owner this turn cannot wake is not sent the message, and the
// sender is told so with its own code.
test('an owner that cannot be woken by this turn: CONDUCTOR_UNREACHABLE, nothing sent', async (t) => {
  const cases = {
    'the hub is draining for a restart': (r) => r.hub.suspend(),
    'the sender was stopped for overage': (r) => r.hub.severForOverageStop('C'),
    'the conductor was stopped for overage': (r) => r.hub.severForOverageStop('P'),
    'the conductor force-interrupted this turn': (r) => r.hub.disarmSilently('C', 'P'),
  };
  for (const [name, cut] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const r = rig(t);
      const P = r.mk('P'), C = r.mk('C', { callerInstanceId: 'P' });
      r.start(C);
      assert.equal(r.hub.hasArmedWake('C'), true, 'premise: armed');
      cut(r);
      assert.equal((await r.notify(C, 'm')).code, 'CONDUCTOR_UNREACHABLE');
      await r.quiesce();
      assert.equal(P.calls.length, 0);
    });
  }
});

// Invariant: an idle conductor is woken once, with the message whole and
// byte-for-byte, whatever it contains.
test('an idle conductor is woken once with the full text', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r);
  const message = `\n  line one\n\nline two${WAKE_BODY_SEP}after\n`;
  assert.deepEqual(await r.notify(C, message), DELIVERED);
  await r.landed(P, 1);
  assert.ok(P.calls[0].text.endsWith(message), 'verbatim and last');
  assert.equal(P.calls[0].kind, 'message');
  assert.equal(P.calls[0].body, message);
});

// Invariant: a conductor that takes mid-turn messages gets this one during its
// running turn.
test('a steerable mid-turn conductor gets the message during its turn', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r, { status: 'turn' });
  assert.deepEqual(await r.notify(C, 'now'), DELIVERED);
  assert.equal(P.calls.length, 1);
  assert.equal(P.calls[0].during, 'turn');
});

// Invariant: for a conductor that takes nothing mid-turn, messages and the
// turn-end wake behind them go out in order, one per turn, none lost and none
// written into a running turn.
test('an unsteerable conductor gets held messages and then the turn-end wake, one per boundary', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r, UNSTEERABLE_BUSY);
  for (const m of ['one', 'two', 'three']) assert.deepEqual(await r.notify(C, m), HELD);
  r.end(C);
  await r.quiesce();
  assert.equal(P.calls.length, 0, 'nothing into the running turn');
  for (let n = 1; n <= 4; n++) { r.end(P); await r.landed(P, n); }
  r.end(P);
  await r.quiesce();
  assert.deepEqual(P.calls.map(c => c.kind), ['message', 'message', 'message', 'report']);
  assert.deepEqual(P.calls.slice(0, 3).map(c => c.body), ['one', 'two', 'three']);
  assert.match(P.calls[3].summary, /finished its turn/);
  assert.ok(P.calls.every(c => c.during === 'idle'));
});

// Invariant: two ordinary wakes held together reach an unsteerable conductor in
// two turns — the second is not written into the turn the first one opened.
test('two ordinary held wakes reach an unsteerable conductor one per boundary', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r, UNSTEERABLE_BUSY);
  const D = r.mk('D');
  r.own(P, D); r.start(D);
  r.end(C); r.end(D);
  for (let n = 1; n <= 2; n++) { r.end(P); await r.landed(P, n); }
  r.end(P);
  await r.quiesce();
  assert.ok(P.calls.every(c => c.during === 'idle' && c.kind === 'report'));
  assert.deepEqual(P.calls.map(c => ['C-s', 'D-s'].find(s => c.summary.includes(s))).sort(), ['C-s', 'D-s']);
});

// Invariant: the one-per-boundary rule is the unsteerable conductor's alone — a
// steerable one gets every held wake at the boundary that releases them.
test('two ordinary held wakes reach a steerable conductor at one boundary', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r);
  const D = r.mk('D');
  r.own(P, D); r.start(D);
  const release = hold(P, 'respawn');
  r.end(C); r.end(D);
  await r.quiesce();
  assert.equal(P.calls.length, 0, 'premise: both held');
  release();
  r.hub.onPromptsUnblocked('P');
  await r.landed(P, 2);
});

// Invariant: a message for a conductor whose process is being replaced is kept
// and sent once it can be prompted again.
test('a message is held while the conductor is being replaced, then sent', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r);
  const release = hold(P, 'respawn');
  P.proc = null;
  assert.deepEqual(await r.notify(C, 'kept'), HELD);
  P.proc = { pid: 2 };
  release();
  r.hub.onPromptsUnblocked('P');
  await r.landed(P, 1);
  assert.equal(P.calls[0].body, 'kept');
});

// Invariant: a send that fails while the conductor is alive is reported as held,
// and is delivered at its next boundary.
test('a refused send counts as held and is redelivered', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r);
  const prompt = P.prompt;
  P.prompt = async () => { P.prompt = prompt; throw new Error('refused'); };
  assert.deepEqual(await r.notify(C, 'again'), HELD);
  assert.equal(P.calls.length, 0);
  r.hub.onPromptsUnblocked('P');
  await r.landed(P, 1);
  assert.equal(P.calls[0].body, 'again');
});

// The phrases a conductor tells the other stubs by.
const REPORT_PHRASES = /finished its turn|did NOT finish|EXITED/;
// A promise of another wake, which a killed or interrupted sender would break.
const LATER_WAKE = /separately|wakes? you|will be woken/;

// Invariant: the summary names the sender and says whether it is in a turn,
// judged when the message is sent; it never says "mid-turn", promises no later
// wake, and never reads as one of the turn-end, heartbeat or exit reports.
test('the summary says still working, or no longer in a turn', async (t) => {
  const cases = {
    'still in its turn': [() => {}, true],
    'turn ended': [(r, C) => r.end(C), false],
    exited: [(r, C) => { C.proc = null; C.status = 'exited'; }, false],
    'gone from the registry': [(r, C) => { r.hub.purge('C'); r.instances.byId.delete(C.id); }, false],
  };
  for (const [name, [then, working]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const r = rig(t);
      const { P, C } = pair(r, UNSTEERABLE_BUSY);
      await r.notify(C, 'news');
      then(r, C);
      r.end(P);
      await waitFor(() => P.calls.length >= 1, { interval: 2 });
      const { summary, body } = P.calls[0];
      assert.equal(body, 'news');
      assert.ok(summary.includes('`C-s`'), summary);
      assert.equal(/still working/.test(summary), working, summary);
      assert.equal(/no longer in a turn/.test(summary), !working, summary);
      assert.doesNotMatch(summary, REPORT_PHRASES);
      assert.doesNotMatch(summary, LATER_WAKE);
      assert.doesNotMatch(summary, /mid-turn/i);
    });
  }
});

// Invariant: a sender that is idle while its owner's wake is held can still send
// its owner a message, which says it is no longer in a turn and leaves the hold.
test('an idle lead whose wake is held reaches its owner', async (t) => {
  const r = rig(t);
  const { P, L } = lead(r);
  r.end(L);
  assert.equal(r.hub._holding.has('L'), true, 'premise: held');
  assert.equal(L.status, 'idle', 'premise: not in a turn');
  assert.deepEqual(await r.notify(L, 'early news'), DELIVERED);
  await r.landed(P, 1);
  assert.deepEqual([P.calls[0].kind, P.calls[0].body], ['message', 'early news']);
  assert.match(P.calls[0].summary, /no longer in a turn/);
  assert.doesNotMatch(P.calls[0].summary, LATER_WAKE);
  assert.doesNotMatch(P.calls[0].summary, /mid-turn/i);
  assert.equal(r.hub._holding.has('L'), true, 'still held');
});

// Invariant: a message spends nothing that belongs to the turn-end wake. The
// armed entry and its heartbeat timer, the decline note and the human's prompts
// are as they were, and the later turn end still sends exactly one wake, carrying
// them — whether the message was sent, held or dropped.
test('the turn-end wake is untouched by a message', async (t) => {
  const cases = {
    'sent to an idle conductor': [{}, (r, C) => r.notify(C, 'm'), 1],
    'held for an unsteerable one': [UNSTEERABLE_BUSY, (r, C) => r.notify(C, 'm'), 1],
    'dropped for a dead one': [{}, async (r, C, P) => {
      const proc = P.proc;
      P.proc = null;
      assert.equal(await r.hub.deliver('P', 'C', { message: 'm' }), 'dropped');
      P.proc = proc;
    }, 0],
  };
  for (const [name, [over, act, messages]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const r = rig(t);
      const { P, C } = pair(r, over);
      r.emit(C, { kind: 'user_echo', text: 'human words', author: 'human' });
      r.hub.noteRenewalDeclined('C', 'P-s');
      const entry = r.hub.subscribers.get('C').get('P');
      const timer = entry.timerId;
      await act(r, C, P);
      assert.equal(r.hub.subscribers.get('C').get('P'), entry, 'still armed, same entry');
      assert.equal(entry.timerId, timer, 'same heartbeat');
      r.end(C);
      await r.quiesce();
      for (let i = 0; i <= messages; i++) { if (P.status === 'turn') r.end(P); await r.quiesce(); }
      const reports = P.calls.filter(c => c.kind === 'report');
      const sent = P.calls.filter(c => c.kind === 'message');
      assert.equal(sent.length, messages);
      for (const m of sent) assert.doesNotMatch(m.text, /DECLINED|human words/);
      assert.equal(reports.length, 1, 'exactly one turn-end wake');
      assert.match(reports[0].summary, /finished its turn/);
      assert.match(reports[0].summary, /DECLINED/);
      assert.match(reports[0].summary, /human words/);
    });
  }
});

// P owns the lead L, L owns G; L and G are mid-turn.
function lead(r) {
  const P = r.mk('P'), L = r.mk('L'), G = r.mk('G');
  r.own(P, L); r.own(L, G);
  r.start(L); r.start(G);
  return { P, L, G };
}

// Invariant: a worker's message to a lead whose owner's wake is held does not
// release that wake; it goes out once, when the lead has nothing left to wait on.
test('a message to a held lead does not wake the lead\'s owner', async (t) => {
  const r = rig(t);
  const { P, L, G } = lead(r);
  r.end(L);
  assert.equal(r.hub._holding.has('L'), true, 'premise: held');
  assert.deepEqual(await r.notify(G, 'half way'), DELIVERED);
  await r.landed(L, 1);
  assert.equal(P.calls.length, 0);
  r.end(L);
  await r.quiesce();
  assert.equal(P.calls.length, 0, 'the lead still waits on its worker');
  r.end(G);
  await r.landed(L, 2);
  r.end(L);
  await r.landed(P, 1);
  assert.equal(P.calls[0].kind, 'report');
});

// Invariant: a lead whose own turn end would be held can still tell its owner
// something while its worker runs.
test('a lead reaches its owner while its worker runs', async (t) => {
  const r = rig(t);
  const { P, L } = lead(r);
  assert.deepEqual(await r.notify(L, 'plan changed'), DELIVERED);
  await r.landed(P, 1);
  r.end(L);
  await r.quiesce();
  assert.equal(P.calls.length, 1, 'and its turn end is still held');
});

// Invariant: an overage stop of either end drops a message already held, so the
// recipient's next boundary starts no turn.
test('a held message is dropped by an overage stop of the sender or the conductor', async (t) => {
  for (const stopped of ['C', 'P']) {
    await t.test(stopped, async (t) => {
      const r = rig(t);
      const { P, C } = pair(r, UNSTEERABLE_BUSY);
      assert.deepEqual(await r.notify(C, 'm'), HELD);
      r.hub.severForOverageStop(stopped);
      r.end(P);
      await r.quiesce();
      assert.equal(P.calls.length, 0);
    });
  }
});

// Invariant: wake_delivered marks a message as one, without its text, and leaves
// the turn-end wake unmarked.
test('wake_delivered carries message:true for a message only', async (t) => {
  const r = rig(t);
  const { P, C } = pair(r);
  const seen = [];
  r.instances.on('wake_delivered', (w) => seen.push(w));
  await r.notify(C, 'secret words');
  r.end(C);
  await r.landed(P, 2);
  assert.deepEqual(seen.map(w => w.message), [true, undefined]);
  assert.doesNotMatch(JSON.stringify(seen), /secret words/);
});
