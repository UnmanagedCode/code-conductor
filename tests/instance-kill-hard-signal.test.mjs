// Instance.kill / the sync shutdown paths on a host without a soft SIGTERM
// (Platform.softSigterm false). The platform is injected, so this runs on Linux
// against the in-process fake CLI.

import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { posixPlatform } from '../src/platform/posix.ts';
import { SessionTransition } from '../src/sessionTransition.ts';
import { CLEAN_STOP_GRACE_MS, InstanceManager } from '../src/instances.ts';
import { noteOwner } from './placeUnder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-deferred-interrupt.json');

function hardPlatform() {
  const kills = [];
  return { kills, p: { ...posixPlatform, softSigterm: false, killProcess: (t, s) => { kills.push([t, s]); } } };
}

let ctx, home, transcriptPath, hard;
let seq = 0;

before(async () => {
  hard = hardPlatform();
  ctx = await bootServer({ scenarioPath: SCENARIO, platform: hard.p });
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  ctx.projectsRoot = r.projectsRoot;
  ctx.claudeProjectsRoot = r.claudeProjectsRoot;
  transcriptPath = path.join(home, `stdin-${++seq}.jsonl`);
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  hard.kills.length = 0;
});
afterEach(async () => {
  mock.timers.reset();
  await ctx.instances.shutdown();
  delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  await rmrf(home);
});

