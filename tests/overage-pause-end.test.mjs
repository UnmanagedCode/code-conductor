import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { hold } from './transitionHolds.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { localPlace } from '../src/projects.ts';
import { setOnOverageAction, addCustomModel } from '../src/appSettings.ts';
import { installUsageSeamTripwire, assertUsageSeamsInstalled, assertUsageSeamInjected } from './overageUsageSeam.mjs';
import { noteOwner } from './placeUnder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-resume-strict.json');
const nowSec = () => Math.floor(Date.now() / 1000);
let ctx, baseUrl, instances, launcher, home, projectsRoot, seam;
before(async () => {
  launcher = new SwitchLauncher();
  ctx = await bootServer({ scenarioPath: SCENARIO, claudeLauncher: launcher });
  ({ baseUrl, instances } = ctx);
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home, projectsRoot } = await freshProjectsRoot());
  launcher.plan = [];
  instances._clearOverage(); instances._overageResume.clearAll();
  seam = installUsageSeamTripwire(instances);
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
  await setOnOverageAction('stop-resume');
  await addCustomModel({ label: 'Alpha', model: 'alpha:cloud', backend: 'ollama', contextWindow: 100_000 });
});
afterEach(async () => {
  await instances.shutdown(); await settleSessionWrites(); await rmrf(home);
  assertUsageSeamInjected(seam);
});

