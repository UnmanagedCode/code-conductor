import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { quiesceHub } from './hubQuiesce.mjs';
import { noteOwner } from './placeUnder.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let ctx, baseUrl, instances, launcher, home;
before(async () => { launcher = new SwitchLauncher(); ctx = await bootServer({ scenarioPath: path.join(__dirname, 'fixtures', 'scenario-instance.json'), claudeLauncher: launcher }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); launcher.plan = []; await api(baseUrl, 'POST', '/api/projects', { name: 'p' }); });
afterEach(async () => { await instances.shutdown(); await settleSessionWrites(); await rmrf(home); });
async function spawn(extra = {}, plan) {
  if (plan) launcher.plan.push(plan);
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id); await waitFor(() => inst.status === 'idle'); return inst;
}
// `w` is mid-turn on a held child, owned (armed) by `o`.
async function pair({ persistent = true } = {}) {
  const o = await spawn();
  const sent = [];
  o.prompt = async (t) => { sent.push(t); };   // records the wake, opens no turn
  const w = await spawn({ persistent }, { hold: true });
  noteOwner(instances, o.sessionId, w.sessionId, 600_000);
  w._setStatus('turn');
  assert.ok(instances._idleHub.hasArmedWake(w.id));
  return { o, w, child: launcher.ctl.last, sent };
}
const PHASE = {
  requested: (w, o) => instances.requestSessionRenew(w.id, { followUp: 'next', requestedBy: o.sessionId }),
  armed: (w) => instances.armSessionRenew(w.id, { summary: 's' }),
  clearing: async (w) => {
    instances.armSessionRenew(w.id, { summary: 's' });
    w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
    assert.equal(instances._sessionRenew.pending.get(w.id).state, 'clearing');
  },
};
for (const persistent of [true, false]) for (const [phase, enter] of Object.entries(PHASE)) {
  const k = persistent ? 'persistent' : 'normal';
  test(`a ${k} worker crashing with a renewal ${phase} wakes its owner once as EXITED and drops the renewal`, async () => {
    const { o, w, child, sent } = await pair({ persistent });
    await enter(w, o);
    child.crash('boom'); await waitFor(() => !w.proc);
    await quiesceHub(instances._idleHub);
    assert.equal(sent.length, 1, sent.join('\n---\n')); assert.match(sent[0], /EXITED/);
    assert.equal(instances._sessionRenew.pending.has(w.id), false, 'pending dropped');
    assert.equal(w.transition.wakeWaits, false); assert.equal(w.transition.renewing, false);
  });
  test(`stopping a ${k} worker with a renewal ${phase} drops the renewal without waking its owner`, async () => {
    const { o, w, sent } = await pair({ persistent });
    await enter(w, o);
    await w.kill({ graceMs: 50 });
    await quiesceHub(instances._idleHub);
    assert.deepEqual(sent, []);
    assert.equal(instances._sessionRenew.pending.has(w.id), false, 'pending dropped');
    assert.equal(w.transition.wakeWaits, false); assert.equal(w.transition.renewing, false);
  });
}
for (const how of ['respawn', 'resume']) for (const end of ['crash', 'stop']) {
  test(`${how} is admitted after a ${end} mid-renewal`, async () => {
    const { w, child } = await pair();
    await seedSessionJsonl(w.transcriptPlace, w.backingSessionId, [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }, { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }]);
    PHASE.armed(w);
    if (end === 'crash') child.crash('boom'); else await w.kill({ graceMs: 50 });
    await waitFor(() => !w.proc);
    const r = how === 'respawn' ? await api(baseUrl, 'POST', `/api/instances/${w.id}/respawn`, {})
      : await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: w.sessionId });
    assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
  });
}
test('a turn_end of an armed turn that lands during a stop wakes nobody', async () => {
  const { w, sent } = await pair();
  PHASE.armed(w);
  w._killing = true; w.proc.stdin.end();
  w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await quiesceHub(instances._idleHub);
  assert.deepEqual(sent, []);
});
test('a stop during the reseed wakes nobody', async () => {
  const { w, sent } = await pair();
  await PHASE.clearing(w);
  let release; w.flushLineage = () => new Promise(r => { release = r; });
  w.backingSessionId = 'rotated'; w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await waitFor(() => release);
  assert.equal(w.transition.wakeWaits, false); assert.equal(w.transition.renewing, true);
  await w.kill({ graceMs: 50 });
  release(); await waitFor(() => !w.transition.renewing);
  await quiesceHub(instances._idleHub);
  assert.deepEqual(sent, []);
});

