// A conductor is woken by the sessions below it in the spawn tree, and by no
// other. Sessions that are not below each other can prompt each other without
// either being woken.
//
// The rig: tests/relaunchCase.mjs — a real server, the test playing every CLI, so
// a turn ends when the test says so and a callback loop cannot run away.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, sectionLead } from './relaunchCase.mjs';
import { textOf } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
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
