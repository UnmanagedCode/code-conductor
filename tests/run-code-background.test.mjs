// Background run_code, end to end on the fake CLI: the call answers at once, the
// caller reads as waiting, and exactly one wake brings the report. The caller is
// an ordinary worker session throughout. What a relaunch or an end of the caller
// does to a run: tests/run-code-background-lifecycle.test.mjs. The holds:
// tests/deferred-wake.test.mjs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtemp } from './tmpRegistry.mjs';
import { waitFor, api } from './helpers.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { bootWithSession, spawnIdle, runCodeRest, runCodeText, pidAlive } from './codeModeClient.mjs';
import { gate, pidProgram, startRun, callTool, parseRunWake, wakesOf } from './backgroundRunCase.mjs';
import { runCode } from '../src/codeMode/runCode.ts';
import { createRunRegistry } from '../src/codeMode/runs.ts';
import { RUN_RESULT_CAP, RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS } from '../src/codeMode/limits.ts';

let srv;
before(async () => { ({ srv } = await bootWithSession()); });
after(async () => { await srv.close(); });

const caller = (mode) => spawnIdle(srv, 'rc-proj', mode);
const rowOf = (inst) => srv.instances.list().find(r => r.id === inst.id);

// The one report of a run: waits for it, then for the hub to have nothing left
// to send, so a second one would be seen.
async function report(inst, runId) {
  await waitFor(() => wakesOf(inst, runId).length >= 1, { label: 'the wake' });
  await quiesceHub(srv.instances._idleHub);
  assert.equal(wakesOf(inst, runId).length, 1, 'exactly one wake');
  return parseRunWake(wakesOf(inst, runId)[0]);
}

test('the call answers while the program runs, and the caller ends its turn waiting on it', async () => {
  const inst = await caller();
  const g = await gate();
  const run = await startRun(srv, inst.sessionId, `${g.block} return 'done';`, { description: 'Wait for the gate' });
  assert.equal(run.background, true);
  assert.equal(run.timeoutMs, RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS);

  await inst.prompt('something else');
  await waitFor(() => inst.status === 'idle');
  const row = rowOf(inst);
  assert.equal(row.awaitingWake, true);
  assert.deepEqual(row.backgroundRuns.map(r => [r.runId, r.title, r.state]), [[run.runId, 'Wait for the gate', 'running']]);
  assert.equal(wakesOf(inst, run.runId).length, 0);

  await g.open();
  const { summary, meta, result } = await report(inst, run.runId);
  assert.ok(summary.includes(run.runId) && summary.includes('Wait for the gate'));
  assert.equal(meta.runId, run.runId);
  assert.equal(result, 'done');
  assert.equal(rowOf(inst).awaitingWake, false);
  assert.deepEqual(rowOf(inst).backgroundRuns, []);
});

test('the request ending does not stop the program', async (t) => {
  const inst = await caller();
  const ac = new AbortController();
  const p = await pidProgram();
  const { runId } = await runCode({ code: p.code, background: true }, {
    instances: srv.instances, callerId: inst.sessionId, tools: [], runs: createRunRegistry(),
    selfUrl: `${srv.baseUrl}/mcp`, signal: ac.signal,
  });
  t.after(() => srv.instances.backgroundRuns.cancel(runId, inst.id, 'cancelled'));
  const [pid] = await p.pids();
  ac.abort();
  // The abort path signals synchronously, so a kill would already be under way.
  await new Promise(r => setTimeout(r, 50));
  assert.equal(srv.instances.backgroundRuns.listFor(inst.id)[0]?.state, 'running');
  assert.ok(pidAlive(pid));
});

const SAME = [
  ['a result', "console.log('a log'); return { a: 1 };", {}, /finished/],
  ['a throw', "console.log('before'); throw new TypeError('broke');", {}, /failed/],
  ['an oversize result', `return 'x'.repeat(${RUN_RESULT_CAP} * 2);`, {}, /finished/],
  ['a timeout', "console.log('before'); setInterval(() => {}, 1e6); await new Promise(() => {});", { timeoutMs: 1500 }, /time limit/],
];
for (const [name, code, extra, how] of SAME) {
  test(`${name} is reported once, with the fields of a foreground run`, async () => {
    const inst = await caller();
    const [run, { body: fg }] = await Promise.all([
      startRun(srv, inst.sessionId, code, extra),
      runCodeRest(srv, inst.sessionId, code, extra),
    ]);
    const bg = await report(inst, run.runId);
    assert.match(bg.summary, how);
    assert.doesNotMatch(bg.summary, /did NOT finish/, 'the heartbeat\'s phrase');
    const { result, logs, durationMs: _f, ...fgMeta } = fg;
    const { runId, durationMs, ...bgMeta } = bg.meta;
    assert.equal(runId, run.runId);
    assert.equal(typeof durationMs, 'number');
    assert.deepEqual(bgMeta, fgMeta);
    assert.equal(bg.result, result ?? '');
    assert.equal(bg.logs, logs);
  });
}

