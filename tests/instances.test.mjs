import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { encodeCwd } from '../src/projects.ts';
import * as projects from '../src/projects.ts';
import { isArchived, isPersistent } from '../src/sessionStore.ts';
import { setDebugByDefault } from '../src/appSettings.ts';
import { CC_MCP_SERVER_TIMEOUT_MS } from '../src/codeMode/limits.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');
const SCENARIO_RESUME = path.join(__dirname, 'fixtures', 'scenario-resume.json');
const SCENARIO_BACKGROUND_TASK = path.join(__dirname, 'fixtures', 'scenario-background-task.json');
const SCENARIO_BG_BASH_TASK = path.join(__dirname, 'fixtures', 'scenario-bg-bash-task.json');

let ctx, baseUrl, instances, home;
// Handlers registered by collectEvents/direct instances.on() are gathered here
// and removed in afterEach so stale listeners don't accumulate on the shared emitter.
const cleanupListeners = [];

before(async () => {
  ctx = await bootServer({ scenarioPath: SCENARIO });
  ({ baseUrl, instances } = ctx);
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  ctx.projectsRoot = r.projectsRoot;
  ctx.claudeProjectsRoot = r.claudeProjectsRoot;
});
afterEach(async () => {
  await instances.shutdown();
  for (const fn of cleanupListeners.splice(0)) fn();
  await rmrf(home);
});

function collectEvents(instances) {
  const events = [];
  const handler = ({ id, ev }) => events.push({ id, ev });
  instances.on('event', handler);
  cleanupListeners.push(() => instances.off('event', handler));
  return events;
}

async function setupWithProject(name = 'demo') {
  const created = await api(baseUrl, 'POST', '/api/projects', { name });
  assert.equal(created.status, 201);
}

test('instance reaches idle immediately after spawn (before any output from claude)', async () => {
  // Regression: real claude is silent on stdout until the first user message
  // is sent — `init` does NOT arrive at startup. The orchestrator must flip
  // to `idle` as soon as the subprocess is alive, otherwise prompts can never
  // be sent and the instance stays stuck in `spawning` forever.
  await setupWithProject();
  const events = collectEvents(instances);
  const r = await api(baseUrl, 'POST', '/api/instances', {
    project: 'demo',
    mode: 'bypassPermissions',
  });
  assert.equal(r.status, 201);
  const id = r.body.id;

  await waitFor(() => instances.get(id).status === 'idle');

  // Pre-generated sessionId is present even though init hasn't arrived.
  const inst = instances.get(id);
  assert.ok(inst.sessionId, 'sessionId set via --session-id at spawn time');
  assert.equal(inst.mode, 'bypassPermissions');

  // No init event yet — it should be silent.
  const initEvents = events.filter(e => e.id === id && e.ev.kind === 'system' && e.ev.subtype === 'init');
  assert.equal(initEvents.length, 0, 'init has not arrived yet (claude is silent until first prompt)');

  const list = await api(baseUrl, 'GET', '/api/instances');
  assert.equal(list.body[0].status, 'idle');
});

test('init event arrives bundled with first turn response', async () => {
  await setupWithProject();
  const events = collectEvents(instances);
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const id = r.body.id;
  await waitFor(() => instances.get(id).status === 'idle');

  instances.get(id).prompt('hello');
  await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'system' && e.ev.subtype === 'init'));

  const seq = events.filter(e => e.id === id).map(e => e.ev.kind);
  const initIdx = seq.findIndex(k => k === 'system');
  const userIdx = seq.findIndex(k => k === 'user_echo');
  assert.ok(userIdx < initIdx, 'user_echo emitted by orchestrator before init arrives from claude');
});

test('prompt round-trip emits ordered ui events and returns to idle', async () => {
  await setupWithProject();
  const events = collectEvents(instances);
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const id = r.body.id;
  await waitFor(() => instances.get(id).status === 'idle' && instances.get(id).sessionId);

  instances.get(id).prompt('hello there');
  assert.equal(instances.get(id).status, 'turn');

  await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));

  const mine = events.filter(e => e.id === id).map(e => e.ev);
  const kinds = mine.map(e => e.kind);

  const firstTextDelta = kinds.indexOf('text_delta');
  const firstToolUseStart = kinds.indexOf('tool_use_start');
  const firstToolUse = kinds.indexOf('tool_use');
  const firstToolResult = kinds.indexOf('tool_result');
  const turnEnd = kinds.indexOf('turn_end');

  assert.ok(firstTextDelta >= 0, 'has text_delta');
  assert.ok(firstToolUseStart >= 0, 'has tool_use_start');
  assert.ok(firstToolUse > firstToolUseStart, 'tool_use comes after tool_use_start');
  assert.ok(firstToolResult > firstToolUse, 'tool_result after tool_use');
  assert.ok(turnEnd > firstToolResult, 'turn_end last');

  const finalToolUse = mine.find(e => e.kind === 'tool_use');
  assert.deepEqual(finalToolUse.input, { command: 'ls' });

  const result = mine.find(e => e.kind === 'turn_end');
  assert.equal(result.subtype, 'success');
  assert.equal(result.isError, false);

  assert.equal(instances.get(id).status, 'idle');
});