const prompt = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, t) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text: t }], stop_reason: 'end_turn' } });
const TWO = [prompt('u1', 'p1'), reply('a1', 'one'), prompt('u2', 'p2'), reply('a2', 'done')];
let n = 0;
async function session({ persistent = false } = {}) {
  const sid = `ee11ff33-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  await seedSessionJsonl(localPlace(path.join(projectsRoot, 'p')), sid, TWO);
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid, persistent });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.proc);
  inst._relaunchGraceMs = 30;
  return inst;
}
async function pause(inst, { late = false } = {}) {
  if (!instances._overageActive) instances._handleOverageTrip(null, { resetsAt: nowSec() + 3600 });
  await inst.prompt('typed while paused');
  assert.equal(inst._overageQueue.length, 1);
  assert.ok(instances._autoResumeTimers.has(inst.id));
  if (late) {
    instances._armOverageClear(nowSec() - 60);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(instances._overageActive, true, 'held by the pause past the reset');
  }
}
const lines = (inst) => inst.ringSnapshot().filter(e => e.kind === 'system' && e.subtype === 'auto_resume_skipped');
const post = (inst, what, body = {}) => api(baseUrl, 'POST', `/api/instances/${inst.id}/${what}`, body);
const ROUTES = {
  rewind: (i) => post(i, 'rewind', { userMessageIndex: 1, text: 'p2' }),
  prune: (i) => post(i, 'prune', { cutTurnIndex: 1 }),
  'failed prune': async (i) => { launcher.plan.push({ crash: 'boom' }); return post(i, 'prune', { cutTurnIndex: 1 }); },
  'model switch': async (i) => { await i.switchModel({ model: 'alpha:cloud', backend: 'ollama', effort: null }); await i._modelSwitchRun; },
  'failed model switch': async (i) => { launcher.plan.push({ crash: 'boom' }); await i.switchModel({ model: 'alpha:cloud', backend: 'ollama', effort: null }); await i._modelSwitchRun; },
  respawn: async (i) => { await i.kill({ graceMs: 100 }); const r = await post(i, 'respawn'); assert.equal(r.status, 200, JSON.stringify(r.body)); },
};
const ENDS = {
  'terminate (normal)': [false, (i) => i.kill({ graceMs: 100 })],
  'remove (normal)': [false, (i) => instances.remove(i.id)],
  'remove (persistent)': [true, (i) => instances.remove(i.id)],
  'remove (persistent, already dead)': [true, async (i) => { await i.kill({ graceMs: 100 }); await instances.remove(i.id); }],
  'project delete': [true, () => instances.removeAllForProject('p')],
  'crash (normal)': [false, async (i) => { i.proc.kill('SIGKILL'); await waitFor(() => !i.proc); }],
};
const when = (late) => `${late ? 'after' : 'before'} the window reset`;
for (const late of [false, true]) {
  for (const [name, run] of Object.entries(ROUTES)) {
    test(`${name} ${when(late)} ends the pause and lifts the lockout`, async () => {
      const a = await session({ persistent: true });
      await pause(a, { late });
      const before = seam.calls;
      await run(a);
      await waitFor(() => a.status === 'idle');
      assert.equal(instances._autoResumeTimers.size, 0, 'no deadline');
      assert.equal(instances._overageActive, false, 'lockout lifted');
      assert.equal(a.autoResumeAt, null); assert.equal(a._overageQueue.length, 0);
      assert.equal(seam.calls, before);
    });
  }
  for (const [name, [persistent, run]] of Object.entries(ENDS)) {
    test(`${name} ${when(late)} leaves no deadline and no lockout`, async () => {
      const a = await session({ persistent });
      await pause(a, { late });
      await run(a);
      await waitFor(() => !instances.get(a.id));
      assert.equal(instances._autoResumeTimers.size, 0, 'no deadline');
      assert.equal(instances._overageActive, false, 'lockout lifted');
    });
  }
}
for (const [name, run] of Object.entries(ROUTES)) {
  test(`${name} reports the dropped queued message once, after the last replay`, async () => {
    const a = await session({ persistent: true });
    await pause(a);
    await run(a);
    await waitFor(() => a.status === 'idle' && lines(a).length > 0, { timeout: 3000 });
    const ring = a.ringSnapshot();
    assert.equal(lines(a).length, 1);
    const at = ring.findIndex(e => e.subtype === 'auto_resume_skipped');
    const replayed = ring.findLastIndex(e => e.subtype === 'history_replayed');
    assert.ok(replayed >= 0 && at > replayed, `line at ${at}, replay end ${replayed}`);
    assert.match(lines(a)[0].data.reason, /1 queued message/);
  });
  test(`${name} keeps the lockout while another session is paused`, async () => {
    const a = await session({ persistent: true }); const b = await session();
    await pause(a); await pause(b);
    await run(a);
    assert.equal(instances._overageActive, true);
    assert.ok(instances._autoResumeTimers.has(b.id)); assert.equal(b._overageQueue.length, 1);
  });
}
// Holds `inst`'s next launch short of spawn(): the process-less gap of a rewrite
// or relaunch. `fail` abandons the launch before spawn().
function holdLaunch(inst) {
  const launch = inst.launch.bind(inst);
  const gate = Promise.withResolvers();
  let reached = false;
  inst.launch = async (opts) => { reached = true; await gate.promise; return launch(opts); };
  return { reached: () => reached, release: gate.resolve, fail: gate.reject };
}
// Holds the next usage verify in flight; `release` answers it under the bar.
function holdUsage() {
  const gate = Promise.withResolvers();
  instances._overageResume.fetchUsage = () => gate.promise;
  return { release: () => gate.resolve({ five_hour: { utilization: 10 } }) };
}
// Backdates `inst`'s deadline, so only a reschedule can leave one ahead of now.
function makeDue(inst) {
  const at = Date.now() - 1000;
  instances._autoResumeTimers.set(inst.id, at);
  inst.autoResumeAt = Math.round(at / 1000);
}
function assertRescheduled(inst) {
  const at = instances._autoResumeTimers.get(inst.id);
  assert.ok(at > Date.now(), `rescheduled: deadline ${at} is ahead of now`);
  assert.equal(inst.autoResumeAt, Math.round(at / 1000));
}
// Two paused sessions; `a` in a rewind's gap with its verify in flight, and `b`
// then removed.
async function endOtherPauseDuringGap() {
  const a = await session({ persistent: true }); const b = await session();
  await pause(a); await pause(b);
  const gap = holdLaunch(a);
  const rewind = ROUTES.rewind(a);
  await waitFor(gap.reached);
  const usage = holdUsage();
  assert.equal(instances._fireAutoResumeNow(a.id), true);
  assert.equal(instances._overageResume._checking.has(a.id), true, 'precondition: verify in flight');
  assert.equal(a.proc, null, 'precondition: no process in the gap');
  await instances.remove(b.id);
  assert.equal(instances._overageActive, true, 'the session in its gap still holds the lockout');
  return { a, gap, rewind, usage };
}
test('a paused session in its rewrite gap holds the lockout until its pause ends', async () => {
  const { a, gap, rewind, usage } = await endOtherPauseDuringGap();
  gap.release();
  assert.equal((await rewind).status, 200);
  assert.equal(instances._overageActive, false);
  usage.release();
  await waitFor(() => instances._overageResume._checking.size === 0);
  assert.equal(instances._autoResumeTimers.size, 0);
  assert.equal(a.autoResumeAt, null);
});
test('a rewrite that fails before spawn() does not leave the lockout on', async () => {
  const { a, gap, rewind, usage } = await endOtherPauseDuringGap();
  gap.fail(new Error('launch failed'));
  assert.equal((await rewind).status, 500);
  const c = await session(); await pause(c);
  await instances.remove(c.id);
  assert.equal(instances._overageActive, true, 'the dead session still being verified holds the lockout');
  usage.release();
  await waitFor(() => !instances._overageActive);
  assert.equal(instances._autoResumeTimers.size, 0);
  assert.equal(lines(a).at(-1).data.reason, 'session no longer running');
});
test('a dead persistent session with its verify in flight holds the lockout until the verify resolves', async () => {
  const a = await session({ persistent: true }); const b = await session();
  await pause(a); await pause(b);
  await a.kill({ graceMs: 100 });
  const usage = holdUsage();
  assert.equal(instances._fireAutoResumeNow(a.id), true);
  await instances.remove(b.id);
  assert.equal(instances._overageActive, true);
  usage.release();
  await waitFor(() => !instances._overageActive);
  assert.equal(instances._autoResumeTimers.size, 0);
  assert.equal(lines(a).at(-1).data.reason, 'session no longer running');
});
test('a deadline due during a respawn gap is rescheduled, and the respawn still reports the dropped message', async () => {
  const a = await session({ persistent: true }); await pause(a);
  await a.kill({ graceMs: 100 });
  const events = []; a.on('event', (ev) => { if (ev.subtype === 'auto_resume_skipped') events.push(ev.data.reason); });
  const gap = holdLaunch(a);
  const respawn = ROUTES.respawn(a);
  await waitFor(gap.reached);
  assert.equal(a.transition.blockedBy('prompt') !== null, false, 'precondition: no rewrite is holding');
  const usage = holdUsage();
  makeDue(a);
  instances._fireAutoResumeNow(a.id);
  usage.release();
  await waitFor(() => instances._overageResume._checking.size === 0);
  assertRescheduled(a);
  assert.equal(a._overageQueue.length, 1, 'queue kept');
  assert.deepEqual(events, []);
  gap.release();
  await respawn;
  assert.equal(events.length, 1);
  assert.match(events[0], /1 queued message/);
});
test('the dropped-message line counts every queued message', async () => {
  const a = await session({ persistent: true }); await pause(a);
  await a.prompt('typed again');
  assert.equal((await ROUTES.rewind(a)).status, 200);
  assert.equal(lines(a).length, 1);
  assert.match(lines(a)[0].data.reason, /2 queued message/);
});
test('announcements that overlap during a slow replay report the dropped messages once', async () => {
  const a = await session();
  const replay = Promise.withResolvers();
  a._replayDone = replay.promise;
  a._overageDropped = 2;
  const both = Promise.all([a._announceOverageDrop(), a._announceOverageDrop()]);
  replay.resolve();
  await both;
  assert.deepEqual(lines(a).map(e => e.data.reason), ['the session was restarted — 2 queued message(s) dropped']);
});
test('changing the overage action after the reset releases the lockout', async () => {
  const a = await session(); await pause(a, { late: true });
  await setOnOverageAction('stop'); instances.syncOveragePolicy();
  assert.equal(instances._overageActive, false);
});
test('changing the overage action before the reset keeps the lockout', async () => {
  const a = await session(); await pause(a);
  await setOnOverageAction('stop'); instances.syncOveragePolicy();
  assert.equal(instances._overageActive, true);
});
test('under plain Stop, terminating a session keeps the one-shot flag', async () => {
  await setOnOverageAction('stop');
  const a = await session();
  instances._handleOverageTrip(null, { resetsAt: nowSec() + 3600 });
  await a.kill({ graceMs: 100 });
  assert.equal(instances._overageActive, true);
});
test('a deadline due during a rewrite is rescheduled and keeps the queue', async () => {
  const a = await session({ persistent: true }); await pause(a);
  instances._overageResume.fetchUsage = async () => ({ five_hour: { utilization: 10 } });
  const release = hold(a, 'rewind');
  makeDue(a);
  instances._fireAutoResumeNow(a.id);
  await waitFor(() => instances._overageResume._checking.size === 0);
  assert.equal(a._overageQueue.length, 1, 'queue kept');
  assertRescheduled(a);
  release();
});
test('a persistent session stopped mid-turn that exits before idle releases the lockout', async () => {
  const a = await session({ persistent: true });
  instances._handleOverageTrip(null, { resetsAt: nowSec() + 3600 });
  a.autoStoppedForOverage = true;
  instances._armOverageClear(nowSec() - 60);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(instances._overageActive, true);
  await a.kill({ graceMs: 100 });
  assert.equal(instances._overageActive, false);
});
// Invariant: a persistent session's overage pause is not cancelled while a
// replacement still holds the session, even by a death that leaves no process.
test('a pause stopped mid-turn during a rewrite is kept until the rewrite ends', async () => {
  const other = await session();
  await pause(other);
  const a = await session({ persistent: true });
  const worker = await session();
  // `a` waits on a worker: a stop that cuts that wait off marks `a` as paused.
  noteOwner(instances, a.sessionId, worker.sessionId);
  instances._idleHub.onTurnStart(worker.id);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const confirm = a._awaitRelaunchConfirmed.bind(a);
  a._awaitRelaunchConfirmed = async (...args) => { entered.resolve(); await gate.promise; return confirm(...args); };
  launcher.plan.push({ hold: true });
  const rewind = ROUTES.rewind(a);
  await entered.promise;
  await waitFor(() => a.status === 'idle' && a.proc);
  // The relaunched CLI opens a turn of its own under the lockout, which is
  // stopped mid-turn, then dies before it is idle.
  launcher.ctl.last.stdout.write(`${JSON.stringify({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_cli', role: 'assistant', content: [], usage: { input_tokens: 10 } } } })}\n`);
  await waitFor(() => a.autoStoppedForOverage);
  assert.equal(a.autoResumeAt, null, 'premise: no deadline was armed');
  launcher.ctl.last.crash('boom');
  await waitFor(() => !a.proc && a.status === 'crashed');
  assert.equal(a.autoStoppedForOverage, true, 'the pause is kept');
  gate.resolve();
  assert.equal((await rewind).status, 500);
  assert.equal(a.autoStoppedForOverage, false, 'and ends with the rewrite');
});
// Stopped mid-turn and gone before idle: no deadline was armed, so only the
// session's own flags say a pause is ending, and they are read through its
// registry entry.
const UNARMED_ENDS = {
  'exit': (i) => i.kill({ graceMs: 100 }),
  'remove': (i) => instances.remove(i.id),
  'project delete': () => instances.removeAllForProject('p'),
};
for (const [name, run] of Object.entries(UNARMED_ENDS)) {
  test(`a normal session stopped mid-turn that leaves before idle (${name}) releases the lockout`, async () => {
    const a = await session();
    instances._handleOverageTrip(null, { resetsAt: nowSec() + 3600 });
    a.autoStoppedForOverage = true;
    instances._armOverageClear(nowSec() - 60);
    await waitFor(() => instances._overageClearTimer === null);
    assert.equal(instances._autoResumeTimers.size, 0, 'precondition: no deadline armed');
    assert.equal(instances._overageActive, true, 'precondition: the unarmed pause holds the lockout');
    await run(a);
    assert.equal(instances.get(a.id), undefined, 'left the registry');
    assert.equal(instances._overageActive, false, 'lockout lifted');
  });
}

test('both usage seams are this file\'s tripwire', async () => {
  await assertUsageSeamsInstalled(instances, seam);
});
