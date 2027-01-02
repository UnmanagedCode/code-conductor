// The MCP tools that send to a worker — send_prompt, approve_plan, reject_plan,
// answer_question and the targeted renew_session — share one refusal and send
// contract: a worker that cannot take a send gets a coded refusal that changes
// nothing, ownership is recorded before the send, and an approval that is not
// sent leaves the worker in plan mode.
//
// One top-level test() per row: the root afterEach shuts instances down, and it
// runs around subtests too.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { hold } from './transitionHolds.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { placeUnder } from './placeUnder.mjs';
import { settleSessionWrites, getSessionMode } from '../src/sessionStore.ts';
import { sendPrompt, approvePlan, rejectPlan, answerQuestion, renewSession } from '../src/mcp/handlers.ts';
import { deliver } from '../src/mcp/workerSend.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let ctx, baseUrl, instances, home;
before(async () => { ctx = await bootServer({ scenarioPath: path.join(__dirname, 'fixtures', 'scenario-instance.json') }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); await api(baseUrl, 'POST', '/api/projects', { name: 'p' }); });
afterEach(async () => { await instances.shutdown(); await settleSessionWrites(); await rmrf(home); });

async function spawn(mode) {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode, persistent: true });
  const inst = instances.get(r.body.id); await waitFor(() => inst.status === 'idle'); return inst;
}