test('setMode writes control_request and resolves on control_response', async () => {
  await setupWithProject();
  const transcriptPath = path.join(home, 'transcript.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);

    await inst.setMode('plan');
    assert.equal(inst.mode, 'plan');

    const lines = (await fs.readFile(transcriptPath, 'utf8')).trim().split('\n').filter(Boolean);
    const parsed = lines.map(l => JSON.parse(l));
    const modeReq = parsed.find(p => p.type === 'control_request' && p.request?.subtype === 'set_permission_mode');
    assert.ok(modeReq, 'control_request written to fake-claude stdin');
    assert.equal(modeReq.request.mode, 'plan');
    assert.ok(modeReq.request_id, 'request_id present');
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

test('setModel writes control_request and resolves on control_response', async () => {
  await setupWithProject();
  const transcriptPath = path.join(home, 'transcript.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);

    await inst.setModel('claude-opus-4-8');
    assert.equal(inst.model, 'claude-opus-4-8');

    const lines = (await fs.readFile(transcriptPath, 'utf8')).trim().split('\n').filter(Boolean);
    const parsed = lines.map(l => JSON.parse(l));
    const modelReq = parsed.find(p => p.type === 'control_request' && p.request?.subtype === 'set_model');
    assert.ok(modelReq, 'control_request written to fake-claude stdin');
    assert.equal(modelReq.request.model, 'claude-opus-4-8');
    assert.ok(modelReq.request_id, 'request_id present');
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

test('setModel rejects an unknown model without contacting the CLI', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  await assert.rejects(() => inst.setModel('not-a-model'), /invalid model/);
});

test('forced interrupt (force:true) mid-turn emits turn_end and returns to idle', async () => {
  await setupWithProject();
  const events = collectEvents(instances);
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  inst.prompt('first turn');
  await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));
  const beforeInterrupt = events.length;

  inst.prompt('second turn please be slow');
  assert.equal(inst.status, 'turn');
  // The "slow" scenario turn waits 80ms per event; interrupt before it finishes.
  await waitFor(() => events.slice(beforeInterrupt).some(e => e.id === id && e.ev.kind === 'text_delta'));
  await inst.interrupt({ force: true }); // hard abort — control_request

  await waitFor(() => inst.status === 'idle');
  const last = events.filter(e => e.id === id && e.ev.kind === 'turn_end').slice(-1)[0];
  assert.equal(last.ev.subtype, 'error_during_execution');
  assert.equal(last.ev.stopReason, 'interrupted');
  assert.equal(inst.interrupting, false, 'interrupting flag cleared on turn exit');
});

test('soft interrupt (default) arms a deferred abort: no steer written, no user-index shift, forced escalation still works', async () => {
  await setupWithProject();
  const transcriptPath = path.join(home, 'soft-stdin.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  const statuses = [];
  const statusHandler = (s) => statuses.push(s);
  instances.on('status', statusHandler);
  cleanupListeners.push(() => instances.off('status', statusHandler));
  try {
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);

    inst.prompt('first turn');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));
    const beforeSecond = events.length;

    // Second (slow) turn never completes on its own — instance stays in `turn`.
    inst.prompt('second turn please be slow');
    assert.equal(inst.status, 'turn');
    await waitFor(() => events.slice(beforeSecond).some(e => e.id === id && e.ev.kind === 'text_delta'));
    const ringBefore = inst.ring.toArray().length;
    const userEchoCountBefore = inst._userEchoCount;

    await inst.interrupt(); // SOFT (no force)
    assert.equal(inst.status, 'turn', 'soft interrupt does NOT change status');
    assert.equal(inst.interrupting, true, 'interrupting flag set');
    assert.equal(inst.summary().interrupting, true, 'summary carries interrupting');
    assert.ok(statuses.some(s => s.id === id && s.interrupting === true),
      'a status event was broadcast with interrupting:true');

    // Nothing at all entered the ring for the arm: no user_echo (which would
    // shift the live userIndex the rewind/fork keys derive from) and no
    // annotation either — the abort's own marker produces that, later.
    const newEvents = inst.ring.toArray().slice(ringBefore);
    assert.equal(newEvents.filter(e => e.kind === 'user_echo').length, 0, 'arming emits no user_echo');
    assert.equal(inst._userEchoCount, userEchoCountBefore, 'arming does not shift the user-echo index');
    assert.equal(newEvents.filter(e => e.kind === 'system' && e.subtype === 'soft_interrupted').length, 0,
      'no annotation at arm time');

    // NOTHING was written to the subprocess: no steer message, and no
    // control_request yet — the scenario's slow turn left a text block open, so
    // the armed abort is still waiting for its boundary.
    const stdinLines = async () => (await fs.readFile(transcriptPath, 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).map(l => JSON.parse(l));
    const afterFirstTurn = (await stdinLines()).length;
    assert.equal(inst._interruptFired, false, 'mid-block: not fired');
    assert.ok(!(await fs.readFile(transcriptPath, 'utf8')).includes('[[cc:soft-interrupt]]'),
      'no steer written to stdin');

    // Idempotent: a second soft while already armed writes nothing more.
    await inst.interrupt();
    assert.equal((await stdinLines()).length, afterFirstTurn, 'second soft writes nothing');
    assert.equal(inst.interrupting, true, 'still armed after the repeat');

    // Escalate to forced — turn ends, interrupting clears, and exactly one
    // interrupt control_request was ever sent (the armed one never fired).
    await inst.interrupt({ force: true });
    await waitFor(() => inst.status === 'idle');
    assert.equal(inst.interrupting, false, 'interrupting cleared after turn_end');
    const interrupts = (await stdinLines())
      .filter(l => l.type === 'control_request' && l.request?.subtype === 'interrupt');
    assert.equal(interrupts.length, 1, 'exactly one interrupt control_request');
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

test('soft interrupt is a no-op when not in a turn', async () => {
  await setupWithProject();
  const transcriptPath = path.join(home, 'soft-noop-stdin.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  try {
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    inst.prompt('first turn');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));
    assert.equal(inst.status, 'idle');

    await inst.interrupt(); // idle — guard returns
    assert.equal(inst.interrupting, false);
    const stdin = (await fs.readFile(transcriptPath, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(stdin.filter(l => l.type === 'control_request' && l.request?.subtype === 'interrupt').length, 0,
      'nothing written to the subprocess when idle');
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

// The FORCED half of the same gate. `docs/protocol/subprocess.md` commits BOTH tiers to
// `if (status !== 'turn') return`, and callers rely on it: the resume-restart
// drain's grace-loop escalation forces every straggler without checking status
// first, precisely because the callee owns that. The soft half is pinned above;
// this is the half nothing exercised. The mutation it exists to catch is moving
// the gate BELOW the `if (force)` split — the only way to break the forced tier
// without also failing the soft test above.
test('forced interrupt is a no-op when not in a turn', async () => {
  await setupWithProject();
  const transcriptPath = path.join(home, 'forced-noop-stdin.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  try {
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    inst.prompt('first turn');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));
    assert.equal(inst.status, 'idle');

    await inst.interrupt({ force: true }); // idle — the shared guard returns
    const stdin = (await fs.readFile(transcriptPath, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(stdin.filter(l => l.type === 'control_request' && l.request?.subtype === 'interrupt').length, 0,
      'nothing written to the subprocess when idle');
    // The forced tier's own side effect: a turn that was never severed must not
    // be reported as force-aborted to the next owner reading turn_end.
    assert.equal(inst.turnForceAborted, false, 'no turn was aborted, so nothing is marked aborted');
    assert.equal(inst.interrupting, false);
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

test('crash + respawn preserves sessionId, ring buffer, and uses --resume', async () => {
  // REAL OS PROCESS required: this test SIGKILLs the subprocess via
  // process.kill(pid) to simulate an external crash, so it boots a dedicated
  // realProcess server instead of the file's default in-process launcher (which
  // has pid=null and no OS process to signal). Only this test opts in — the rest
  // of the file stays in-process.
  const rp = await bootServer({ scenarioPath: SCENARIO, realProcess: true });
  const transcriptPath = path.join(rp.tmpHome, 'transcript.log');
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  // The fake engine overwrites this per launch (one argv per line), so after the
  // respawn the file holds exactly the respawn's own argv.
  const argvPath = path.join(rp.tmpHome, 'argv.txt');
  process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
  try {
    await api(rp.baseUrl, 'POST', '/api/projects', { name: 'demo' });
    const r = await api(rp.baseUrl, 'POST', '/api/instances', { persistent: true, project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = rp.instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    const sid = inst.sessionId;
    const backingSid = inst.backingSessionId;
    const originalPid = inst.pid;
    inst.prompt('initial');
    await waitFor(() => inst.status === 'idle' && inst.ring.toArray().some(e => e.kind === 'turn_end'));
    const ringBefore = inst.ring.toArray().length;

    process.kill(originalPid, 'SIGKILL');
    await waitFor(() => inst.status === 'crashed');
    assert.equal(inst.pid, null);
    assert.equal(inst.ring.toArray().length >= ringBefore, true, 'ring preserved across crash');

    // Respawn — uses scenario again (fresh fake-claude reads the same scenario file).
    const resp = await api(rp.baseUrl, 'POST', `/api/instances/${id}/respawn`);
    assert.equal(resp.status, 200);
    await waitFor(() => inst.status === 'idle' && inst.pid && inst.sessionId === sid);
    assert.notEqual(inst.pid, originalPid);

    // sessionId stability alone cannot pin the resume flag: launch() passes the
    // SAME backingSessionId under `--resume` OR `--session-id` (src/instances.ts),
    // so a flip between the flags would still report an unchanged sessionId. Read
    // the captured argv instead — the dump was overwritten by this respawn's own
    // launch, and it must carry `--resume <backing id>`.
    await waitFor(async () => {
      try { return (await fs.readFile(argvPath, 'utf8')).includes('--resume'); }
      catch { return false; }
    });
    const argv = (await fs.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
    assert.equal(inst.sessionId, sid, 'sessionId unchanged after respawn');
    const rm = argv.indexOf('--resume');
    assert.ok(rm >= 0, `respawn argv must carry --resume; argv was: ${argv.join(' ')}`);
    assert.equal(argv[rm + 1], backingSid,
      '--resume targets the PRE-CRASH backing session (public id is not what reaches argv)');
    assert.equal(argv.includes('--session-id'), false,
      `respawn must not fall back to minting a fresh session; argv was: ${argv.join(' ')}`);
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    delete process.env.FAKE_CLAUDE_ARGV_DUMP;
    await rp.close();
  }
});

test('the backing-id assertion is WIRED at the spawn site, not merely defined', async () => {
  // Mechanism 2 of the plan's three for catching a missed backing-id site: the
  // chokepoint gate (tests/session-lineage-chokepoint.test.mjs) proves the function
  // refuses all three minted forms, and this proves the CALL exists where the argv
  // is built. Delete the call and a public id reaching `--resume`/`--session-id`
  // launches a doomed subprocess in silence instead of throwing with the site
  // named — the whole point of an assertion over a comment.
  await setupWithProject('assertwired');
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'assertwired', persistent: true });
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.backingSessionId);

  // Simulate the failure this guards: a missed site left a PUBLIC id in the field.
  // launch({}) with a backing id already set deliberately reuses it (rewind's
  // empty-prefix relaunch depends on that), so this reaches the argv build.
  await inst.kill();
  for (const minted of ['deadbeef', 'deadbeef-1234']) {
    inst.backingSessionId = minted;
    await assert.rejects(() => inst.launch({}),
      (e) => /public session id/.test(e.message) && /Instance\.spawn/.test(e.message),
      `launch() must refuse the minted form ${minted}, naming the call site`);
  }
  // …and via the resume path, which is how _doCreate would deliver one.
  inst.backingSessionId = null;
  await assert.rejects(() => inst.launch({ resume: 'deadbeef' }), /public session id/);
  // A full backing UUID still launches — the guard refuses only what it must.
  inst.backingSessionId = null;
  await inst.launch({ resume: 'fa11bac6-0000-4000-8000-000000000001' });
  assert.equal(inst.backingSessionId, 'fa11bac6-0000-4000-8000-000000000001');
});

test('one public id, at most one live session — two concurrent resumes in DIFFERENT id forms', async () => {
  // The core invariant. create()'s `_resuming` map coalesces concurrent resumes,
  // but its key is the raw string the caller passed: normalizing it to the public
  // id needs an async store read, and create()'s guards must run in its
  // synchronous prefix. So for a DISK-ONLY session named two different ways — its
  // public id, and one of its own older segments — the two callers got two keys,
  // did not coalesce, and BOTH spawned: two live instances reporting one public id,
  // one of them resuming the PRE-rotation transcript, and liveForSession then
  // choosing between them nondeterministically.
  const { recordRotation, resolveBacking } = await import('../src/sessionLineage.ts');
  await setupWithProject('twolive');
  const cwd = path.join(ctx.projectsRoot, 'twolive');
  const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(cwd));
  await fs.mkdir(dir, { recursive: true });

  // A rotated session with NOTHING in memory: both transcripts on disk, a lineage
  // row naming both, and no live instance. This is the shape create()'s
  // synchronous prefix is blind to.
  const publicId = 'c1c2c3c4';
  const older = 'c1c2c3c4-0000-4000-8000-000000000001';
  const current = 'd4d3d2d1-0000-4000-8000-000000000002';
  for (const id of [older, current]) {
    await fs.writeFile(path.join(dir, `${id}.jsonl`),
      `${JSON.stringify({ type: 'user', uuid: `u-${id}`, message: { role: 'user', content: 'hi' } })}\n`);
  }
  await recordRotation(publicId, older, 'initial');
  await recordRotation(publicId, current, 'renew');
  assert.equal(await resolveBacking(publicId), current);
  assert.equal(instances.anyForSession(publicId), null, 'precondition: nothing in memory');

  // Fire both forms at once. `older` resolves to ITSELF (naming a segment opens
  // that segment), so the two callers would target different transcripts.
  const results = await Promise.allSettled([
    instances.create({ project: 'twolive', resume: publicId }),
    instances.create({ project: 'twolive', resume: older }),
  ]);
  const ok = results.filter(r => r.status === 'fulfilled');
  const failed = results.filter(r => r.status === 'rejected');
  assert.equal(ok.length, 1, `exactly one resume may proceed, got ${ok.length}: `
    + JSON.stringify(results.map(r => r.status === 'rejected' ? r.reason?.message : 'ok')));
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.statusCode, 409);
  assert.match(failed[0].reason.message, /already attached to a running instance/);

  // …and the invariant holds in the manager: ONE live instance for that public id.
  const live = [...instances.byId.values()].filter(i => i.proc && i.sessionId === publicId);
  assert.equal(live.length, 1, `one public id must map to at most one live session, got ${live.length}`);
  assert.equal(instances.liveForSession(publicId).id, live[0].id, 'so liveForSession is deterministic');

  // The claim is a window, not a latch: once the winner is gone, a resume works again.
  await instances.remove(live[0].id);
  const again = await instances.create({ project: 'twolive', resume: publicId });
  assert.equal(again.sessionId, publicId);
  assert.equal(again.backingSessionId, current, 'and it still resumes CURRENT');
});

test('loadHistory drops a lineage segment whose transcript is gone (the one self-prune on a read-ish path)', async () => {
  // Card 2026-0126, decision D7. Claude prunes its own ~/.claude/projects after
  // ~30 days, so a lineage row can outlive the files it names. Reads TOLERATE that
  // (findSessionLocation walks surviving segments and writes nothing — a write
  // inside a hot read path races concurrent readers). This is the one
  // opportunistic prune: loadHistory is async, off the hot path, and already holds
  // the cwd, so its ENOENT branch is where the chain gets cleaned up.
  const { recordRotation, segmentsFor, resolveBacking } = await import('../src/sessionLineage.ts');
  await setupWithProject('lineageprune');
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'lineageprune', mode: 'bypassPermissions' });
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  const publicId = inst.sessionId;
  const first = inst.backingSessionId;

  // A rotation whose transcript never made it to disk (or has since aged out).
  const gone = 'a9a9a9a9-0000-4000-8000-0000000000ff';
  await recordRotation(publicId, gone, 'renew');
  assert.deepEqual((await segmentsFor(publicId)).map(g => g.id), [first, gone]);

  // Replaying it finds nothing…
  await inst.loadHistory(gone);
  // …and the chain no longer points at the missing file, falling back to the
  // newest survivor so the public id still opens something.
  await waitFor(async () => (await segmentsFor(publicId)).length === 1);
  assert.deepEqual((await segmentsFor(publicId)).map(g => g.id), [first]);
  assert.equal(await resolveBacking(publicId), first);
});

test('respawn wipes the ring so loadHistory does not pile on top of the prior run', async () => {
  // Regression: a respawn into an instance whose ring still holds the prior
  // run's events would replay the persisted transcript on top, doubling
  // every message in the UI. The wipe lives in InstanceManager.respawn() and
  // mirrors what the rewind path does.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  try {
    const sid = 'cccc1234-2222-3333-4444-555555555555';
    await api(baseUrl, 'POST', '/api/projects', { name: 'respawnproj' });
    const projectPath = path.join(ctx.projectsRoot, 'respawnproj');
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first prompt' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
          { type: 'text', text: 'first reply' },
        ] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second prompt' } },
        { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [
          { type: 'text', text: 'second reply' },
        ] } },
      ].map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const r = await api(baseUrl, 'POST', '/api/instances', {
      persistent: true, project: 'respawnproj', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');
    assert.equal(
      instances.get(id).ringSnapshot().filter(e => e.kind === 'user_echo').length,
      2,
    );

    await instances.get(id).kill({ graceMs: 50 });
    await waitFor(() => {
      const s = instances.get(id).status;
      return s === 'exited' || s === 'crashed';
    });

    let resetSeen = 0;
    const snapshotHandler = (snap) => { if (snap.id === id) resetSeen++; };
    instances.on('snapshot_reset', snapshotHandler);
    cleanupListeners.push(() => instances.off('snapshot_reset', snapshotHandler));

    const rs = await api(baseUrl, 'POST', `/api/instances/${id}/respawn`);
    assert.equal(rs.status, 200);
    await waitFor(() => instances.get(id).status === 'idle');

    assert.equal(resetSeen, 1, 'respawn broadcasts snapshot_reset so subscribers clear their view');

    const echoes = instances.get(id).ringSnapshot()
      .filter(e => e.kind === 'user_echo')
      .map(e => e.text);
    assert.deepEqual(
      echoes, ['first prompt', 'second prompt'],
      'history replayed exactly once after respawn',
    );
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('DELETE /api/instances/:id kills subprocess and removes it', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  const id = r.body.id;
  await waitFor(() => instances.get(id)?.sessionId);

  const del = await api(baseUrl, 'DELETE', `/api/instances/${id}`);
  assert.equal(del.status, 200);
  assert.equal(instances.get(id), undefined);
});

test('rejects invalid mode and unknown project', async () => {
  await setupWithProject();
  const r1 = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'wat' });
  assert.equal(r1.status, 400);
  const r2 = await api(baseUrl, 'POST', '/api/instances', { project: 'missing', mode: 'bypassPermissions' });
  assert.equal(r2.status, 404);
  const r3 = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', effort: 'bogus' });
  assert.equal(r3.status, 400);
});

test('spawn with a non-boolean persistent is refused 400 and creates no instance', async () => {
  await setupWithProject('persistguard');
  // The JSON string "false" is truthy in JS: read by truthiness it would make
  // the session persistent. Anything but a boolean is refused instead.
  for (const persistent of ['false', 1]) {
    const before = instances.list().length;
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'persistguard', persistent });
    assert.equal(r.status, 400, `persistent: ${JSON.stringify(persistent)}`);
    assert.match(r.body.error, /persistent must be a boolean/);
    assert.equal(instances.list().length, before, 'no instance was created');
  }
});

test('default spawn passes --permission-mode plan, --effort high, --thinking adaptive', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const argvPath = `${home}/argv.txt`;
  process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' }); // no mode / effort / thinking
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');
    assert.equal(instances.get(id).mode, 'plan', 'default mode defaults to plan');
    assert.equal(instances.get(id).effort, 'high', 'default effort defaults to high');
    assert.equal(instances.get(id).thinking, 'adaptive', 'default thinking defaults to adaptive');

    await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
    const argv = (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);

    const pm = argv.indexOf('--permission-mode');
    assert.ok(pm >= 0, `--permission-mode not passed; argv was: ${argv.join(' ')}`);
    assert.equal(argv[pm + 1], 'plan');

    const e = argv.indexOf('--effort');
    assert.ok(e >= 0, `--effort not passed; argv was: ${argv.join(' ')}`);
    assert.equal(argv[e + 1], 'high');

    const t = argv.indexOf('--thinking');
    assert.ok(t >= 0, `--thinking not passed; argv was: ${argv.join(' ')}`);
    assert.equal(argv[t + 1], 'adaptive');

    // Required so the plan-approve flow's mid-session `set_permission_mode
    // bypassPermissions` is accepted at runtime. Without this flag the CLI
    // rejects the switch with "session was not launched with
    // --dangerously-skip-permissions" and the instance stays stuck in plan.
    assert.ok(
      argv.includes('--allow-dangerously-skip-permissions'),
      `--allow-dangerously-skip-permissions missing; argv was: ${argv.join(' ')}`,
    );

    assert.ok(
      argv.includes('--exclude-dynamic-system-prompt-sections'),
      `--exclude-dynamic-system-prompt-sections missing; argv was: ${argv.join(' ')}`,
    );

    assert.ok(
      argv.includes('--include-hook-events'),
      `--include-hook-events missing; argv was: ${argv.join(' ')}`,
    );

    // The interactive tools (ExitPlanMode / EnterPlanMode / AskUserQuestion)
    // are enabled via `--permission-prompt-tool stdio` (routes their permission
    // prompts to us as `can_use_tool` control_requests) and gated at that layer
    // by a deny control_response — NOT by a PreToolUse command hook anymore.
    assert.ok(
      argv.includes('--permission-prompt-tool') &&
        argv[argv.indexOf('--permission-prompt-tool') + 1] === 'stdio',
      `--permission-prompt-tool stdio missing; argv was: ${argv.join(' ')}`,
    );

    const s = argv.indexOf('--settings');
    assert.ok(s >= 0, `--settings not passed; argv was: ${argv.join(' ')}`);
    const settings = JSON.parse(argv[s + 1]);
    const preToolUse = settings.hooks?.PreToolUse;
    assert.ok(Array.isArray(preToolUse), 'settings.hooks.PreToolUse is an array');
    // The old static AskUserQuestion|ExitPlanMode command-deny hook is gone.
    const cmdDenyRow = preToolUse.find(h => /AskUserQuestion|ExitPlanMode/.test(h.matcher || ''));
    assert.ok(!cmdDenyRow, 'no PreToolUse command-deny hook for the interactive tools anymore');

    // The PreToolUse http hook is registered for every session with a server
    // port. It targets the orchestrator's REST callback for this specific
    // instance.
    const httpRow = preToolUse.find(h => /Edit/.test(h.matcher) && /Write/.test(h.matcher) && /Bash/.test(h.matcher));
    assert.ok(httpRow, 'PreToolUse matcher covers destructive tools (Edit|Write|NotebookEdit|Bash)');
    const httpHook = httpRow.hooks?.[0];
    assert.equal(httpHook.type, 'http');
    assert.match(httpHook.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/instances\/[^/]+\/hook-callback$/,
      `http hook url should target the orchestrator endpoint, got: ${httpHook.url}`);
    assert.ok(httpHook.url.includes(`/api/instances/${id}/hook-callback`),
      `http hook url should embed the instance id`);
    assert.ok(typeof httpHook.timeout === 'number' && httpHook.timeout >= 60,
      `http hook timeout should leave room for a human (>= 60s), got ${httpHook.timeout}`);

    // The orchestrator auto-registers its own MCP server on every spawn
    // so the session can drive `mcp__code-conductor__*` tools without a
    // prior `claude mcp add` step. Server name must stay `code-conductor`
    // — the tool-name prefix is bound to it.
    const mcp = argv.indexOf('--mcp-config');
    assert.ok(mcp >= 0, `--mcp-config not passed; argv was: ${argv.join(' ')}`);
    const mcpCfg = JSON.parse(argv[mcp + 1]);
    assert.ok(mcpCfg.mcpServers?.['code-conductor'], 'mcp-config registers a `code-conductor` server');
    assert.equal(mcpCfg.mcpServers['code-conductor'].type, 'http');
    // Claude Code aborts an MCP call whose response headers are late by this
    // per-server timeout (60 s unset), which a long run_code call outlives.
    assert.equal(mcpCfg.mcpServers['code-conductor'].timeout, CC_MCP_SERVER_TIMEOUT_MS);
    // The URL path names the spawned session's PUBLIC id (`/mcp/<sessionId>`) so
    // the MCP server can identify the caller (it is the idle-wake ownership
    // edge), and asks for the text view — the CLI's consumer is the model.
    assert.equal(
      mcpCfg.mcpServers['code-conductor'].url,
      `${baseUrl}/mcp/${instances.get(id).sessionId}?format=text`,
    );
    assert.match(mcpCfg.mcpServers['code-conductor'].url, /\/mcp\/[0-9a-f-]{8,36}\?format=text$/);
  } finally {
    delete process.env.FAKE_CLAUDE_ARGV_DUMP;
  }
});

test('ORCH_DISABLE_MCP_AUTOREGISTER=1 omits --mcp-config from spawn argv', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const argvPath = `${home}/argv.txt`;
  process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
  process.env.ORCH_DISABLE_MCP_AUTOREGISTER = '1';
  // Planted, so "absent" means removed rather than never inherited.
  process.env.CONDUCTOR_MCP_URL = 'http://outer.invalid/mcp/planted';
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
    const argv = (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
    assert.equal(argv.indexOf('--mcp-config'), -1,
      `--mcp-config should be absent when ORCH_DISABLE_MCP_AUTOREGISTER=1; argv was: ${argv.join(' ')}`);
    assert.equal(instances.get(id)._spawnEnv.CONDUCTOR_MCP_URL, undefined,
      'no MCP server to name, and the outer value is not inherited');
  } finally {
    delete process.env.FAKE_CLAUDE_ARGV_DUMP;
    delete process.env.ORCH_DISABLE_MCP_AUTOREGISTER;
    delete process.env.CONDUCTOR_MCP_URL;
  }
});

