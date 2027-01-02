// A conductor is woken by the sessions below it in the spawn tree, and by no
// other. Sessions that are not below each other can prompt each other without
// either being woken, and adopt_session puts a session below the one that calls it.
//
// The rig: tests/relaunchCase.mjs — a real server, the test playing every CLI, so
// a turn ends when the test says so and a callback loop cannot run away.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { api, waitFor, instForSession, seedSessionJsonl } from './helpers.mjs';
import { boot, callAs, freeform, sectionLead, worker } from './relaunchCase.mjs';
import { placeUnder } from './placeUnder.mjs';
import { say, textOf } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { localPlace } from '../src/projects.ts';
import { isPersistent, loadSessions, sessionsFile } from '../src/sessionStore.ts';
import { WAKE_CALLBACK_MARKER } from '../shared/wakeCallback.ts';

// Ends turns, in the order the sessions are given, until none is in one. The cap
// bounds a callback loop.
async function playOut(r, sessions, cap = 8) {
  for (let i = 0; i < cap; i++) {
    const busy = sessions.find((s) => s.status === 'turn');
    if (!busy) return;
    await r.finish(busy);
  }
}

// What a session's CLI was sent, in order: a wake, or a message somebody wrote.
const received = (inst) => inst.proc.sent.filter((m) => m.type === 'user')
  .map((m) => (textOf(m).includes(WAKE_CALLBACK_MARKER) ? 'wake' : 'message'));

// An MCP call's result object.
async function result(r, caller, name, args) {
  const body = await callAs(r, caller, name, args);
  assert.equal(body.result?.isError ?? false, false, JSON.stringify(body));
  return JSON.parse(body.result.content[0].text);
}

// × or Archive: the session leaves the registry. Its transcript stays, so that it
// can be resumed.
async function stop(r, inst) {
  await seedSessionJsonl(localPlace(path.join(r.projectsRoot, inst.project)), inst.backingSessionId);
  await r.ok(r.remove(inst));
  assert.equal(r.instances.byId.has(inst.id), false, 'premise: the stopped session left the registry');
}

// A turn of the user's.
async function userTurn(r, inst) {
  await inst.prompt('from the user', [], { author: 'human' });
  await r.finish(inst);
}

const wakesAbout = (r, inst) => r.wakes().filter(({ text }) => text.includes(inst.sessionId));

// Invariant: a prompt between two conductors costs the receiver one turn, and no
// turn end wakes either of them.
test('two conductors that prompt each other are not woken by each other', async (t) => {
  const r = await boot(t);
  const a = await r.conductor();
  const b = await r.conductor();
  await r.dispatch(a, b);
  await r.dispatch(b, a);
  await playOut(r, [a, b]);
  await quiesceHub(r.hub);
  assert.deepEqual({ a: received(a), b: received(b) }, { a: ['message'], b: ['message'] });
  assert.deepEqual([a.status, b.status], ['idle', 'idle']);
});

// Invariant: callbacks run up the tree only.
test('a section lead that prompts its lead is not woken by it, and the lead is still woken by the section lead', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const lead = await sectionLead(r, c);
  await r.dispatch(c, lead);
  await r.dispatch(lead, c);
  await playOut(r, [c, lead]);
  await quiesceHub(r.hub);
  assert.deepEqual({ c: received(c), lead: received(lead) }, { c: ['message', 'wake'], lead: ['message'] });
  assert.ok(r.wakes()[0].text.includes(lead.sessionId));
  assert.deepEqual([c.status, lead.status], ['idle', 'idle']);
});

// ── which sessions are below a conductor ─────────────────────────────────────

// Invariant: a session in between counts whether it runs, is stopped, or is only
// known from the store's file.
for (const [what, between] of [
  ['runs', async () => {}],
  ['is stopped', stop],
  ['is stopped and the store is read again', async (r, lead) => {
    await stop(r, lead);
    // A new file, so that the store's cache does not answer for it.
    await fs.copyFile(sessionsFile(), `${sessionsFile()}.copy`);
    await fs.rename(`${sessionsFile()}.copy`, sessionsFile());
    await loadSessions();
  }],
]) {
  test(`a conductor that prompts its section lead's worker is woken by it while the section lead ${what}`, async (t) => {
    const r = await boot(t);
    const c = await r.conductor();
    const lead = await sectionLead(r, c);
    const w = await worker(r, lead, freeform);
    await between(r, lead);
    const res = await result(r, c, 'send_prompt', { sessionId: w.sessionId, text: 'go' });
    assert.equal('noCallback' in res, false, JSON.stringify(res));
    await waitFor(() => w.status === 'turn');
    await r.finish(w);
    assert.equal(wakesAbout(r, w).filter(({ child }) => child === c.proc).length, 1, 'the conductor is woken once');
  });
}