async function stdinLines() {
  try {
    return (await fs.readFile(transcriptPath, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}
const interrupts = (lines) => lines.filter(l => l.type === 'control_request' && l.request?.subtype === 'interrupt');

async function busyInstance() {
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'demo' });
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const inst = ctx.instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  inst.prompt('open text')?.catch?.(() => {});
  await waitFor(() => inst.status === 'turn');
  return inst;
}

test('killing a busy worker interrupts the turn, then ends stdin, with no signal sent', async () => {
  const inst = await busyInstance();
  await inst.kill({ graceMs: 200 });
  assert.equal(interrupts(await stdinLines()).length, 1);
  assert.equal(inst._stopInterruptedTurn, true);
  assert.deepEqual(hard.kills, [], 'a clean exit never signals');
});

test('the signal ladder is held back until CLEAN_STOP_GRACE_MS even when graceMs is shorter', async () => {
  const inst = await busyInstance();
  // Hold `ended` pending, as a CLI that ignores EOF would, and read the timers.
  let release;
  inst._procEnded = new Promise(r => { release = r; });
  mock.timers.enable({ apis: ['setTimeout'] });
  const killing = inst.kill({ graceMs: 200 });
  mock.timers.tick(CLEAN_STOP_GRACE_MS - 1);
  assert.deepEqual(hard.kills, []);
  mock.timers.tick(1);
  assert.deepEqual(hard.kills.map(k => k[1]), ['SIGTERM']);
  mock.timers.tick(3000);
  assert.deepEqual(hard.kills.map(k => k[1]), ['SIGTERM', 'SIGKILL']);
  mock.timers.reset();
  release();
  await killing;
  await waitFor(() => !inst.proc);
});

test('a soft-SIGTERM host sends no interrupt on kill', async () => {
  const ctx2 = await bootServer({ scenarioPath: SCENARIO });
  try {
    const r0 = await freshProjectsRoot();
    ctx2.projectsRoot = r0.projectsRoot;
    const file = path.join(r0.home, 'stdin-soft.jsonl');
    process.env.FAKE_CLAUDE_TRANSCRIPT = file;
    await api(ctx2.baseUrl, 'POST', '/api/projects', { name: 'demo' });
    const r = await api(ctx2.baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const inst = ctx2.instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    inst.prompt('open text')?.catch?.(() => {});
    await waitFor(() => inst.status === 'turn');
    await inst.kill({ graceMs: 200 });
    const lines = (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(interrupts(lines).length, 0);
    assert.equal(inst._stopInterruptedTurn, false);
    await rmrf(r0.home);
  } finally {
    await ctx2.close();
  }
});

const mkFake = (id, sessionId) => ({
  id, sessionId, project: 'p', proc: { pid: 1 }, status: 'turn', acceptsMidTurnSteering: true,
  steerPending: false, activeAgentTaskCount: 0, taskNotificationPending: false,
  _stopInterruptedTurn: false, _emitUi() {}, ring: { trimmedBefore: 0 }, ringSnapshot() { return []; },
  async prompt() {}, async interrupt() {}, transition: new SessionTransition(),
});

test('a killing worker whose turn was not interrupted still consumes the wake', async () => {
  const instances = new InstanceManager({ platform: posixPlatform });
  const worker = mkFake('w', 'ws'); const conductor = mkFake('c', 'cs');
  instances.byId.set('w', worker); instances.byId.set('c', conductor);
  noteOwner(instances, 'cs', 'ws');
  instances._idleHub.onTurnStart('w');
  worker._killing = true;
  instances.emit('event', { id: 'w', ev: { kind: 'turn_end', isError: false, stopReason: 'end_turn' } });
  assert.equal(instances._idleHub.subscribers.get('w')?.size ?? 0, 0, 'the wake was consumed as before');
  instances._idleHub.subscribers.clear();
  await instances.shutdown().catch(() => {});
});

// The hub reads only the flag: the manager runs on posix.
test('the interrupted turn_end of a killed worker does not wake the conductor', async () => {
  const instances = new InstanceManager({ platform: posixPlatform });
  const worker = mkFake('w', 'ws'); const conductor = mkFake('c', 'cs');
  instances.byId.set('w', worker); instances.byId.set('c', conductor);
  noteOwner(instances, 'cs', 'ws');
  instances._idleHub.onTurnStart('w');
  worker._stopInterruptedTurn = true;
  instances.emit('event', { id: 'w', ev: { kind: 'turn_end', isError: false, stopReason: 'end_turn' } });
  assert.ok(instances._idleHub.subscribers.get('w')?.size, 'the armed wake is still armed');
  instances._idleHub.subscribers.clear();
  await instances.shutdown().catch(() => {});
});

test('a commanded kill\'s clean exit is not an uncommanded exit: no cause, no owner wake', async () => {
  const inst = await busyInstance();
  const causes = [];
  const wakes = [];
  inst.on('exit_cause', (c) => causes.push(c));
  const realOnExit = ctx.instances._idleHub.onTargetExit.bind(ctx.instances._idleHub);
  ctx.instances._idleHub.onTargetExit = (...a) => { wakes.push(a); return realOnExit(...a); };
  const sid = inst.sessionId;
  await inst.kill({ graceMs: 200 });
  assert.deepEqual(hard.kills, [], 'the exit was clean, not signalled');
  assert.equal(inst.lastExit, null);
  assert.deepEqual(causes, [null], 'exit_cause announces a commanded exit as null');
  assert.equal(ctx.instances.exitCauseFor(sid), null, 'nothing surfaces on the next MCP call');
  assert.deepEqual(wakes, [], 'no owner is woken with an EXITED stub');
});

function fakeLive({ ignoresEof, persistent = false, pid }) {
  const log = [];
  return {
    proc: { stdin: { end() { log.push('eof'); } } }, pid, persistent, log, get ended() { return log.filter(e => e === 'eof').length; },
    ignoresEof, transition: new SessionTransition(), _fuse: null, interruptTurnForStop() { log.push('interrupt'); },
  };
}

// Invariant: where SIGTERM is not soft, the drain's sync stop ends every live
// CLI's stdin and tree-kills each one still alive at its deadline.
test('shutdownForResumeSync EOFs every live instance and tree-kills survivors where SIGTERM is not soft', () => {
  const kills = [];
  const mgr = new InstanceManager({ platform: { ...posixPlatform, softSigterm: false, killProcess: (t, s) => kills.push([t, s]) } });
  mgr._usageMonitor.stop();
  // This process's own pid is "alive" and never exits: a survivor. Use a tiny deadline by mocking Date.
  const stuck = fakeLive({ pid: process.pid, persistent: true });
  const normal = fakeLive({ pid: process.pid });
  mgr.byId.set('a', stuck); mgr.byId.set('t', normal);
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => (now += 1000);
  try { mgr.shutdownForResumeSync(); } finally { Date.now = realNow; }
  assert.deepEqual(stuck.log, ['eof']);
  assert.deepEqual(normal.log, ['eof']);
  assert.equal(kills.length, 2, 'every instance still alive at the deadline is killed');
});

// Every signal shutdownForResumeSync sends to two CLIs that outlive its grace,
// on a clock that jumps past each deadline. The kill is only recorded; the first
// SIGTERM "ends" one CLI, which loses its pid.
function stopSurvivorsOn({ softSigterm, opts }) {
  const signals = [];
  const obeys = fakeLive({ pid: process.pid });
  const ignores = fakeLive({ pid: process.pid });
  const killProcess = (_pid, signal) => {
    if (signal === 'SIGTERM') obeys.pid = null;
    signals.push(signal);
  };
  const mgr = new InstanceManager({ platform: { ...posixPlatform, softSigterm, killProcess } });
  mgr._usageMonitor.stop();
  mgr.byId.set('obeys', obeys); mgr.byId.set('ignores', ignores);
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => (now += 10_000);
  try { mgr.shutdownForResumeSync(opts); } finally { Date.now = realNow; }
  return signals;
}

// Invariant: asked to stop survivors where SIGTERM is soft, the stop SIGTERMs
// each CLI that outlived the grace, then SIGKILLs only those SIGTERM left.
test('shutdownForResumeSync({stopSurvivors}) sends SIGTERM, then SIGKILL to what is left', () => {
  assert.deepEqual(stopSurvivorsOn({ softSigterm: true, opts: { stopSurvivors: true } }), ['SIGTERM', 'SIGTERM', 'SIGKILL']);
});

// Invariant: without stopSurvivors, a soft-SIGTERM host signals nothing.
test('shutdownForResumeSync() signals no survivor where SIGTERM is soft', () => {
  assert.deepEqual(stopSurvivorsOn({ softSigterm: true }), []);
});

// Invariant: where SIGTERM is not soft, stopSurvivors adds nothing to the tree
// kill.
test('shutdownForResumeSync({stopSurvivors}) only tree-kills where SIGTERM is not soft', () => {
  assert.deepEqual(stopSurvivorsOn({ softSigterm: false, opts: { stopSurvivors: true } }), ['SIGKILL', 'SIGKILL']);
});