// Spawns one default instance with `name` set to `value` in the server's env
// (restored afterwards, even when it was set before) and returns its argv.
async function spawnArgvWithEnv(name, value) {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const argvPath = `${home}/argv.txt`;
  const had = Object.hasOwn(process.env, name);
  const prev = process.env[name];
  process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
  process.env[name] = value;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await waitFor(() => instances.get(r.body.id).status === 'idle');
    await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
    return (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
  } finally {
    delete process.env.FAKE_CLAUDE_ARGV_DUMP;
    if (had) process.env[name] = prev; else delete process.env[name];
  }
}

// The fail-closed kill switch: exactly `1` drops the stdio permission route.
test('ORCH_DISABLE_STDIO_PERMISSIONS=1 omits --permission-prompt-tool from spawn argv', async () => {
  const argv = await spawnArgvWithEnv('ORCH_DISABLE_STDIO_PERMISSIONS', '1');
  assert.equal(argv.indexOf('--permission-prompt-tool'), -1,
    `--permission-prompt-tool should be absent when ORCH_DISABLE_STDIO_PERMISSIONS=1; argv was: ${argv.join(' ')}`);
});

test('ORCH_DISABLE_STDIO_PERMISSIONS set to a value other than 1 keeps --permission-prompt-tool stdio', async () => {
  const argv = await spawnArgvWithEnv('ORCH_DISABLE_STDIO_PERMISSIONS', '0');
  const i = argv.indexOf('--permission-prompt-tool');
  assert.ok(i >= 0, `--permission-prompt-tool missing with ORCH_DISABLE_STDIO_PERMISSIONS=0; argv was: ${argv.join(' ')}`);
  assert.equal(argv[i + 1], 'stdio');
});