// Invariant: a walk over records that form a cycle ends, and sessions above each
// other own each other through no prompt; one below the cycle is below both.
test('ancestorsOf ends on a cyclic record, and neither session is below the other', async (t) => {
  const r = await boot(t);
  const [a, b, c] = [await r.conductor(), await r.conductor(), await r.session()];
  a.parentSessionId = b.sessionId;
  b.parentSessionId = a.sessionId;
  c.parentSessionId = a.sessionId;
  const above = (x) => [...r.instances.ancestorsOf(x.sessionId)];
  assert.deepEqual([above(a), above(b), above(c)], [[b.sessionId], [a.sessionId], [a.sessionId, b.sessionId]]);
  const below = (x, y) => r.instances.isBelow(x.sessionId, y.sessionId);
  assert.deepEqual([below(a, b), below(b, a), below(c, a), below(c, b)], [false, false, true, true]);
});

// Invariant: two sessions are never each other's spawner, so a resume that turns
// the tree round leaves one waker.
test('a session resumed by its own worker does not take that worker back', async (t) => {
  const r = await boot(t);
  const a = await r.conductor();
  const b = await sectionLead(r, a);
  await stop(r, a);
  const resumed = await result(r, b, 'spawn_instance', {
    resume: a.sessionId, mode: 'bypassPermissions', playbook: 'section-lead', stage: 'section-lead',
  });
  assert.equal(resumed.sessionId, a.sessionId, JSON.stringify(resumed));
  const back = await waitFor(() => {
    const inst = instForSession(r.instances, a.sessionId);
    return inst?.status === 'idle' && inst;
  });
  assert.equal(back.callerInstanceId, b.id, 'the resumed session is its resumer\'s worker');
  assert.notEqual(b.callerInstanceId, back.id, 'and not its resumer\'s spawner');
  await r.dispatch(b, back);
  await r.dispatch(back, b);
  await playOut(r, [b, back]);
  await quiesceHub(r.hub);
  assert.deepEqual({ b: received(b), back: received(back) }, { b: ['message', 'wake'], back: ['message'] });
});

// ── what a call outside the tree returns ─────────────────────────────────────

