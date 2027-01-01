// A conductor is woken by the sessions below it in the spawn tree, and by no
// other. Sessions that are not below each other can prompt each other without
// either being woken.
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
import { loadSessions, sessionsFile } from '../src/sessionStore.ts';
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
    const doc = await fs.readFile(sessionsFile());
    await fs.writeFile(sessionsFile(), doc);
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