// A worker has no script URL (it chains cc calls through run_code): an outer
// cc's CONDUCTOR_MCP_URL in the server's own env never reaches it, conductor
// included.
test('a spawned worker\'s env never carries an inherited CONDUCTOR_MCP_URL', async () => {
  await setupWithProject();
  process.env.CONDUCTOR_MCP_URL = 'http://outer.invalid/mcp/planted';
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');
    assert.equal(instances.get(id)._spawnEnv.CONDUCTOR_MCP_URL, undefined);
  } finally {
    delete process.env.CONDUCTOR_MCP_URL;
  }
});

test('a conductor\'s env never carries an inherited CONDUCTOR_MCP_URL', async () => {
  process.env.CONDUCTOR_MCP_URL = 'http://outer.invalid/mcp/planted';
  try {
    await api(baseUrl, 'POST', '/api/projects/.conduct/ensure');
    const r = await api(baseUrl, 'POST', '/api/instances', { project: '.conduct', mode: 'bypassPermissions' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');
    assert.equal(instances.get(id)._spawnEnv.CONDUCTOR_MCP_URL, undefined);
  } finally {
    delete process.env.CONDUCTOR_MCP_URL;
  }
});

// Pins that spawn validates against the two-mode vocabulary: `ask` is not a mode.
test("spawn with mode:'ask' is refused 400", async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'ask' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /invalid mode \(must be plan or bypassPermissions\)/);
});

// Pins that setMode refuses an unknown mode before anything reaches the CLI:
// no set_permission_mode is written and the tracked mode is unchanged.
test("setMode('ask') throws invalid mode, sends nothing and leaves the mode unchanged", async () => {
  await setupWithProject();
  const transcriptPath = `${home}/transcript.log`;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcriptPath;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'plan' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    // The fake CLI appends every stdin line to the transcript, and nothing is
    // written at idle. A valid same-mode switch first puts a known line in it,
    // so "nothing further was written" below is measured against a non-empty
    // baseline rather than an empty file.
    const fsp = (await import('node:fs')).promises;
    const readLines = async () => (await fsp.readFile(transcriptPath, 'utf8'))
      .trim().split('\n').filter(Boolean).map(JSON.parse);
    await inst.setMode('plan');
    const before = await readLines();
    const isModeReq = p => p.type === 'control_request' && p.request?.subtype === 'set_permission_mode';
    assert.equal(before.filter(isModeReq).length, 1, 'precondition: the priming switch reached the CLI');

    await assert.rejects(inst.setMode('ask'), /invalid mode/);
    assert.equal(inst.mode, 'plan', 'the tracked mode is unchanged');

    const after = await readLines();
    assert.equal(after.length, before.length, 'nothing further was written to the CLI');
    assert.equal(after.filter(isModeReq).length, 1, 'no set_permission_mode control_request was written');
  } finally {
    delete process.env.FAKE_CLAUDE_TRANSCRIPT;
  }
});

test('resuming an existing session replays the persisted transcript into the ring buffer', async () => {
  // Write a synthetic session jsonl in the place real claude would, then
  // spawn an instance with resume=<sid> and assert the orchestrator
  // populates its ring buffer with UI events derived from those persisted
  // user/assistant lines (text, thinking, tool_use, tool_result).
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-me' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-me');
    const sid = '11111111-2222-3333-4444-555555555555';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });

    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first user prompt' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm_a1', role: 'assistant', content: [
        { type: 'thinking', thinking: 'reasoning here' },
        { type: 'text', text: 'first assistant reply' },
        { type: 'tool_use', id: 'tu_persisted', name: 'Bash', input: { command: 'ls -la' } },
      ] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu_persisted', content: 'file1.txt\nfile2.txt\n', is_error: false },
      ] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm_a2', role: 'assistant', content: [
        { type: 'text', text: 'two files listed' },
      ] } },
      // Pre-existing metadata that the orchestrator/CLI write
      { type: 'last-prompt', leafUuid: 'a2', sessionId: sid },
      { type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: sid },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      lines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'resume-me', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle');

    const mine = events.filter(e => e.id === id).map(e => e.ev);
    const kinds = mine.map(e => e.kind);

    // History was replayed before status became idle.
    assert.ok(kinds.includes('user_echo'), 'user_echo from first prompt replayed');
    assert.ok(kinds.includes('thinking_delta'), 'thinking_delta replayed');
    assert.ok(kinds.includes('text_delta'), 'text_delta replayed');
    assert.ok(kinds.includes('text_end'), 'text_end replayed');
    assert.ok(kinds.includes('tool_use_start'), 'tool_use_start replayed');
    assert.ok(kinds.includes('tool_use'), 'tool_use replayed');
    assert.ok(kinds.includes('tool_result'), 'tool_result replayed');
    const userEchoes = mine.filter(e => e.kind === 'user_echo').map(e => e.text);
    assert.deepEqual(userEchoes, ['first user prompt']);
    const finalToolUse = mine.find(e => e.kind === 'tool_use');
    assert.deepEqual(finalToolUse.input, { command: 'ls -la' });
    const toolResult = mine.find(e => e.kind === 'tool_result');
    assert.equal(toolResult.toolUseId, 'tu_persisted');

    // A history_replayed marker is emitted so the UI can show a divider.
    const marker = mine.find(e => e.kind === 'system' && e.subtype === 'history_replayed');
    assert.ok(marker, 'history_replayed marker emitted');
    assert.ok(marker.data.count >= 4, `expected ≥4 replayed lines, got ${marker.data.count}`);
    assert.equal(marker.data.sessionId, sid);

    // sessionId on the instance equals the resume sid.
    assert.equal(inst.sessionId, sid);
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

// Build a synthetic session jsonl, resume it into an instance with a small
// ring cap so early turns get evicted below the ring, and return the live
// instance so the test can exercise reconstructActiveTasks against the
// jsonl archive. `lines` is an array of jsonl records (chronological).
async function resumeWithEvictedHistory({ project, sid, lines, ringCap }) {
  const fsp = (await import('node:fs')).promises;
  await api(baseUrl, 'POST', '/api/projects', { name: project });
  const projectPath = path.join(ctx.projectsRoot, project);
  const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
  await fsp.mkdir(sessionDir, { recursive: true });
  await fsp.writeFile(
    path.join(sessionDir, `${sid}.jsonl`),
    lines.map(l => JSON.stringify(l)).join('\n') + '\n',
  );
  const prevCap = process.env.ORCH_EVENT_RING_CAP;
  process.env.ORCH_EVENT_RING_CAP = String(ringCap);
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project, mode: 'bypassPermissions', resume: sid,
    });
    const inst = instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle');
    return inst;
  } finally {
    if (prevCap === undefined) delete process.env.ORCH_EVENT_RING_CAP;
    else process.env.ORCH_EVENT_RING_CAP = prevCap;
  }
}

// jsonl record builders (mirror the shapes the real CLI persists).
const userText = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const asstToolUse = (uuid, msgId, id, name, input) =>
  ({ type: 'assistant', uuid, message: { id: msgId, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const asstText = (uuid, msgId, text) =>
  ({ type: 'assistant', uuid, message: { id: msgId, role: 'assistant', content: [{ type: 'text', text }] } });
const userToolResult = (uuid, toolUseId, content) =>
  ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: false }] } });