// A pending AskUserQuestion, so that answer_question has something to answer.
async function ask(inst) {
  const input = JSON.stringify({ questions: [{ question: 'Q1', options: [{ label: 'Yes' }] }] });
  for (const event of [
    { type: 'message_start', message: { id: 'msg_q', role: 'assistant' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: input } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_stop' },
  ]) say(inst.proc, { type: 'stream_event', event });
  await waitFor(() => inst.ring.toArray().some((ev) => ev.kind === 'user_question'));
}

const SENDS = {
  send_prompt: { text: 'hello' },
  approve_plan: {},
  reject_plan: {},
  answer_question: { answers: [{ option: 'Yes' }] },
  renew_session: {},
};

// Invariant: the call does its work wherever the target is; only a caller above
// the target is woken, and any other caller is told that it is not.
for (const [tool, args] of Object.entries({ ...SENDS, set_idle_timeout: { timeoutSeconds: 60 } })) {
  for (const inTree of [true, false]) {
    test(`${tool} on a session ${inTree ? 'in the caller\'s tree: woken, and no noCallback' : 'outside the caller\'s tree: done, not woken, and told so'}`, async (t) => {
      const r = await boot(t);
      const c = await r.conductor();
      const w = await r.session();
      if (inTree) placeUnder(w, c);
      if (tool === 'answer_question') await ask(w);
      const before = received(w).length;

      const res = await result(r, c, tool, { sessionId: w.sessionId, ...args });

      assert.equal(res.ok ?? true, true, JSON.stringify(res));
      if (tool in SENDS) {
        await waitFor(() => w.status === 'turn', { label: 'the turn the call starts' });
        assert.equal(received(w).length, before + 1, 'the message reached the session');
      }
      assert.equal('noCallback' in res, !inTree, JSON.stringify(res));
      if (!inTree) assert.match(res.noCallback, /adopt_session/);
      if (tool === 'renew_session') assert.equal(/you are woken/.test(res.note), inTree, res.note);
      if (tool === 'set_idle_timeout') await userTurn(r, w);
      else await r.finish(w);
      assert.equal(wakesAbout(r, w).length, inTree ? 1 : 0);
      assert.equal(r.instances.isIdleCaller(c.id), false, 'the caller waits on nothing more');
    });
  }
}

// ── adopt_session ────────────────────────────────────────────────────────────

const adopt = (r, caller, target) => result(r, caller, 'adopt_session', { sessionId: target.sessionId });
const recordOf = async (inst) => structuredClone((await loadSessions()).byPublic.get(inst.sessionId));

// The user's resume of a session that has no process.
async function resume(r, inst) {
  const res = await api(r.baseUrl, 'POST', '/api/instances', {
    project: inst.project, resume: inst.sessionId, playbookEnforcement: 'warn', mode: 'bypassPermissions',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const back = r.instances.get(res.body.id);
  await waitFor(() => back.proc && !back.replayPending && back.status === 'idle');
  return back;
}

// What `fn` changes about `inst`, on the instance, in the store and as events.
async function changesDuring(r, inst, fn) {
  const state = async () => ({ summary: structuredClone(inst.summary()), record: await recordOf(inst) });
  const events = [];
  const onStatus = (s) => events.push(['status', s.id]);
  const onList = () => events.push(['list_changed']);
  const before = await state();
  r.instances.on('status', onStatus);
  r.instances.on('list_changed', onList);
  try { await fn(); } finally {
    r.instances.off('status', onStatus);
    r.instances.off('list_changed', onList);
  }
  return { before, after: await state(), events };
}

// Invariant: after the adoption every turn of the session wakes the conductor,
// whoever started the turn.
test('an adopted session wakes its conductor on its next turns', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const h = await r.session();
  await userTurn(r, h);
  assert.equal(r.wakes().length, 0, 'premise: no conductor yet');
  assert.deepEqual(await adopt(r, c, h), { sessionId: h.sessionId, adopted: true });
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'a turn from before the adoption is not reported');
  await userTurn(r, h);
  await r.finish(c);
  await r.dispatch(c, h);
  await r.finish(h);
  assert.deepEqual(wakesAbout(r, h).map(({ child }) => child === c.proc), [true, true]);
});

// Invariant: an adopted session can reach its conductor like any worker.
test('notify_conductor from an adopted session reaches the conductor', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const h = await r.session();
  await adopt(r, c, h);
  await r.dispatch(c, h);
  assert.deepEqual(await result(r, h, 'notify_conductor', { message: 'found it' }), { delivered: 1, held: 0 });
  await waitFor(() => r.wakes().length >= 1);
  assert.equal(r.wakes()[0].child, c.proc);
  assert.match(r.wakes()[0].text, /found it/);
});

// Invariant: the store carries the adoption across a cc restart, so a resume of the
// session puts it below its conductor again.
test('after a cc restart an adopted session belongs to its conductor again', async (t) => {
  const first = await boot(t, { keepHome: true });
  const c = await first.conductor();
  const h = await first.session();
  await adopt(first, c, h);
  for (const child of first.launcher.children) if (!child._exited) child.crash('cc stops');
  await first.close();

  const r = await boot(t, { home: first.tmpHome });
  const cBack = await resume(r, c);
  const hBack = await resume(r, h);
  assert.equal(hBack.callerInstanceId, cBack.id);
  assert.deepEqual([hBack.parentSessionId, hBack.rootSessionId], [c.sessionId, c.sessionId]);
  await r.dispatch(cBack, hBack);
  await r.finish(hBack);
  assert.equal(wakesAbout(r, hBack).length, 1);
});

