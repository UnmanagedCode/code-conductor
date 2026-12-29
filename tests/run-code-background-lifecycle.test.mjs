// What a relaunch or an end of its session does to a background run_code
// program. A relaunch leaves it running: its calls wait for the new process and
// its report goes to that process. An end stops it; the report is kept for a
// persistent session and dropped with a session that left the registry.
//
// The rig: tests/relaunchCase.mjs. The programs are real processes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { waitFor } from './poll.mjs';
import { seedSessionJsonl } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { boot, ollamaModels, ALPHA, TO_BETA } from './relaunchCase.mjs';
import { endTurn, rotate, say, textOf } from './playedCli.mjs';
import { pidAlive } from './codeModeClient.mjs';
import { gate, heldRun, pidProgram, startRun, callTool, parseRunWake } from './backgroundRunCase.mjs';
import { WAKE_CALLBACK_MARKER } from '../shared/wakeCallback.ts';

const RELAUNCHES = [
  ['a rewind', {}, (r) => r.rewind],
  ['a prune', {}, (r) => r.prune],
  ['a model switch', ALPHA, (r) => (i) => r.track(i.switchModel(TO_BETA))],
];

for (const [name, cond, opOf] of RELAUNCHES) {
  test(`through ${name} the program runs on: its call and its result wait for the new process, which gets one report`, async (t) => {
    const r = await boot(t);
    await ollamaModels();
    const c = await r.conductor(cond);
    const g = await gate();
    const calling = path.join(await mkdtemp('cc-bgrun-call-'), 'calling');
    const run = await startRun(r, c.sessionId, `${g.block}
      (await import('node:fs')).writeFileSync(${JSON.stringify(calling)}, '');
      await cc.list_workspaces({});
      return 'called';`);
    const gap = await r.gap(c, opOf(r));
    await g.open();
    await waitFor(() => existsSync(calling));
    // A refused call would end the program well within this.
    await new Promise(res => setTimeout(res, 200));
    assert.equal(r.instances.backgroundRuns.listFor(c.id)[0].state, 'running', 'the call waits');
    gap.open();
    const done = await gap.done;
    if (done?.status !== undefined) assert.ok(done.status < 300, JSON.stringify(done.body));
    await c._modelSwitchRun;
    const { meta, result } = parseRunWake(await r.deliveredOnce(c));
    assert.equal(meta.runId, run.runId);
    assert.equal(result, 'called');
  });
}

test('a result posted while the session has no process is kept and reported', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const g = await gate();
  await startRun(r, c.sessionId, `${g.block} return 'early';`);
  const gap = await r.gap(c, r.rewind);
  await g.open();
  await waitFor(() => r.instances.backgroundRuns.listFor(c.id)[0].state === 'ended');
  await r.kept(c);
  gap.open();
  await r.ok(gap.done);
  assert.equal(parseRunWake(await r.deliveredOnce(c)).result, 'early');
});

test('a program that ends during a renewal is reported after the handoff, once', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const g = await gate();
  const run = await startRun(r, c.sessionId, `${g.block} return 'over';`, { description: 'A long job' });
  await c.prompt('go');
  r.instances.armSessionRenew(c.id, { summary: 'HANDOFF' });
  await g.open();
  await waitFor(() => r.instances.backgroundRuns.listFor(c.id)[0].state === 'ended');
  await r.kept(c);
  endTurn(c);
  const sent = (text) => c.proc.sent.findIndex((m) => textOf(m).includes(text));
  await waitFor(() => sent('/clear') !== -1);
  assert.equal(r.wakes().length, 0, 'nothing goes into the turn the /clear ends');
  rotate(c);
  await waitFor(() => r.wakes().length >= 1);
  assert.equal(parseRunWake(r.wakes()[0].text).meta.runId, run.runId);
  // Steered into the handoff's turn, which the CLI queues: its own turn follows.
  endTurn(c);
  say(c.proc, { type: 'system', subtype: 'init', session_id: c.backingSessionId, cwd: c.cwd, model: 'claude-sonnet-4-6', permissionMode: c.mode });
  await waitFor(() => !r.hub._parked.has(c.id));
  endTurn(c);
  await waitFor(() => c.status === 'idle');
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 1, 'exactly one wake');
  assert.ok(sent('HANDOFF') !== -1 && sent('HANDOFF') < sent(WAKE_CALLBACK_MARKER), 'the report follows the handoff');
});

// ── the caller's end ─────────────────────────────────────────────────────────

async function running(r, c) {
  const p = await pidProgram();
  const run = await startRun(r, c.sessionId, p.code);
  return { run, pids: await p.pids() };
}
const gone = (pids) => Promise.all(pids.map((pid) => waitFor(() => !pidAlive(pid))));