test('reconstructActiveTasks recovers an in-flight batch whose TaskCreate was evicted below the ring', async () => {
  // The exact bug (commit 69ed11b): a TaskCreate emitted > ring-cap events ago
  // is gone from the ring, but an in-tail TaskUpdate for it survives. Ring-only
  // reconstruction drops the orphan update; widening to the jsonl archive
  // recovers the create so the panel seed shows the still-active task.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  try {
    const lines = [
      userText('u0', 'start'),
      asstToolUse('a0', 'm0', 'tc', 'TaskCreate', { subject: 'Big batch' }),
      userToolResult('r0', 'tc', 'Task #1 created successfully: Big batch'),
    ];
    for (let k = 1; k <= 12; k++) {
      lines.push(userText(`u${k}`, `filler ${k}`));
      lines.push(asstText(`a${k}`, `m${k}`, `reply ${k}`));
    }
    // Final turn: an in-flight update for the (now-evicted) task. It carries no
    // subject — a recovered subject can only come from the archived create.
    lines.push(userText('uF', 'please update'));
    lines.push(asstToolUse('aF', 'mF', 'tu', 'TaskUpdate', { taskId: '1', status: 'in_progress' }));

    const inst = await resumeWithEvictedHistory({
      project: 'evicted-create', sid: '77777777-8888-9999-aaaa-bbbbbbbbbbbb',
      lines, ringCap: 6,
    });

    // Preconditions: the create really was evicted, the update really survived.
    assert.ok(inst.ring.trimmedBefore > 0, 'eviction happened');
    const ring = inst.ringSnapshot();
    assert.ok(!ring.some(e => e.name === 'TaskCreate'), 'TaskCreate evicted from the ring');
    assert.ok(ring.some(e => e.name === 'TaskUpdate'), 'TaskUpdate retained in the ring');

    const active = await inst.reconstructActiveTasks(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(
      active.map(t => ({ id: t.id, status: t.status, subject: t.subject })),
      [{ id: '1', status: 'in_progress', subject: 'Big batch' }],
      'in-flight task recovered from the archive, subject sourced from the evicted create',
    );
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('reconstructActiveTasks does not resurrect a batch that completed inside the archive', async () => {
  // Widening to the archive must respect completion: a batch whose create AND
  // completing update both sit below the ring yields no active task, even when
  // a trailing (orphan) update for it survives in the tail and triggers the
  // archive read.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  try {
    const lines = [
      userText('u0', 'start'),
      asstToolUse('a0', 'm0', 'tc', 'TaskCreate', { subject: 'Done batch' }),
      userToolResult('r0', 'tc', 'Task #1 created successfully: Done batch'),
      asstToolUse('a0b', 'm0b', 'tu0', 'TaskUpdate', { taskId: '1', status: 'completed' }),
    ];
    for (let k = 1; k <= 12; k++) {
      lines.push(userText(`u${k}`, `filler ${k}`));
      lines.push(asstText(`a${k}`, `m${k}`, `reply ${k}`));
    }
    // Trailing redundant update for the already-completed task — an orphan at
    // the ring level (create evicted) that forces the archive widening.
    lines.push(userText('uF', 'confirm'));
    lines.push(asstToolUse('aF', 'mF', 'tuF', 'TaskUpdate', { taskId: '1', status: 'completed' }));

    const inst = await resumeWithEvictedHistory({
      project: 'evicted-done', sid: '88888888-9999-aaaa-bbbb-cccccccccccc',
      lines, ringCap: 6,
    });

    assert.ok(inst.ring.trimmedBefore > 0, 'eviction happened');
    const ring = inst.ringSnapshot();
    assert.ok(!ring.some(e => e.name === 'TaskCreate'), 'TaskCreate evicted from the ring');

    const active = await inst.reconstructActiveTasks(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(active, [], 'completed batch is not resurrected as active');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('reconstructActiveTasks falls back to the ring-only result when the archive read errors (non-ENOENT)', async () => {
  // Regression: the archive widening awaits a jsonl read that can throw on a
  // real fs error (EACCES/EIO/EISDIR/…). wsHub's subscribe handler wraps the
  // whole snapshot build in try/catch, so a throw here would drop the ENTIRE
  // snapshot frame — worse than the bug the widening fixes. reconstructActiveTasks
  // must swallow the read error and return the ring-only reconstruction.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  const project = 'evicted-archive-error';
  const sid = '99999999-aaaa-bbbb-cccc-dddddddddddd';
  try {
    // Same shape as the recovery test: an in-flight update whose create is
    // evicted, so hadOrphanUpdate is true and the widening path is taken.
    const lines = [
      userText('u0', 'start'),
      asstToolUse('a0', 'm0', 'tc', 'TaskCreate', { subject: 'Big batch' }),
      userToolResult('r0', 'tc', 'Task #1 created successfully: Big batch'),
    ];
    for (let k = 1; k <= 12; k++) {
      lines.push(userText(`u${k}`, `filler ${k}`));
      lines.push(asstText(`a${k}`, `m${k}`, `reply ${k}`));
    }
    lines.push(userText('uF', 'please update'));
    lines.push(asstToolUse('aF', 'mF', 'tu', 'TaskUpdate', { taskId: '1', status: 'in_progress' }));

    const inst = await resumeWithEvictedHistory({ project, sid, lines, ringCap: 6 });

    // Make the archive read fail with EISDIR (non-ENOENT, uid-independent):
    // replace the session jsonl with a directory at the same path.
    const jsonlPath = path.join(
      ctx.claudeProjectsRoot, encodeCwd(path.join(ctx.projectsRoot, project)), `${sid}.jsonl`,
    );
    await fsp.rm(jsonlPath);
    await fsp.mkdir(jsonlPath);

    // Resolves (does not reject) and yields the ring-only reconstruction, which
    // cannot see the evicted create → the orphan update contributes nothing.
    const active = await inst.reconstructActiveTasks(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(active, [], 'ring-only fallback, no throw past the snapshot build');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('two concurrent resumes of one session coalesce to a single instance (no duplicate --resume)', async () => {
  // Regression: on a resume-restart the boot-time manifest restore and the
  // reloaded frontend's anchor auto-resume both call create({resume:<sid>}).
  // The old i.proc-only guard sat AFTER create()'s awaits, so both slipped
  // past and spawned colliding subprocesses → "already attached" exception.
  // The synchronous in-flight guard now coalesces them onto one instance.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-me' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-me');
    const sid = '33333333-4444-5555-6666-777777777777';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }) + '\n',
    );

    // Fire both in the same tick so the second reaches create() before the
    // first has spawned (the exact race the guard closes).
    const [a, b] = await Promise.all([
      instances.create({ project: 'resume-me', mode: 'bypassPermissions', resume: sid }),
      instances.create({ project: 'resume-me', mode: 'bypassPermissions', resume: sid }),
    ]);
    assert.equal(a.id, b.id, 'concurrent resumes returned the same instance');

    const forSid = [...instances.byId.values()].filter(i => i.sessionId === sid);
    assert.equal(forSid.length, 1, 'exactly one instance exists for the session');
    await waitFor(() => instances.get(a.id).status === 'idle');
    // In-flight reservation released once .proc is set (live-guard now covers it).
    assert.equal(instances._resuming.has(sid), false, 'reservation released after settle');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('resuming a session that is already live returns a clean 409, not a crash', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-me' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-me');
    const sid = '44444444-5555-6666-7777-888888888888';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }) + '\n',
    );

    const r1 = await api(baseUrl, 'POST', '/api/instances', {
      project: 'resume-me', mode: 'bypassPermissions', resume: sid,
    });
    assert.equal(r1.status, 201);
    await waitFor(() => instances.get(r1.body.id)?.status === 'idle');

    // Sequential resume while the first is fully live → 409, not the old
    // uncaught "can't be resumed twice" exception.
    const r2 = await api(baseUrl, 'POST', '/api/instances', {
      project: 'resume-me', mode: 'bypassPermissions', resume: sid,
    });
    assert.equal(r2.status, 409);
    assert.match(r2.body.error, /already attached to a running instance/);
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('resume without explicit model passes --model from the session jsonl (preserves Sonnet across server restart)', async () => {
  // Regression: spawning with model=claude-sonnet-4-6, restarting the server,
  // then auto-resuming via the URL anchor used to silently flip the session
  // to the account default (Opus) because the resume call doesn't carry the
  // model and `claude --resume <sid>` falls back to the default. Fix reads
  // the most-recent assistant.message.model from the jsonl on resume and
  // re-passes it via --model — canonicalised to the family's fixed window
  // (Sonnet → 1M via the CLI-native [1m] suffix).
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-model' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-model');
    const sid = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });
    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a1', message: {
        id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'hello' }],
      } },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      lines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const argvPath = `${home}/argv-resume.txt`;
    process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
    try {
      const r = await api(baseUrl, 'POST', '/api/instances', {
        project: 'resume-model', resume: sid,
        // intentionally no `model` — mirrors the auto-resume flow
      });
      const id = r.body.id;
      await waitFor(() => instances.get(id)?.status === 'idle');
      await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
      const argv = (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
      const m = argv.indexOf('--model');
      assert.ok(m >= 0, `--model should be passed on resume; argv was: ${argv.join(' ')}`);
      assert.equal(argv[m + 1], 'claude-sonnet-4-6[1m]');
      assert.equal(instances.get(id).model, 'claude-sonnet-4-6[1m]');
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV_DUMP;
    }
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('resume with explicit model overrides the model recorded in the jsonl', async () => {
  // Caller can still force a different model on resume — the jsonl-derived
  // model is only a fallback when the caller didn't pass one.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-model-override' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-model-override');
    const sid = '88888888-aaaa-bbbb-cccc-dddddddddddd';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });
    const lines = [
      { type: 'assistant', uuid: 'a1', message: {
        id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'x' }],
      } },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      lines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const argvPath = `${home}/argv-override.txt`;
    process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
    try {
      const r = await api(baseUrl, 'POST', '/api/instances', {
        project: 'resume-model-override', resume: sid,
        model: 'claude-haiku-4-5',
      });
      const id = r.body.id;
      await waitFor(() => instances.get(id)?.status === 'idle');
      await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
      const argv = (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
      const m = argv.indexOf('--model');
      assert.equal(argv[m + 1], 'claude-haiku-4-5');
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV_DUMP;
    }
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});