test('a crash during the reseed wakes the owner once, as EXITED, and announces no lost turn', async () => {
  const { w, child, sent } = await pair();
  await PHASE.clearing(w);
  let release; w.flushLineage = () => new Promise(r => { release = r; });
  w.backingSessionId = 'rotated'; w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await waitFor(() => release);
  assert.equal(instances._sessionRenew.pending.has(w.id), false, 'precondition: the renewal has left pending');
  const events = []; w.on('event', (ev) => events.push(ev));
  child.crash('boom'); await waitFor(() => !w.proc);
  release(); await waitFor(() => !w.transition.renewing);
  await quiesceHub(instances._idleHub);
  assert.ok(events.some(e => e.subtype === 'renew_error' && e.data.stage === 'reseed'), 'precondition: the reseed failed');
  assert.deepEqual(events.filter(e => e.subtype === 'rotation_complete' && e.data.comesUpIdle), []);
  assert.equal(sent.length, 1, sent.join('\n---\n')); assert.match(sent[0], /EXITED/);
});

test('a handoff waiting for the lineage write is not sent to a replacement process', async () => {
  const { w, sent } = await pair();
  await PHASE.clearing(w);
  let release; w.flushLineage = () => new Promise(r => { release = r; });
  const rotated = '00000000-0000-4000-8000-0000000000aa';
  await seedSessionJsonl(w.transcriptPlace, rotated, [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }, { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }]);
  w.backingSessionId = rotated; w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await waitFor(() => release);
  await w.kill({ graceMs: 50 });
  await instances.respawn(w.id);
  await waitFor(() => w.proc && w.status === 'idle');
  let turns = 0; w.on('turn_start', () => { turns += 1; });
  const events = []; w.on('event', (ev) => events.push(ev));
  release(); await waitFor(() => !w.transition.renewing);
  await quiesceHub(instances._idleHub);
  assert.equal(turns, 0, 'the replacement process starts no turn');
  assert.equal(events.filter(e => e.subtype === 'renew_error' && e.data.stage === 'reseed').length, 1);
  assert.equal(sent.length, 1, sent.join('\n---\n'));
});

// The replacement's turn is under way when the handoff is refused, so that
// turn's end is the wake. `turn` is how the replacement comes to be in it.
const REPLACEMENT_TURN = {
  'in a turn': { turn: (w) => w.prompt('go') },
  'prompted while still starting': {
    starting: true,
    turn: (w) => { assert.equal(w.status, 'spawning'); return w.prompt('go'); },
  },
  // Its status is still idle: the attachment is being saved.
  'just prompted with an attachment': {
    turn: (w) => w.prompt('go', [{ name: 'a.txt', mediaType: 'text/plain', dataBase64: 'aGk=' }]),
  },
};
for (const [state, { starting, turn }] of Object.entries(REPLACEMENT_TURN)) {
  test(`a handoff refused while the replacement is ${state} leaves the wake for that turn's end`, async () => {
    const { w, sent } = await pair();
    await PHASE.clearing(w);
    let release; w.flushLineage = () => new Promise(r => { release = r; });
    const rotated = '00000000-0000-4000-8000-0000000000bb';
    await seedSessionJsonl(w.transcriptPlace, rotated, [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }, { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }]);
    w.backingSessionId = rotated; w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
    await waitFor(() => release);
    await w.kill({ graceMs: 50 });
    let loaded;
    if (starting) w.loadHistory = () => new Promise(r => { loaded = r; });
    launcher.plan.push({ hold: true });   // the replacement's turn ends only when the test says
    await instances.respawn(w.id);
    if (!starting) await waitFor(() => w.status === 'idle');
    const events = []; w.on('event', (ev) => events.push(ev));
    const prompted = turn(w);
    release(); await waitFor(() => !w.transition.renewing);
    await prompted;
    await quiesceHub(instances._idleHub);
    assert.ok(events.some(e => e.subtype === 'renew_error' && e.data.stage === 'reseed'), 'precondition: the handoff was refused');
    assert.equal(w.status, 'turn', 'precondition: the replacement is still running');
    assert.deepEqual(sent, [], 'no wake while the replacement runs');
    w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
    await quiesceHub(instances._idleHub);
    assert.equal(sent.length, 1, sent.join('\n---\n'));
    loaded?.();
  });
}