for (const [name, end] of [
  ['a kill', (r, c) => c.kill({ graceMs: 50 })],
  ['a crash', (r, c) => r.die(c)],
]) {
  test(`${name} of a persistent caller stops the program, and the next process is told once`, async (t) => {
    const r = await boot(t);
    const c = await r.conductor();
    const { run, pids } = await running(r, c);
    await end(r, c);
    await gone(pids);
    await waitFor(() => r.hub._deferredWakes.get(c.id)?.length === 1);
    await r.kept(c);
    await r.respawned(c);
    const { summary, meta } = parseRunWake(await r.deliveredOnce(c));
    assert.equal(meta.runId, run.runId);
    assert.match(summary, /session's process ended/);
  });
}

test('a relaunch that ends with no process stops the program', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const { pids } = await running(r, c);
  const gap = await r.gap(c, r.prune);
  r.launcher.onLaunch = () => r.launcher.crashNext('fatal: relaunch');
  gap.open();
  assert.equal((await gap.done).status >= 400, true, 'premise: the prune failed');
  r.launcher.onLaunch = null;
  assert.equal(c.proc, null, 'premise: nothing was relaunched');
  await gone(pids);
  await r.kept(c);
});

// Invariant: only the end of the respawn decides that no process is coming back;
// a renewal that ends before it does not stop the session's program.
//
// The renewal is one the old process began, still waiting for its lineage write.
// The program was started by the respawned process, which then died before the
// respawn was over.
test('a renewal that ends while a respawn is under way does not stop the program', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  r.instances.armSessionRenew(c.id, { summary: 'HANDOFF' });
  await c.prompt('go');
  endTurn(c);
  await waitFor(() => c.proc.sent.some((m) => textOf(m).includes('/clear')));
  const lineage = r.holdNext(c, 'flushLineage');
  const rotated = rotate(c);
  await lineage.entered();
  await seedSessionJsonl(c.transcriptPlace, rotated, [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'p1' } }]);
  await c.kill({ graceMs: 50 });
  const launch = r.holdNext(c, 'launch', { after: true });
  const respawning = r.respawn(c);
  await launch.entered();
  const g = await gate();
  const run = await startRun(r, c.sessionId, `${g.block} return 'kept';`);
  await r.die(c);
  assert.deepEqual([c.transition.renewing, c.transition.comingBack], [true, true], 'premise: both are under way');

  lineage.open();
  await waitFor(() => !c.transition.renewing);
  assert.equal(c.transition.comingBack, true, 'premise: the renewal ended first');
  await g.open();
  await waitFor(() => r.instances.backgroundRuns.listFor(c.id)[0].state === 'ended');
  launch.open();
  await respawning;
  await r.respawned(c);
  const { summary, meta, result } = parseRunWake(await r.deliveredOnce(c));
  assert.equal(meta.runId, run.runId);
  assert.match(summary, /finished/);
  assert.equal(result, 'kept', 'it ran to its own end');
});

test('a normal caller that exits takes its program and the report with it', async (t) => {
  const r = await boot(t);
  const c = await r.conductor({ persistent: false });
  const { pids } = await running(r, c);
  await r.die(c);
  await gone(pids);
  await waitFor(() => !r.instances.backgroundRuns.owes(c.id));
  await r.nothingLeft(c);
});

for (const [name, remove] of [
  ['removing the caller', (r, c) => r.remove(c)],
  ['deleting its project', (r, c) => r.instances.removeAllForProject(c.project)],
]) {
  test(`${name} stops the program and reports nothing`, async (t) => {
    const r = await boot(t);
    const c = await r.session();
    const { pids } = await running(r, c);
    await remove(r, c);
    await gone(pids);
    await waitFor(() => !r.instances.backgroundRuns.owes(c.id));
    await quiesceHub(r.hub);
    await r.nothingLeft(c);
  });
}

// Invariant: a session leaves the registry with nothing owed to it, a report that
// was only waiting to be sent included.
test('removing a caller whose ended program\'s report is still held leaves nothing owed and sends nothing', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const run = heldRun(r.instances, c);
  const gap = await r.gap(c, r.rewind);
  run.end();
  await waitFor(() => r.instances.backgroundRuns.listFor(c.id)[0].state === 'ended');
  await r.kept(c);
  const removing = r.remove(c);
  gap.open();
  await r.ok(removing);
  await gap.done;
  assert.equal(r.instances.get(c.id) ?? null, null, 'premise: the session has left the registry');
  assert.equal(r.instances.backgroundRuns.owes(c.id), false);
  await r.nothingLeft(c);
});

test('interrupting the caller leaves its program running', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const { run, pids } = await running(r, c);
  await c.prompt('go');
  await c.interrupt({ force: true });
  endTurn(c);
  await waitFor(() => c.status === 'idle');
  assert.ok(pidAlive(pids[0]));
  assert.equal(r.instances.backgroundRuns.listFor(c.id)[0].state, 'running');
  await callTool(r, c.sessionId, 'cancel_run', { runId: run.runId });
  assert.match(parseRunWake(await r.deliveredOnce(c)).summary, /was cancelled\./);
});