test('resume: AskUserQuestion and ExitPlanMode tool calls from history replay as their structured cards', async () => {
  // Regression: the live parser emits `user_question` (and `plan_request`)
  // alongside the tool_use for AskUserQuestion / ExitPlanMode at
  // content_block_stop time. The replay path only re-emitted
  // tool_use_start + tool_use, so resumed sessions showed those tool
  // calls as plain collapsed tool blocks — no question card, no
  // plan-approval card.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'with-cards' });
    const projectPath = path.join(ctx.projectsRoot, 'with-cards');
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });

    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'plan something then ask me' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm_a1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_q_replay', name: 'AskUserQuestion', input: {
          questions: [{
            question: 'What colour?',
            header: 'Color',
            multiSelect: false,
            options: [{ label: 'Red' }, { label: 'Blue' }],
          }],
        } },
      ] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'Answer to "What colour?": "Red"' } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm_a2', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_plan_replay', name: 'ExitPlanMode', input: {
          plan: '# Plan\n- Step 1\n- Step 2',
        } },
      ] } },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      lines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'with-cards', mode: 'plan', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    const mine = events.filter(e => e.id === id).map(e => e.ev);

    // AskUserQuestion: both the generic tool_use and the structured
    // user_question should be replayed.
    const uq = mine.find(e => e.kind === 'user_question' && e.toolUseId === 'tu_q_replay');
    assert.ok(uq, `user_question for replayed AskUserQuestion missing — kinds: ${mine.map(e=>e.kind).join(',')}`);
    assert.equal(uq.questions[0].question, 'What colour?');
    assert.deepEqual(uq.questions[0].options.map(o => o.label), ['Red', 'Blue']);

    // ExitPlanMode: same — should emit plan_request with the plan text.
    const pr = mine.find(e => e.kind === 'plan_request' && e.toolUseId === 'tu_plan_replay');
    assert.ok(pr, 'plan_request for replayed ExitPlanMode missing');
    assert.match(pr.plan, /Step 1/);
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('resume: an Agent tool_use replays its sub-agent transcript from subagents/agent-<id>.jsonl, tagged with parent_tool_use_id', async () => {
  // Real-CLI shape (validated against session ea7b99b2 + CLI 2.1.143): the
  // parent jsonl contains only the outer Agent tool_use + its tool_result;
  // the user line that holds that tool_result carries a `toolUseResult`
  // envelope with `agentId`. The sub-agent's own assistant/user transcript
  // lives in <sid>/subagents/agent-<agentId>.jsonl with isSidechain:true and
  // parent_tool_use_id:null. Live streams those events over stdout with
  // parent_tool_use_id set (parser tags them, conversation nests them under
  // the Agent block) — replay needs to load + tag them explicitly.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'agent-replay' });
    const projectPath = path.join(ctx.projectsRoot, 'agent-replay');
    const sid = 'cccccccc-1111-2222-3333-444444444444';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });

    const agentToolUseId = 'toolu_agent_outer';
    const agentId = 'af3e0c57b12f03981';

    const parentLines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'investigate the project' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm_a1', role: 'assistant', content: [
        { type: 'tool_use', id: agentToolUseId, name: 'Agent', input: { description: 'Investigate', subagent_type: 'Explore', prompt: 'go look at things' } },
      ] } },
      // The user line that closes the Agent call: tool_result block PLUS
      // the toolUseResult envelope carrying agentId — the link to subagents/.
      {
        type: 'user', uuid: 'u2',
        toolUseResult: { agentId, agentType: 'Explore', status: 'completed' },
        message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: agentToolUseId, content: 'all done', is_error: false },
        ] },
      },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      parentLines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    // Sub-agent file lives at <sid>/subagents/agent-<agentId>.jsonl. Mirror
    // the real shape: isSidechain:true, parent_tool_use_id absent, a few
    // assistant tool_uses interleaved with their user tool_results.
    const subDir = path.join(sessionDir, sid, 'subagents');
    await fsp.mkdir(subDir, { recursive: true });
    const subLines = [
      { type: 'user', isSidechain: true, message: { role: 'user', content: 'go look at things' } },
      { type: 'assistant', isSidechain: true, uuid: 'sa1', message: { id: 'm_sub_1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_sub_bash', name: 'Bash', input: { command: 'ls -la' } },
      ] } },
      { type: 'user', isSidechain: true, message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu_sub_bash', content: 'total 0\n', is_error: false },
      ] } },
      { type: 'assistant', isSidechain: true, uuid: 'sa2', message: { id: 'm_sub_2', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_sub_read', name: 'Read', input: { file_path: '/x' } },
      ] } },
      { type: 'user', isSidechain: true, message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu_sub_read', content: 'file body', is_error: false },
      ] } },
    ];
    await fsp.writeFile(
      path.join(subDir, `agent-${agentId}.jsonl`),
      subLines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'agent-replay', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    const mine = events.filter(e => e.id === id).map(e => e.ev);

    // Outer Agent tool_use must replay at the top level (no parent).
    const outerAgent = mine.find(e => e.kind === 'tool_use' && e.toolUseId === agentToolUseId);
    assert.ok(outerAgent, 'outer Agent tool_use replayed');
    assert.equal(outerAgent.parentToolUseId, null, 'outer Agent tool_use has no parent');
    assert.equal(outerAgent.name, 'Agent');

    // Sub-agent tool_uses must replay and carry parentToolUseId = agentToolUseId
    // so the conversation view nests them under the Agent block.
    const subBash = mine.find(e => e.kind === 'tool_use' && e.toolUseId === 'tu_sub_bash');
    const subRead = mine.find(e => e.kind === 'tool_use' && e.toolUseId === 'tu_sub_read');
    assert.ok(subBash, 'sub-agent Bash tool_use replayed');
    assert.ok(subRead, 'sub-agent Read tool_use replayed');
    assert.equal(subBash.parentToolUseId, agentToolUseId, 'sub Bash carries parentToolUseId');
    assert.equal(subRead.parentToolUseId, agentToolUseId, 'sub Read carries parentToolUseId');

    // Sub-agent tool_results must replay and carry the same parentToolUseId.
    const subResults = mine.filter(e => e.kind === 'tool_result' && (e.toolUseId === 'tu_sub_bash' || e.toolUseId === 'tu_sub_read'));
    assert.equal(subResults.length, 2, 'both sub-agent tool_results replayed');
    for (const r of subResults) {
      assert.equal(r.parentToolUseId, agentToolUseId, `${r.toolUseId} result must be tagged with the Agent's tool_use_id`);
    }

    // Outer Agent's own tool_result must NOT be tagged (it attaches to the
    // outer-level Agent block, not the nested sub-conversation).
    const outerResult = mine.find(e => e.kind === 'tool_result' && e.toolUseId === agentToolUseId);
    assert.ok(outerResult, 'outer Agent tool_result replayed');
    assert.equal(outerResult.parentToolUseId, null, 'outer Agent tool_result has no parent');

    // Ordering: sub-agent events must come BEFORE the outer Agent's
    // tool_result (mirrors the live wire ordering).
    const idxSubBash = mine.indexOf(subBash);
    const idxOuterResult = mine.indexOf(outerResult);
    assert.ok(idxSubBash < idxOuterResult, 'sub-agent events come before the outer Agent tool_result');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('turn_end while a backgrounded Agent task is still running: status stays idle but displayStatus/activeAgentTasks report it as busy, then clears on task_updated', async () => {
  // Reproduces the reported bug: a backgrounded Agent tool_use resolves its
  // tool_result immediately (isAsync:true), so the outer turn reaches
  // `result` (turn_end → status:'idle') while the CLI's own task-tracking
  // (`system/task_started` ... `system/task_updated`) is still open. The raw
  // `status` field must stay the true process lifecycle value (idle) — only
  // the additive `displayStatus`/`activeAgentTasks` summary fields should
  // reflect the still-running background task.
  await setupWithProject();
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_BACKGROUND_TASK;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    // The scenario's `result` event (turn_end) lands before its trailing
    // `task_updated` (both in the same `emit` array, spaced by delay_ms), so
    // `status:'idle' && activeAgentTasks:1` is only true for a ~20ms window.
    // `Instance` emits 'status' synchronously at the exact instant of each
    // transition (_setStatus / task-tracking in src/instances.ts), so
    // awaiting that event — rather than polling live state on an interval —
    // can't straddle or miss the window. Register the listener before
    // prompting so the emit can't fire before we're subscribed.
    const grown = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        instances.off('status', handler);
        reject(new Error('timed out waiting for status:idle + activeAgentTasks:1'));
      }, 10000);
      const handler = (s) => {
        if (s.id === id && s.status === 'idle' && s.activeAgentTasks === 1) {
          clearTimeout(timer);
          instances.off('status', handler);
          resolve(s);
        }
      };
      instances.on('status', handler);
      instances.get(id).prompt('kick off a background agent');
    });

    assert.equal(grown.status, 'idle', 'raw status is the true process lifecycle value');
    assert.equal(grown.activeAgentTasks, 1, 'task_started was tracked');
    assert.equal(grown.displayStatus, 'running', 'displayStatus overlays running while a background task is active');

    // list_sessions / GET /api/instances must carry the same overlay.
    // Issued right off the resolved event (no polling delay in between) to
    // minimize any race against the scenario's trailing task_updated.
    const list = await api(baseUrl, 'GET', '/api/instances');
    const row = list.body.find(i => i.id === id);
    assert.equal(row.status, 'idle');
    assert.equal(row.displayStatus, 'running');

    // The scenario's task_updated (patch.status:"completed") arrives after
    // turn_end — once processed, the overlay clears back to plain idle.
    await waitFor(() => instances.get(id).summary().activeAgentTasks === 0);
    assert.equal(instances.get(id).summary().displayStatus, 'idle', 'displayStatus reverts once the task completes');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('a Bash task (task_type:local_bash) is never tracked: turn_end with it still running reports plain idle', async () => {
  // Reproduces the stuck-"running" bug: the CLI promotes a timed-out
  // foreground Bash to a background task (task_type:'local_bash') and a
  // long-lived command (a started service) never emits a terminal
  // task_updated/task_notification. Counting it would pin
  // displayStatus:'running' and defer the idle wake forever — so its
  // task_started must not enter _activeAgentTasks at all.
  await setupWithProject();
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_BG_BASH_TASK;
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    instances.get(id).prompt('start the service');
    // The scenario ends its turn with the promoted Bash task still open —
    // no terminal task event ever comes (the modeled command never exits).
    await waitFor(() => instances.get(id).status === 'idle' && instances.get(id).lastResponseAt != null);

    const summary = instances.get(id).summary();
    assert.equal(summary.activeAgentTasks, 0, 'local_bash task_started was not tracked');
    assert.equal(summary.displayStatus, 'idle', 'displayStatus stays plain idle');
    assert.equal(instances.get(id).activeAgentTaskCount, 0, 'idle-wake gate sees zero live subagents');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('resuming a session with no jsonl is refused (404), never spawns a doomed --resume', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'nope' });
    const sid = 'deadbeef-0000-0000-0000-000000000000';
    // No jsonl exists for `sid`. The real CLI would exit 1 "No conversation
    // found" and crash-loop; the resume pre-flight refuses it up front instead.
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'nope', mode: 'bypassPermissions', resume: sid,
    });
    assert.equal(r.status, 404, 'a resume id with no resumable conversation is refused');
    assert.match(r.body.error, /no resumable conversation/);
    assert.equal(instances.anyForSession(sid), null, 'no phantom Instance is registered');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('writes last-prompt + permission-mode jsonl markers after each turn (so claude --resume sees the session)', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'r' });
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { persistent: true, project: 'r', mode: 'bypassPermissions' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle');
    inst.prompt('hi');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));
    // give the appendFile a tick to settle
    await waitFor(async () => {
      const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
      const file = path.join(dir, `${inst.backingSessionId}.jsonl`);
      try { const txt = await fsp.readFile(file, 'utf8'); return txt.includes('"type":"last-prompt"'); }
      catch { return false; }
    });
    const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
    const file = path.join(dir, `${inst.backingSessionId}.jsonl`);
    const lines = (await fsp.readFile(file, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    const last = lines.find(l => l.type === 'last-prompt');
    const mode = lines.find(l => l.type === 'permission-mode');
    assert.ok(last, 'last-prompt line was appended');
    // The marker is written INTO the transcript, so it names the backing id.
    assert.equal(last.sessionId, inst.backingSessionId);
    assert.ok(last.leafUuid, 'leafUuid present');
    assert.ok(mode, 'permission-mode line was appended');
    assert.equal(mode.permissionMode, 'bypassPermissions');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('rejects invalid thinking mode', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', thinking: 'wrong' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /thinking/);
});

test('sending a prompt emits exactly one user_echo (no duplicate from --replay)', async () => {
  // Regression: when --replay-user-messages was passed, claude echoed the user
  // message back as a `type:"user"` event on stdout, which the parser turned
  // into a second user_echo on top of the orchestrator's optimistic one.
  // The fix was dropping --replay-user-messages from the spawn args.
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const argvPath = `${home}/argv.txt`;
  process.env.FAKE_CLAUDE_ARGV_DUMP = argvPath;
  try {
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    const id = r.body.id;
    await waitFor(() => instances.get(id).status === 'idle');

    instances.get(id).prompt('hello there');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));

    const echoes = events.filter(e => e.id === id && e.ev.kind === 'user_echo');
    assert.equal(echoes.length, 1, `expected 1 user_echo, got ${echoes.length}`);
    assert.equal(echoes[0].ev.text, 'hello there');

    // And confirm --replay-user-messages is NOT in argv.
    await waitFor(async () => { try { await fsp.stat(argvPath); return true; } catch { return false; } });
    const argv = (await fsp.readFile(argvPath, 'utf8')).split('\n').filter(Boolean);
    assert.ok(!argv.includes('--replay-user-messages'), `--replay-user-messages must not be passed; argv was: ${argv.join(' ')}`);
  } finally {
    delete process.env.FAKE_CLAUDE_ARGV_DUMP;
  }
});