// Work the replacement still owes a turn for defers the wake like a turn does:
// the refused handoff must leave it for that work's turn.
test('a handoff refused while the replacement has a background agent running leaves the wake for its turn', async () => {
  const { w, sent } = await pair();
  await PHASE.clearing(w);
  let release; w.flushLineage = () => new Promise(r => { release = r; });
  const rotated = '00000000-0000-4000-8000-0000000000cc';
  await seedSessionJsonl(w.transcriptPlace, rotated, [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }, { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }]);
  w.backingSessionId = rotated; w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await waitFor(() => release);
  await w.kill({ graceMs: 50 });
  launcher.plan.push({ hold: true });
  await instances.respawn(w.id);
  await waitFor(() => w.status === 'idle');
  const frame = (subtype, extra) => launcher.ctl.last.stdout.write(JSON.stringify({
    type: 'system', subtype, task_id: 't1', tool_use_id: 'tu1', session_id: w.backingSessionId, ...extra,
  }) + '\n');
  frame('task_started', { task_type: 'mcp_task', description: 'still running' });
  await waitFor(() => w.activeAgentTaskCount === 1);
  const events = []; w.on('event', (ev) => events.push(ev));
  release(); await waitFor(() => !w.transition.renewing);
  await quiesceHub(instances._idleHub);
  assert.ok(events.some(e => e.subtype === 'renew_error' && e.data.stage === 'reseed'), 'precondition: the handoff was refused');
  assert.equal(w.status, 'idle', 'precondition: no turn is running, only the agent');
  assert.deepEqual(sent, [], 'no wake while the replacement still has work owed');
  frame('task_updated', { patch: { status: 'completed' } });
  await waitFor(() => w.activeAgentTaskCount === 0);
  w._setStatus('turn'); w._setStatus('idle'); w._emitUi({ kind: 'turn_end' });
  await quiesceHub(instances._idleHub);
  assert.equal(sent.length, 1, sent.join('\n---\n'));
});

test('a prune of a worker with a requested renewal keeps its own rotation window and drops the request', async () => {
  const w = await spawn({ persistent: true });
  const turn = (i) => [
    { type: 'user', uuid: `u${i}`, message: { role: 'user', content: `p${i}` } },
    { type: 'assistant', uuid: `a${i}`, message: { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ];
  await seedSessionJsonl(w.transcriptPlace, w.backingSessionId, [...turn(1), ...turn(2)]);
  PHASE.requested(w, { sessionId: 'conductor' });
  const done = []; w.on('event', (ev) => { if (ev.subtype === 'rotation_complete') done.push(ev.data); });
  const r = await api(baseUrl, 'POST', `/api/instances/${w.id}/prune`, { cutTurnIndex: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(done, [{ reason: 'prune', ok: true, comesUpIdle: true }]);
  assert.equal(w.rotationReason, 'prune');
  assert.ok(w.lastRotatedAt);
  assert.equal(instances._sessionRenew.pending.has(w.id), false, 'request dropped');
});