// A pending AskUserQuestion on a worker, so answer_question has something to answer.
async function ask(inst) {
  const inject = (obj) => inst._handleStdoutLine(JSON.stringify(obj));
  const questions = [{ question: 'Q1', options: [{ label: 'Yes' }] }];
  inject({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_q', role: 'assistant' } } });
  inject({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: {} } } });
  inject({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ questions }) } } });
  inject({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  inject({ type: 'stream_event', event: { type: 'message_stop' } });
  await waitFor(() => inst.ring.toArray().some(ev => ev.kind === 'user_question'));
}

const TOOLS = {
  send_prompt: (w, c) => sendPrompt({ sessionId: w.sessionId, text: 'hello' }, c),
  approve_plan: (w, c) => approvePlan({ sessionId: w.sessionId }, c),
  reject_plan: (w, c) => rejectPlan({ sessionId: w.sessionId }, c),
  answer_question: (w, c) => answerQuestion({ sessionId: w.sessionId, answers: [{ option: 'Yes' }] }, c),
  renew_session: (w, c) => renewSession({ sessionId: w.sessionId }, c),
};

const switching = (i) => { hold(i, 'switch'); };
const HOLD = {
  unarmed: ['OVERAGE_STOPPED_UNARMED', (i) => { i._overageStoppedUnarmed = true; i._overageGate = () => ({ active: true, resetsAt: 1 }); }],
  rewind: ['SESSION_ROTATING', (i) => { hold(i, 'rewind'); }],
  prune: ['SESSION_ROTATING', (i) => { hold(i, 'prune'); }],
  switch: ['SESSION_SWITCHING_MODEL', switching],
  'rewind, process gone': ['SESSION_ROTATING', async (i) => { hold(i, 'rewind-replacing'); await i.kill({ graceMs: 50 }); }],
  'prune, process gone': ['SESSION_ROTATING', async (i) => { hold(i, 'prune'); await i.kill({ graceMs: 50 }); }],
  'switch, process gone': ['SESSION_SWITCHING_MODEL', async (i) => { switching(i); await i.kill({ graceMs: 50 }); }],
};

const echoes = (w) => w.ringSnapshot().filter(e => e.kind === 'user_echo').length;
const owned = (cond) => instances.ownedWakeTargetsOf(cond.id);
const call = (run) => run().catch(e => ({ thrown: e.message }));

for (const [hold, [code, apply]] of Object.entries(HOLD)) {
  for (const [tool, run] of Object.entries(TOOLS)) {
    test(`${tool} refuses (${hold}) with ${code} and changes nothing`, async () => {
      const cond = await spawn('plan'); const w = await spawn('plan');
      placeUnder(w, cond);
      if (tool === 'answer_question') await ask(w);
      await apply(w);
      const echoesBefore = echoes(w);
      const res = await call(() => run(w, { instances, callerId: cond.sessionId }));
      const isSwitch = code === 'SESSION_SWITCHING_MODEL';
      assert.deepEqual({
        ok: res.ok, code: res.code,
        switch: isSwitch ? [res.from, res.to, res.fromBackend, res.toBackend] : null,
        thrown: res.thrown,
        mode: w.mode,
        owned: owned(cond),
        renewalRequested: instances._sessionRenew.pending.has(w.id),
        newEchoes: echoes(w) - echoesBefore,
        steerPending: w.steerPending,
      }, {
        ok: false, code,
        switch: isSwitch ? ['a', 'b', 'claude', 'ollama'] : null,
        thrown: undefined,
        mode: 'plan',
        owned: [],
        renewalRequested: false,
        newEchoes: 0,
        steerPending: false,
      });
    });
  }
}

const sendFails = (w) => { w.prompt = async () => { throw new Error('send blew up'); }; };
async function assertPlanMode(w) {
  assert.equal(w.mode, 'plan');
  await settleSessionWrites();
  assert.equal(await getSessionMode(w.sessionId), 'plan');
}

test('approve_plan puts plan mode back when the send throws', async () => {
  const w = await spawn('plan');
  sendFails(w);
  await assert.rejects(() => approvePlan({ sessionId: w.sessionId }, { instances }), /send blew up/);
  await assertPlanMode(w);
});

for (const [what, code, change] of [
  ['a rewind starts', 'SESSION_ROTATING', (w) => { hold(w, 'rewind'); }],
  ['the process dies', 'SESSION_NOT_LIVE', (w) => w.kill({ graceMs: 50 })],
]) {
  test(`approve_plan sends nothing and restores plan mode when ${what} while the mode is being set`, async () => {
    const cond = await spawn('plan'); const w = await spawn('plan');
    placeUnder(w, cond);
    const setMode = w.setMode.bind(w);
    w.setMode = async (mode) => {
      const out = await setMode(mode);
      if (mode === 'bypassPermissions') await change(w);
      return out;
    };
    const res = await call(() => approvePlan({ sessionId: w.sessionId }, { instances, callerId: cond.sessionId }));
    assert.equal(res.code, code, JSON.stringify(res));
    await assertPlanMode(w);
    assert.deepEqual(owned(cond), []);
    assert.equal(echoes(w), 0);
  });
}

test('approve_plan reports the exit cause when the worker crashes while the mode is being set', async () => {
  const cond = await spawn('plan'); const w = await spawn('plan');
  placeUnder(w, cond);
  const setMode = w.setMode.bind(w);
  w.setMode = async (mode) => {
    const out = await setMode(mode);
    if (mode === 'bypassPermissions') { w.proc.kill('SIGKILL'); await waitFor(() => !w.proc); }
    return out;
  };
  const res = await call(() => approvePlan({ sessionId: w.sessionId }, { instances, callerId: cond.sessionId }));
  assert.equal(res.code, 'SESSION_NOT_LIVE', JSON.stringify(res));
  assert.equal(res.exit?.signal, 'SIGKILL', JSON.stringify(res));
  await assertPlanMode(w);
  assert.deepEqual(owned(cond), []);
});

test('deliver sends nothing when the worker is running again by the time it answers', async () => {
  const w = await spawn('plan');
  await w.kill({ graceMs: 50 });
  let undone = false;
  const res = await deliver({ instances }, w, 'hello', {
    undo: async () => { undone = true; await instances.respawn(w.id); await waitFor(() => w.status === 'idle'); },
  });
  assert.equal(res.soft?.code, 'SESSION_NOT_LIVE', JSON.stringify(res));
  assert.equal(undone, true);
  assert.equal(echoes(w), 0);
});

test('approve_plan restores plan mode while the worker is being stopped but still attached', async () => {
  const w = await spawn('plan');
  sendFails(w);
  const setMode = w.setMode.bind(w);
  let stopped, attachedAtRestore;
  w.setMode = async (mode) => {
    if (mode === 'plan') attachedAtRestore = !!w.proc;
    const out = await setMode(mode);
    if (mode === 'bypassPermissions') stopped = w.kill({ graceMs: 50 });
    return out;
  };
  await assert.rejects(() => approvePlan({ sessionId: w.sessionId }, { instances }), /send blew up/);
  assert.equal(attachedAtRestore, true);
  await stopped;
  await assertPlanMode(w);
});

test('send_prompt with forward refuses when the target starts rewinding during the source read', async () => {
  const cond = await spawn('plan'); const src = await spawn('plan'); const w = await spawn('plan');
  placeUnder(w, cond);
  src._emitUi({ kind: 'text_delta', msgId: 'm-src', blockIdx: 0, text: 'findings' });
  src._emitUi({ kind: 'turn_end' });
  const snapshot = src.ringSnapshot.bind(src);
  src.ringSnapshot = (...a) => { hold(w, 'rewind'); return snapshot(...a); };
  const res = await call(() => sendPrompt(
    { sessionId: w.sessionId, text: 'go', forward: { sessionId: src.sessionId } },
    { instances, callerId: cond.sessionId },
  ));
  assert.equal(res.code, 'SESSION_ROTATING', JSON.stringify(res));
  assert.deepEqual(owned(cond), []);
  assert.equal(echoes(w), 0);
});

for (const [tool, run] of Object.entries(TOOLS)) {
  test(`${tool} records ownership before it sends`, async () => {
    const cond = await spawn('plan'); const w = await spawn('plan');
    placeUnder(w, cond);
    if (tool === 'answer_question') await ask(w);
    let atSend = null;
    w.prompt = async () => { atSend = { owned: owned(cond), renewalRequested: instances._sessionRenew.pending.has(w.id) }; };
    await run(w, { instances, callerId: cond.sessionId });
    assert.deepEqual(atSend, { owned: [w.sessionId], renewalRequested: tool === 'renew_session' });
  });
}

test('renew_session drops its request when the send throws', async () => {
  const cond = await spawn('plan'); const w = await spawn('plan');
  placeUnder(w, cond);
  sendFails(w);
  await assert.rejects(() => renewSession({ sessionId: w.sessionId }, { instances, callerId: cond.sessionId }), /send blew up/);
  assert.equal(instances._sessionRenew.pending.has(w.id), false);
});

test('approve_plan says the worker is still in bypassPermissions when the restore is refused', async () => {
  const w = await spawn('plan');
  sendFails(w);
  const setMode = w.setMode.bind(w);
  w.setMode = async (mode) => {
    if (mode === 'plan') throw new Error('restore refused');
    return setMode(mode);
  };
  await assert.rejects(() => approvePlan({ sessionId: w.sessionId }, { instances }), /still in bypassPermissions/);
});

test('approve_plan still approves a worker under a fork hold', async () => {
  const w = await spawn('plan'); hold(w, 'fork');
  const res = await approvePlan({ sessionId: w.sessionId }, { instances });
  assert.equal(res.mode, 'bypassPermissions');
});