// Invariant: lists show the session, and what runs below it, under the conductor at
// once. Another conductor's worker stays where it is.
test('an adopted session reports its new parent and root, and so do its own workers', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const h = await r.conductor();
  const x = await worker(r, h, freeform);
  const other = await r.conductor();
  const y = await worker(r, other, freeform);
  assert.deepEqual([x, y].map((inst) => inst.summary().rootSessionId), [h.sessionId, other.sessionId], 'premise');
  const { events } = await changesDuring(r, h, () => adopt(r, c, h));
  const rows = (await api(r.baseUrl, 'GET', '/api/instances')).body;
  const view = (inst) => {
    const { conducted, callerInstanceId, parentSessionId, rootSessionId } = rows.find((row) => row.id === inst.id);
    return { conducted, callerInstanceId, parentSessionId, rootSessionId };
  };
  assert.deepEqual(view(h), { conducted: true, callerInstanceId: c.id, parentSessionId: c.sessionId, rootSessionId: c.sessionId });
  assert.deepEqual(view(x), { conducted: true, callerInstanceId: h.id, parentSessionId: h.sessionId, rootSessionId: c.sessionId });
  assert.deepEqual(view(y), { conducted: true, callerInstanceId: other.id, parentSessionId: other.sessionId, rootSessionId: other.sessionId });
  for (const inst of [h, x]) assert.ok(events.some(([kind, id]) => kind === 'status' && id === inst.id), 'the live row is announced');
  assert.ok(events.some(([kind]) => kind === 'list_changed'), 'the stored rows are announced');
});

// Invariant: a question of an adopted session is its conductor's to answer, so it
// leaves the user's list.
test('an adopted session no longer waits on the user', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const h = await r.session();
  await ask(h);
  assert.equal(h.summary().awaitingUser, 'question', 'premise');
  await adopt(r, c, h);
  assert.equal(h.summary().awaitingUser, null);
});

// Invariant: the turn under way at the adoption is reported like a later one.
test('a session adopted mid-turn wakes the conductor at the end of that turn', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const h = await r.session();
  await h.prompt('from the user', [], { author: 'human' });
  await waitFor(() => h.status === 'turn');
  await adopt(r, c, h);
  assert.equal(r.instances.isIdleCaller(c.id), true, 'the conductor waits on it at once');
  await r.finish(h);
  assert.deepEqual(wakesAbout(r, h).map(({ child }) => child === c.proc), [true]);
});

// Invariant: a refused adoption changes nothing about the session. `place` returns
// the caller and the target.
for (const [who, code, place] of [
  ['the caller itself', 'INVALID_ADOPT_TARGET', async (r) => { const c = await r.conductor(); return [c, c]; }],
  ['the caller\'s conductor', 'INVALID_ADOPT_TARGET', async (r) => { const c = await r.conductor(); return [await sectionLead(r, c), c]; }],
  ['a session two levels above the caller', 'INVALID_ADOPT_TARGET', async (r) => {
    const [top, lead, c] = [await r.conductor(), await r.conductor(), await r.conductor()];
    placeUnder(c, lead, top);
    return [c, top];
  }],
  ['a session with a running conductor', 'SESSION_HAS_CONDUCTOR', async (r) => {
    const other = await r.conductor();
    return [await r.conductor(), await worker(r, other)];
  }],
]) {
  test(`${who} cannot be adopted`, async (t) => {
    const r = await boot(t);
    const [caller, target] = await place(r);
    let res;
    const { before, after, events } = await changesDuring(r, target, async () => { res = await adopt(r, caller, target); });
    assert.deepEqual([res.ok, res.code, res.sessionId], [false, code, target.sessionId]);
    assert.ok(res.reason);
    assert.deepEqual(after, before);
    assert.deepEqual(events, []);
  });
}

// Invariant: two conductors never both hold a session.
test('of two conductors that adopt a session at once, one gets it', async (t) => {
  const r = await boot(t);
  const [a, b] = [await r.conductor(), await r.conductor()];
  const h = await r.session();
  const [forA, forB] = await Promise.all([adopt(r, a, h), adopt(r, b, h)]);
  const [won, lost, winner] = forA.adopted ? [forA, forB, a] : [forB, forA, b];
  assert.deepEqual([won.adopted, lost.code], [true, 'SESSION_HAS_CONDUCTOR']);
  assert.equal(h.callerInstanceId, winner.id);
  assert.equal((await recordOf(h)).parent, winner.sessionId);
});