test('the caller never reads as finished between a program\'s end and its wake', async (t) => {
  const inst = await caller();
  const g = await gate();
  const { runId } = await startRun(srv, inst.sessionId, `${g.block} return 1;`);
  const seen = [];
  // Every change that makes a client re-read the list, until the wake opened a turn.
  const look = () => { if (wakesOf(inst, runId).length === 0) seen.push([inst.status, rowOf(inst).awaitingWake]); };
  for (const ev of ['subscription_changed', 'status', 'event']) srv.instances.on(ev, look);
  t.after(() => { for (const ev of ['subscription_changed', 'status', 'event']) srv.instances.removeListener(ev, look); });
  await g.open();
  await report(inst, runId);
  assert.ok(seen.length > 0, 'premise: the end was announced');
  assert.deepEqual(seen.filter(([status, awaiting]) => status === 'idle' && !awaiting), []);
});

test('cancel_run stops the whole process group and still brings one report', async () => {
  const inst = await caller();
  const p = await pidProgram();
  const { runId } = await startRun(srv, inst.sessionId, p.code);
  const pids = await p.pids();
  const { status, body } = await callTool(srv, inst.sessionId, 'cancel_run', { runId });
  assert.equal(status, 200);
  assert.deepEqual(body, { runId, cancelling: true });
  const { summary, meta, logs } = await report(inst, runId);
  assert.match(summary, /was cancelled/);
  assert.equal(meta.error.code, 'RUN_CANCELLED');
  assert.match(logs, /started/);
  for (const pid of pids) await waitFor(() => !pidAlive(pid));
});

test("the user's Stop ends the program, and the report says who stopped it", async () => {
  const inst = await caller();
  const other = await caller();
  const p = await pidProgram();
  const { runId } = await startRun(srv, inst.sessionId, p.code);
  const pids = await p.pids();
  const stop = (id, run) => api(srv.baseUrl, 'POST', `/api/instances/${id}/runs/${run}/cancel`);
  for (const [id, run] of [[other.id, runId], [inst.id, 'run-00000000']]) {
    const refused = await stop(id, run);
    assert.deepEqual([refused.status, refused.body.code], [404, 'RUN_UNKNOWN']);
  }
  const { status, body } = await stop(inst.id, runId);
  assert.deepEqual([status, body], [200, { runId, cancelling: true }]);
  const { summary, meta } = await report(inst, runId);
  assert.match(summary, /stopped by the user/);
  assert.equal(meta.error.code, 'RUN_CANCELLED');
  for (const pid of pids) await waitFor(() => !pidAlive(pid));
});

test('cancel_run refuses a run that is not the caller\'s or has ended, naming what is running', async (t) => {
  const [inst, other] = [await caller(), await caller()];
  const g = await gate();
  t.after(() => g.open());
  const mine = await startRun(srv, inst.sessionId, `${g.block} return 1;`);

  const foreign = await callTool(srv, other.sessionId, 'cancel_run', { runId: mine.runId });
  assert.equal(foreign.body.code, 'RUN_UNKNOWN');
  assert.deepEqual(foreign.body.active, [], 'another session\'s runs are not listed');
  assert.equal(rowOf(inst).backgroundRuns[0].state, 'running');

  const ended = await startRun(srv, inst.sessionId, 'return 1;');
  await report(inst, ended.runId);
  const late = await callTool(srv, inst.sessionId, 'cancel_run', { runId: ended.runId });
  assert.equal(late.body.code, 'RUN_UNKNOWN');
  assert.deepEqual(late.body.active.map(r => r.runId), [mine.runId]);
});

// Invariant: a program that has ended can no longer be cancelled, so a report
// still held says how the program ended.
test('cancel_run refuses an ended run whose report is still held, and the report still says it finished', async (t) => {
  const inst = await caller();
  srv.instances.suspendWakes();
  t.after(() => srv.instances.resumeWakes());
  const { runId } = await startRun(srv, inst.sessionId, "return 'done';");
  await waitFor(() => srv.instances._idleHub._deferredWakes.get(inst.id)?.length === 1, { label: 'the held report' });
  assert.deepEqual(rowOf(inst).backgroundRuns.map(r => [r.runId, r.state]), [[runId, 'ended']], 'premise: the record is still there');

  const { body } = await callTool(srv, inst.sessionId, 'cancel_run', { runId });
  assert.equal(body.code, 'RUN_UNKNOWN');
  assert.deepEqual(body.active, []);
  assert.equal(wakesOf(inst, runId).length, 0);

  srv.instances.resumeWakes();
  const { summary, meta, result } = await report(inst, runId);
  assert.match(summary, /finished/);
  assert.equal(meta.error, undefined);
  assert.equal(result, 'done');
});

test('a program cannot start a background program', async () => {
  const inst = await caller();
  const { body } = await runCodeRest(srv, inst.sessionId,
    "try { await cc.call('run_code', { code: 'return 1', background: true }); return 'ran'; } catch (e) { return e.code; }");
  assert.equal(body.result, 'SCRIPT_NESTED');
});

test('a background program of a plan-mode session cannot write files', async () => {
  const inst = await caller('plan');
  const target = path.join(await mkdtemp('cc-bgrun-plan-'), 'f');
  const { runId } = await startRun(srv, inst.sessionId, `(await import('node:fs')).writeFileSync(${JSON.stringify(target)}, 'x');`);
  const { meta } = await report(inst, runId);
  assert.equal(meta.error.code, 'ERR_ACCESS_DENIED');
  await assert.rejects(fs.access(target));
});

test('the text view of a background start is one metadata block', async () => {
  const inst = await caller();
  const { content } = await runCodeText(srv, inst.sessionId, 'return 1;', { background: true });
  assert.equal(content.length, 1);
  assert.equal(JSON.parse(content[0].text).background, true);
});