test('resume defaults to bypassPermissions (code) mode; fresh spawn still defaults to plan', async () => {
  // A resume is almost always continuing real work, so plan mode would be
  // the wrong starting point. Fresh spawns keep plan as the safer default.
  //
  // This session is seeded straight onto disk and so has no session-modes
  // record — exactly the shape of every session predating that store, which
  // is never backfilled. It is therefore the no-regression proof that mode
  // inheritance left legacy resumes alone: unrecorded still means
  // DEFAULT_RESUME_MODE. Inheritance itself is covered in
  // tests/resume-mode-inherit.test.mjs.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'resume-default' });
    const projectPath = path.join(ctx.projectsRoot, 'resume-default');
    const sid = '99999999-8888-7777-6666-555555555555';
    const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
    await fsp.mkdir(sessionDir, { recursive: true });
    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm_a1', role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
    ];
    await fsp.writeFile(
      path.join(sessionDir, `${sid}.jsonl`),
      lines.map(l => JSON.stringify(l)).join('\n') + '\n',
    );

    const resumed = await api(baseUrl, 'POST', '/api/instances', {
      project: 'resume-default', resume: sid,
    });
    assert.equal(resumed.status, 201);
    const resumedInst = instances.get(resumed.body.id);
    await waitFor(() => resumedInst.status === 'idle');
    assert.equal(resumedInst.mode, 'bypassPermissions', 'resume default is code mode, not plan');

    const fresh = await api(baseUrl, 'POST', '/api/instances', {
      project: 'resume-default',
    });
    assert.equal(fresh.status, 201);
    const freshInst = instances.get(fresh.body.id);
    await waitFor(() => freshInst.status === 'idle');
    assert.equal(freshInst.mode, 'plan', 'fresh spawn default is still plan mode');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('a spawn that omits persistent is normal, and a mode-less spawn is plan either way', async () => {
  await setupWithProject();
  const r1 = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
  assert.equal(r1.status, 201);
  const inst1 = instances.get(r1.body.id);
  assert.equal(inst1.persistent, false, 'an omitted persistent is a normal session');
  assert.equal(r1.body.persistent, false, 'summary.persistent round-trips through REST');
  assert.equal(inst1.mode, 'plan');

  const r2 = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', persistent: true });
  assert.equal(r2.status, 201);
  const inst2 = instances.get(r2.body.id);
  assert.equal(inst2.persistent, true);
  assert.equal(r2.body.persistent, true);
  assert.equal(inst2.mode, 'plan', 'persistence never picks the mode');
});

test('normal: skips last-prompt / permission-mode metadata writes after a turn', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'tmp' });
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'tmp' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle');
    inst.prompt('hi');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));

    // Wait a tick to let any (unwanted) appendFile settle, then assert nothing was written.
    await new Promise(r => setTimeout(r, 50));
    const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
    const file = path.join(dir, `${inst.backingSessionId}.jsonl`);
    let exists = true;
    try { await fsp.access(file); } catch { exists = false; }
    if (exists) {
      const txt = await fsp.readFile(file, 'utf8');
      assert.equal(txt.includes('"type":"last-prompt"'), false, 'no last-prompt for a normal session');
      assert.equal(txt.includes('"type":"permission-mode"'), false, 'no permission-mode for a normal session');
    }
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('normal: archives session jsonl + removes subagents dir on subprocess exit', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  // Simulate the CLI having written its transcript + a sub-agent dir.
  const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
  const file = path.join(dir, `${inst.backingSessionId}.jsonl`);
  const subDir = path.join(dir, inst.backingSessionId, 'subagents');
  await fsp.mkdir(subDir, { recursive: true });
  await fsp.writeFile(file, '{"type":"user","uuid":"u1"}\n');
  await fsp.writeFile(path.join(subDir, 'agent-x.jsonl'), '{}\n');

  const del = await api(baseUrl, 'DELETE', `/api/instances/${id}`);
  assert.equal(del.status, 200);
  // Wait for _archiveSession to complete — retireSegment is the last write.
  await waitFor(() => isArchived(inst.backingSessionId));
  // .jsonl is retained for resumability — must still be on disk.
  await fsp.access(file);
  // Sub-agent dir is ephemeral and must be cleaned up.
  let subStillThere = true;
  try { await fsp.access(path.join(dir, inst.backingSessionId)); } catch { subStillThere = false; }
  assert.equal(subStillThere, false, 'sub-agent dir for the session was removed');
});

test('normal: instance is auto-removed from byId on subprocess exit (no ghost row)', async () => {
  // The composer's Kill button takes the WS-`kill` path (`inst.kill()`), not
  // DELETE /api/instances/:id. Without auto-removal a normal Instance would
  // sit in byId with status='exited' forever — the sidebar would keep a dim
  // ghost row that the user had to delete by hand.
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  let listChangedSeen = 0;
  const listChangedHandler = () => { listChangedSeen++; };
  instances.on('list_changed', listChangedHandler);
  cleanupListeners.push(() => instances.off('list_changed', listChangedHandler));

  await inst.kill({ graceMs: 50 });
  await waitFor(() => instances.get(id) === undefined);

  assert.equal(instances.get(id), undefined, 'normal instance removed from byId after exit');
  assert.ok(!instances.list().some(s => s.id === id), 'normal instance no longer in list()');
  assert.ok(listChangedSeen >= 1, 'list_changed fired so wsHub can broadcast {t:"instances"}');
});

test('persistent: instance survives in byId after kill (Resume from the sidebar still works)', async () => {
  // Guard the normal-only gate. Persistent sessions need to stay in byId after
  // their subprocess dies so the sidebar's Resume button has something to call
  // `/api/instances/:id/respawn` against.
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions', persistent: true });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  await inst.kill({ graceMs: 50 });
  await waitFor(() => inst.status === 'exited' || inst.status === 'crashed');

  assert.ok(instances.get(id), 'persistent instance stays in byId after exit');
  assert.equal(instances.get(id).persistent, true);
});