// Invariant: adoption moves the session for good: the stored parent is replaced, and
// the old conductor does not take the session back when it is resumed.
test('a session whose conductor has stopped can be adopted', async (t) => {
  const r = await boot(t);
  const [old, c] = [await r.conductor(), await r.conductor()];
  const w = await worker(r, old);
  await stop(r, old);
  assert.equal((await recordOf(w)).parent, old.sessionId, 'premise');
  assert.equal((await adopt(r, c, w)).adopted, true);
  assert.equal((await recordOf(w)).parent, c.sessionId);
  const back = await resume(r, old);
  assert.equal(w.callerInstanceId, c.id, 'the old conductor does not take it back');
  await userTurn(r, w);
  assert.deepEqual(wakesAbout(r, w).map(({ child }) => child === c.proc), [true]);
  assert.equal(back.status, 'idle');
});

// Invariant: a prompt makes its sender an owner only for as long as the session is
// below it.
test('a conductor that prompted a session is no longer woken by it once a conductor outside its tree adopts it', async (t) => {
  const r = await boot(t);
  const [a, b] = [await r.conductor(), await r.conductor()];
  const lead = await sectionLead(r, a);
  const s = await worker(r, lead, freeform);
  const [procA, procB] = [a.proc, b.proc];
  const wakesFromS = () => {
    const to = wakesAbout(r, s).map(({ child }) => child);
    return { a: to.filter((p) => p === procA).length, b: to.filter((p) => p === procB).length };
  };
  await r.dispatch(a, s);
  await r.finish(s);
  assert.deepEqual(wakesFromS(), { a: 1, b: 0 }, 'premise: a was woken by the session it prompted');
  await playOut(r, [a, lead]);
  await stop(r, lead);
  assert.equal(r.instances.isBelow(b.sessionId, a.sessionId), false, 'premise: b is outside a\'s tree');

  assert.equal((await adopt(r, b, s)).adopted, true);
  assert.ok(r.hub._owners.get(s.id)?.has(a.id), 'premise: the edge of a\'s prompt is still recorded');
  assert.deepEqual(wakesFromS(), { a: 1, b: 0 }, 'premise: the adoption itself wakes neither');
  await userTurn(r, s);
  assert.deepEqual(wakesFromS(), { a: 1, b: 1 }, 'the next turn wakes b and not a');
});

// Invariant: a turn end the stopped conductor never heard of is reported to the one
// that takes the session over, once.
test('a turn that ended while its conductor was stopped is reported to the conductor that adopts the session', async (t) => {
  const r = await boot(t);
  const [old, c] = [await r.conductor(), await r.conductor()];
  const w = await worker(r, old);
  await stop(r, old);
  await userTurn(r, w);
  assert.equal(r.wakes().length, 0, 'premise: nobody was there to be told');
  await adopt(r, c, w);
  await waitFor(() => r.wakes().length >= 1, { label: 'the wake' });
  await quiesceHub(r.hub);
  assert.deepEqual(wakesAbout(r, w).map(({ child }) => child === c.proc), [true]);
});

// Invariant: a repeated adoption is a success that does nothing.
test('adopting your own worker succeeds and changes nothing', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  let res;
  const { before, after, events } = await changesDuring(r, w, async () => { res = await adopt(r, c, w); });
  assert.deepEqual(res, { sessionId: w.sessionId, adopted: false });
  assert.deepEqual(after, before);
  assert.deepEqual(events, []);
});

// Invariant: whether a session outlives its process is the user's choice, which an
// adoption does not touch.
for (const persistent of [true, false]) {
  test(`adoption leaves the persistent mark as it was: ${persistent ? 'persistent' : 'normal'}`, async (t) => {
    const r = await boot(t);
    const c = await r.conductor();
    const h = await r.session({ persistent });
    const marks = async () => [h.persistent, await isPersistent(h.backingSessionId)];
    const before = await marks();
    assert.equal(before[0], persistent, 'premise');
    await adopt(r, c, h);
    assert.deepEqual(await marks(), before);
  });
}