test('persisted normal: instance survives in byId after kill (/persist disables the auto-removal)', async () => {
  // After `/api/instances/:id/persist` sets persistent the row moves into the
  // sidebar's Persistent group. Killing it should now behave like any other
  // persistent session — stays in byId so Resume is offered.
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'promo-kill' });
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'promo-kill' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle');
    inst.prompt('hi');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));

    const persist = await api(baseUrl, 'POST', `/api/instances/${id}/persist`);
    assert.equal(persist.status, 200);
    assert.equal(inst.persistent, true);

    await inst.kill({ graceMs: 50 });
    await waitFor(() => inst.status === 'exited' || inst.status === 'crashed');

    assert.ok(instances.get(id), 'persisted-then-killed instance stays in byId');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('persist: sets the persistent flag, writes resume-picker metadata, skips the on-exit archive', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = SCENARIO_RESUME;
  const fsp = (await import('node:fs')).promises;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'promo' });
    const events = collectEvents(instances);
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'promo' });
    const id = r.body.id;
    const inst = instances.get(id);
    await waitFor(() => inst.status === 'idle');
    // Run one turn so the CLI flushes its jsonl to disk — that's the file
    // /persist should keep off the on-exit archive path (jsonl kept but
    // marked archived) by setting persistent first.
    inst.prompt('hi');
    await waitFor(() => events.some(e => e.id === id && e.ev.kind === 'turn_end'));

    const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
    const file = path.join(dir, `${inst.backingSessionId}.jsonl`);

    const persist = await api(baseUrl, 'POST', `/api/instances/${id}/persist`);
    assert.equal(persist.status, 200);
    assert.equal(persist.body.ok, true);
    assert.equal(persist.body.instance.persistent, true, 'summary reflects the flag');
    assert.equal(inst.persistent, true, 'in-memory flag is set too');
    const sid = inst.backingSessionId;
    assert.equal(await isPersistent(sid), true, 'the segment carries persistent in the store');

    // Wait for the metadata append (writeSessionMetadata is fired-and-forgotten
    // inside makePersistent — we awaited it via the request, but the disk
    // write itself is also a microtask away).
    await waitFor(async () => {
      try {
        const txt = await fsp.readFile(file, 'utf8');
        return txt.includes('"type":"last-prompt"');
      } catch { return false; }
    });
    const txt = await fsp.readFile(file, 'utf8');
    assert.ok(txt.includes('"type":"permission-mode"'), 'permission-mode metadata appended after /persist');

    // Kill the instance and assert the session is NOT archived — /persist
    // disabled the on-exit archive.
    await inst.kill({ graceMs: 50 });
    await waitFor(() => inst.status === 'exited' || inst.status === 'crashed');
    await instances.shutdown();
    await fsp.access(file); // throws if missing — must not throw
    assert.equal(await isArchived(sid), false, 'a persisted session is not archived on exit');
  } finally {
    process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

test('persist: 400 when the instance is already persistent', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions', persistent: true });
  const id = r.body.id;
  await waitFor(() => instances.get(id).status === 'idle');
  const persist = await api(baseUrl, 'POST', `/api/instances/${id}/persist`);
  assert.equal(persist.status, 400);
  assert.match(persist.body.error, /already persistent/);
});

test('persist: 404 when the instance id is unknown', async () => {
  await setupWithProject();
  const persist = await api(baseUrl, 'POST', '/api/instances/no-such-id/persist');
  assert.equal(persist.status, 404);
});

test('there is no /promote route: it 404s on a live normal session and leaves it normal', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo' });
  const id = r.body.id;
  await waitFor(() => instances.get(id).status === 'idle');
  const promote = await api(baseUrl, 'POST', `/api/instances/${id}/promote`);
  assert.equal(promote.status, 404);
  assert.equal(instances.get(id).persistent, false);
});

test('persistent: jsonl is left in place on exit', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions', persistent: true });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(inst.cwd));
  const file = path.join(dir, `${inst.backingSessionId}.jsonl`);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(file, '{"type":"user","uuid":"u1"}\n');

  const del = await api(baseUrl, 'DELETE', `/api/instances/${id}`);
  assert.equal(del.status, 200);
  // Give exit handlers a tick; then assert the jsonl is still there.
  await new Promise(r => setTimeout(r, 50));
  await fsp.access(file); // throws if missing
});

test('debug: enabling debug mode writes stdin/stdout/stderr + meta.json under the central-store debug dir', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const r = await api(baseUrl, 'POST', '/api/instances', {
    project: 'demo',
    mode: 'bypassPermissions',
    debug: true,
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.debug, true, 'summary echoes debug=true');
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle' && inst.debugDir);

  // The debug dir lives in the workspace-wide central store:
  // <root>/.code-conductor/projects/demo/debug/<id>/
  const debugDir = inst.debugDir;
  const expectedTail = path.join('.code-conductor', 'projects', 'demo', 'debug', id);
  assert.ok(debugDir.endsWith(expectedTail),
    `debugDir should end with ${expectedTail}, got ${debugDir}`);

  // meta.json captures the spawn shape — useful when sharing debug bundles
  // back to a maintainer who didn't observe the spawn-time options.
  const meta = JSON.parse(await fsp.readFile(path.join(debugDir, 'meta.json'), 'utf8'));
  assert.equal(meta.instanceId, id);
  assert.equal(meta.mode, 'bypassPermissions');
  assert.ok(Array.isArray(meta.cliArgs) && meta.cliArgs.length > 0);

  // Send a prompt so the fake claude produces stdout and we exercise stdin
  // capture too.
  await api(baseUrl, 'POST', `/api/instances/${id}/respawn` /* no-op route presence check */)
    .catch(() => {}); // ignore; we only care about prompt() below
  await inst.prompt('hello debug');
  await waitFor(() => inst.status === 'idle', 5000);

  // stdin contains the JSON-line user message we sent to the CLI.
  const stdinTxt = await fsp.readFile(path.join(debugDir, 'claude-stdin.jsonl'), 'utf8');
  assert.ok(stdinTxt.includes('"hello debug"'), 'stdin log captured the user message');
  assert.ok(stdinTxt.trim().split('\n').every(l => { try { JSON.parse(l); return true; } catch { return false; } }),
    'every stdin line is valid JSON');

  // stdout contains at least one line from the fake CLI's scenario.
  const stdoutTxt = await fsp.readFile(path.join(debugDir, 'claude-stdout.jsonl'), 'utf8');
  assert.ok(stdoutTxt.trim().length > 0, 'stdout log captured at least one line');

  // stderr file exists even when there's no stderr — debug mode opens
  // all three streams unconditionally so the bundle is self-describing.
  await fsp.access(path.join(debugDir, 'claude-stderr.log'));
});

test('debug: omitting the flag leaves debug=false and writes nothing', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  const r = await api(baseUrl, 'POST', '/api/instances', {
    project: 'demo', mode: 'bypassPermissions',
  });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle');
  assert.equal(inst.debug, false);
  assert.equal(inst.debugDir, null);
  // No debug dir created in the central store.
  const projectsRoot = process.env.PROJECTS_ROOT;
  const debugDirGuess = path.join(projectsRoot, '.code-conductor', 'projects', 'demo', 'debug');
  let exists = true;
  try { await fsp.access(debugDirGuess); } catch { exists = false; }
  assert.equal(exists, false, 'debug dir is not created when the flag is omitted');
});

test('debug: debugByDefault setting applies when the spawn call omits debug', async () => {
  await setupWithProject();
  await setDebugByDefault(true);
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'demo', mode: 'bypassPermissions',
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.debug, true, 'debug-by-default applied when debug is omitted');
    const inst = instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.debugDir);
  } finally { await setDebugByDefault(false); }
});

test('debug: an explicit debug:false on the spawn call overrides an ON debugByDefault default', async () => {
  await setupWithProject();
  await setDebugByDefault(true);
  try {
    const r = await api(baseUrl, 'POST', '/api/instances', {
      project: 'demo', mode: 'bypassPermissions', debug: false,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.debug, false, 'explicit debug:false wins over the ON default');
    const inst = instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle');
    assert.equal(inst.debugDir, null);
  } finally { await setDebugByDefault(false); }
});

test('debug: POST /api/instances/:id/debug enables capture on a running instance', async () => {
  await setupWithProject();
  const fsp = (await import('node:fs')).promises;
  // Spawn WITHOUT debug.
  const r = await api(baseUrl, 'POST', '/api/instances', {
    project: 'demo', mode: 'bypassPermissions',
  });
  const id = r.body.id;
  const inst = instances.get(id);
  await waitFor(() => inst.status === 'idle');
  assert.equal(inst.debug, false);

  // Flip debug on at runtime.
  const enable = await api(baseUrl, 'POST', `/api/instances/${id}/debug`);
  assert.equal(enable.status, 200);
  assert.equal(enable.body.ok, true);
  assert.equal(enable.body.alreadyOn, false);
  assert.ok(enable.body.debugDir.endsWith(path.join('.code-conductor', 'projects', 'demo', 'debug', id)));
  assert.equal(inst.debug, true);

  // Future prompts get mirrored even though spawn was non-debug.
  await inst.prompt('after debug enable');
  await waitFor(() => inst.status === 'idle', 5000);
  const stdinTxt = await fsp.readFile(path.join(enable.body.debugDir, 'claude-stdin.jsonl'), 'utf8');
  assert.ok(stdinTxt.includes('"after debug enable"'),
    'lines after the toggle are captured');

  // meta.json shows the spawn argv we cached.
  const meta = JSON.parse(await fsp.readFile(path.join(enable.body.debugDir, 'meta.json'), 'utf8'));
  assert.ok(Array.isArray(meta.cliArgs) && meta.cliArgs.length > 0);

  // Calling it a second time is idempotent.
  const second = await api(baseUrl, 'POST', `/api/instances/${id}/debug`);
  assert.equal(second.status, 200);
  assert.equal(second.body.alreadyOn, true);
});

test('debug: POST /api/instances/:id/debug 404s for unknown instance', async () => {
  await setupWithProject();
  const r = await api(baseUrl, 'POST', '/api/instances/does-not-exist/debug');
  assert.equal(r.status, 404);
});
