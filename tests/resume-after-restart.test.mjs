import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { encodeCwd, orchStoreRoot } from '../src/projects.ts';
import { setTitle, getTitle, isArchived } from '../src/sessionStore.ts';
import { SOFT_INTERRUPT_MARKER } from '../src/parser.ts';
import {
  resumeManifestPath,
  writeResumeManifest,
  readResumeManifest,
  clearResumeManifest,
} from '../src/resumeManifest.ts';
import {
  drainToIdle,
  finishDrain,
  drainToManifest,
  abortDrain,
  restoreFromResumeManifest,
  buildResumeEntries,
  captureResumeFacts,
  buildWorkersResumeText,
  backgroundWorkLostNote,
  RESUME_TEXT,
  RESTART_ABORTED_TEXT,
} from '../src/resumeRestart.ts';
import { ensureConductProject, CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { AUTO_RESUME_TEXT } from '../src/instances.ts';
import { addBackend, addCustomModel, setOnOverageAction } from '../src/appSettings.ts';
import { quiesceHub } from './hubQuiesce.mjs';
import { pidAlive } from './codeModeClient.mjs';
import { gate, heldRun, pidProgram, startRun, wakesOf } from './backgroundRunCase.mjs';
import { getDefaultPlaybookEnforcement, setDefaultPlaybookEnforcement } from '../src/conductorConventions.ts';
import { noteOwner } from './placeUnder.mjs';

const nowSec = () => Math.floor(Date.now() / 1000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASIC = path.join(__dirname, 'fixtures', 'scenario-basic.json');
const NO_TURN = path.join(__dirname, 'fixtures', 'scenario-no-turn.json');
// Drain scenario: the first prompt keeps the instance in 'turn' (empty emit), and
// its control:interrupt turn answers the drain's soft interrupt with a result so
// drainToManifest's wait-without-forcing loop can converge.
const DRAIN = path.join(__dirname, 'fixtures', 'scenario-drain.json');
// A worker whose first turn starts a background Bash job and ends with it still
// running (the job stays listed until a `cc_test_job_exit` control request).
const BG_JOB = path.join(__dirname, 'fixtures', 'scenario-bg-bash-job.json');
// A turn that starts a background subagent (`local_agent`) which never completes.
const BG_AGENT = path.join(__dirname, 'fixtures', 'scenario-bg-task-hang.json');

let ctx, baseUrl, instances, home, projectsRoot, claudeProjectsRoot;

before(async () => {
  ctx = await bootServer({ scenarioPath: BASIC });
  ({ baseUrl, instances } = ctx);
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home, projectsRoot, claudeProjectsRoot } = await freshProjectsRoot());
  ctx.projectsRoot = projectsRoot;
  ctx.claudeProjectsRoot = claudeProjectsRoot;
});
afterEach(async () => {
  await instances.shutdown();
  instances._idleSubscribers?.clear();
  instances._idleHub?._owners.clear();
  // drainToManifest suspends wake delivery for the rest of the process; this
  // file's tests share one manager, so each starts with wakes live again.
  if (instances._idleHub) instances._idleHub._suspended = false;
  await rmrf(home);
});

// --- 1. manifest round-trip ------------------------------------------------

test('resume manifest write/read/clear round-trip + corrupt handling', async () => {
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  // Absent → empty.
  assert.deepEqual(readResumeManifest({ log: { warn() {} } }).instances, []);

  const entries = [{ project: 'p', sessionId: 'sid-1', cwd: '/c', mode: 'plan', group: 'other' }];
  writeResumeManifest(entries);
  await fs.access(resumeManifestPath());
  assert.deepEqual(readResumeManifest().instances, entries);

  // Corrupt → empty + file removed.
  await fs.writeFile(resumeManifestPath(), 'not json{');
  assert.deepEqual(readResumeManifest({ log: { warn() {} } }).instances, []);
  await assert.rejects(() => fs.access(resumeManifestPath()));

  // Empty list is a no-op write.
  writeResumeManifest([]);
  await assert.rejects(() => fs.access(resumeManifestPath()));

  writeResumeManifest(entries);
  clearResumeManifest();
  await assert.rejects(() => fs.access(resumeManifestPath()));
});

// --- 2. shutdownForResumeSync archives nothing -----------------------------

test('shutdownForResumeSync ends subprocesses but archives neither a normal nor a persistent session', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'resumekeep' });
  const normalRes = await api(baseUrl, 'POST', '/api/instances', { project: 'resumekeep' });
  const normalInst = instances.get(normalRes.body.id);
  await waitFor(() => normalInst.status === 'idle' && normalInst.sessionId);
  const persistentRes = await api(baseUrl, 'POST', '/api/instances', { project: 'resumekeep', persistent: true });
  const persistentInst = instances.get(persistentRes.body.id);
  await waitFor(() => persistentInst.status === 'idle' && persistentInst.sessionId);

  const dir = path.join(claudeProjectsRoot, encodeCwd(normalInst.cwd));
  await fs.mkdir(dir, { recursive: true });
  const normalJsonl = path.join(dir, `${normalInst.backingSessionId}.jsonl`);
  const persistentJsonl = path.join(dir, `${persistentInst.backingSessionId}.jsonl`);
  await fs.writeFile(normalJsonl, '{"type":"user","uuid":"u1"}\n');
  await fs.writeFile(persistentJsonl, '{"type":"user","uuid":"u2"}\n');

  instances.shutdownForResumeSync();
  // Wait for the async _handleExit to fire (clears proc) — the
  // carry-over must keep it from archiving the normal session.
  // Poll the real signal instead of a fixed sleep.
  await waitFor(() => normalInst.proc === null && persistentInst.proc === null, { timeout: 20000 });
  await Promise.all([...instances._exitArchives]);

  await fs.access(normalJsonl);
  await fs.access(persistentJsonl);
  assert.equal(await isArchived(normalInst.backingSessionId), false, 'a normal session is carried over, not archived');
  assert.equal(await isArchived(persistentInst.backingSessionId), false);
});

// The resume-restart drain ends every CLI's stdin with the session carried over
// and no kill() — an exit nobody "commanded" in the _killing sense, and exactly
// what every orchestrator restart does. It is not a spontaneous exit: no cause, no
// log line, and no EXITED wake for an owner armed on the session. The wake is
// watched at the hub (deliver), since the owner's own process is ended by the same
// shutdown and could not receive a stub either way.
test('shutdownForResumeSync records no exit cause, logs no spontaneous exit, and fires no EXITED wake', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'resumequiet' });
  const spawnRest = async () => {
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'resumequiet' });
    const inst = instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    return inst;
  };
  const owner = await spawnRest();
  const worker = await spawnRest();
  noteOwner(instances, owner.sessionId, worker.sessionId);
  instances._idleHub.onTurnStart(worker.id);
  assert.equal(instances.hasArmedWake(worker.id), true, 'precondition: the owner is armed on the worker');

  const exitedDeliveries = [];
  const hub = instances._idleHub;
  const realDeliver = hub.deliver.bind(hub);
  hub.deliver = (callerId, targetId, opts) => {
    if (opts?.exited) exitedDeliveries.push(targetId);
    return realDeliver(callerId, targetId, opts);
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  try {
    instances.shutdownForResumeSync();
    await waitFor(() => worker.proc === null && owner.proc === null, { timeout: 20000 });
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); // past any stderr settle
  } finally {
    console.warn = origWarn;
    hub.deliver = realDeliver;
  }
  assert.equal(worker.transition.exitIgnored, true, 'precondition: the drain flag was set');
  assert.equal(worker.status, 'exited', 'precondition: the CLI ended through the exit path');
  assert.equal(instances.exitCauseFor(worker.sessionId), null);
  assert.equal(instances.exitCauseFor(owner.sessionId), null);
  assert.deepEqual(warns.filter(l => l.includes('exited on its own')), []);
  assert.deepEqual(exitedDeliveries, []);
});

// --- 3. drain stop semantics ----------------------------------------------

// REGRESSION (card 2026-0183 Part B). Invariant, run for BOTH model
// configurations: drainToManifest stops a mid-turn session with EXACTLY ONE
// `control_request subtype:interrupt` and writes NOTHING to its stdin — zero lines
// carrying SOFT_INTERRUPT_MARKER, zero user lines beyond the prompt that opened
// the turn — and the drain returns.
//
// The blanket change matters most for a flagged model: the wind-down steer was
// silently swallowed there, and step 3 waits forever without forcing, so the
// orchestrator restart hung indefinitely. Asserting the two configurations agree is
// what keeps the fix uniform. Note the OUTCOME (the drain returns) is vacuous on
// main for the unflagged half — the fake answered the wind-down message, so the
// drain converged either way. The mechanism is what fails there.
// A controlled model carrying the opt-out — deliberately NOT a curated preset,
// so a change to the curated model list cannot break the flagged half below.
const FLAGGED_MODEL = 'cc-test-steer-optout:cloud';

for (const flagged of [false, true]) {
  test(`drainToManifest soft-interrupts a mid-turn session and writes no steer (flagged: ${flagged})`, async () => {
    const transcript = path.join(os.tmpdir(), `cc-drainstop-${randomUUID()}.log`);
    const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
    const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
    process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
    process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
    try {
      await api(baseUrl, 'POST', '/api/projects', { name: 'drainstop' });
      const res = await api(baseUrl, 'POST', '/api/instances', { project: 'drainstop' });
      const inst = instances.get(res.body.id);
      await waitFor(() => inst.status === 'idle' && inst.sessionId);
      if (flagged) {
        await addCustomModel({
          label: 'Steer opt-out (test)', model: FLAGGED_MODEL, backend: 'ollama',
          contextWindow: 256_000, midTurnSteering: false,
        });
        inst.backend = 'ollama';
        inst.model = FLAGGED_MODEL;
        inst._refreshModelCapabilities();
        assert.equal(inst.acceptsMidTurnSteering, false, 'the controlled opt-out row resolved');
      }

      await inst.prompt('go');
      await waitFor(() => inst.status === 'turn');
      // The fake emits its startup `system/init` lazily, on its first stdin line —
      // so it can still be in flight here. Draining before it lands would have the
      // post-abort drain window mistake it for a spurious new turn and fire a
      // SECOND interrupt, which is a harness artifact, not the drain's behaviour.
      await waitFor(() => inst.ring.toArray().some(ev => ev.kind === 'system' && ev.subtype === 'init'));

      // PIN (owner-requested, mirroring the overage stop's soft-tier pin): the
      // drain's stop is the SOFT tier. `interrupt({force:true})` returns before
      // ever setting `interrupting`, so latching that flag off the status stream is
      // the only thing standing between a future force:true "optimisation" and a
      // restart that starts discarding partial work.
      let armedSoft = false;
      const latch = (sm) => { if (sm.interrupting) armedSoft = true; };
      inst.on('status', latch);

      await drainToManifest({ server: null, wss: null, instances,
        log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
      inst.off('status', latch);
      assert.equal(armedSoft, true, 'the drain armed a SOFT interrupt, never a forced abort');

      const lines = (await fs.readFile(transcript, 'utf8'))
        .split('\n').filter(Boolean).map(l => JSON.parse(l));
      const interrupts = lines.filter(
        l => l.type === 'control_request' && l.request?.subtype === 'interrupt');
      const users = lines.filter(l => l.type === 'user' && l.message?.role === 'user');
      assert.equal(interrupts.length, 1, 'exactly one interrupt control_request');
      assert.equal(users.length, 1, 'only the prompt that opened the turn — no wind-down text');
      assert.ok(!JSON.stringify(lines).includes(SOFT_INTERRUPT_MARKER),
        'no marked steer was written to the CLI');
      clearResumeManifest();
    } finally {
      if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
      else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
      if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
      else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
      await fs.rm(transcript, { force: true });
    }
  });
}

// --- 4. conductedSubtreeOf -------------------------------------------------

// Invariant: the subtree list holds every session spawned under the root at any
// depth, and nothing else, each row naming its spawner's sessionId.
test('conductedSubtreeOf lists the whole subtree with each row\'s parent sessionId', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'cwproj' });
  const root = await instances.create({ project: 'cwproj' });
  const unrelated = await instances.create({ project: 'cwproj' });
  await waitFor(() => root.sessionId && unrelated.sessionId);
  const w1 = await instances.create({ project: 'cwproj', callerInstanceId: root.id, conducted: true });
  const w2 = await instances.create({ project: 'cwproj', callerInstanceId: root.id, conducted: true });
  await waitFor(() => w1.sessionId && w2.sessionId);
  const g = await instances.create({ project: 'cwproj', callerInstanceId: w1.id, conducted: true });
  const stray = await instances.create({ project: 'cwproj', callerInstanceId: unrelated.id, conducted: true });
  await waitFor(() => g.sessionId && stray.sessionId);

  const rows = instances.conductedSubtreeOf(root.id);
  const bySid = Object.fromEntries(rows.map(r => [r.sessionId, r]));
  assert.deepEqual(Object.keys(bySid).sort(), [w1.sessionId, w2.sessionId, g.sessionId].sort());
  assert.equal(bySid[w1.sessionId].parentSessionId, root.sessionId);
  assert.equal(bySid[w2.sessionId].parentSessionId, root.sessionId);
  assert.equal(bySid[g.sessionId].parentSessionId, w1.sessionId, 'a grandchild names its own spawner');
  assert.ok(rows.every(r => r.worktreeName === null && r.project === 'cwproj'), 'each row carries project + worktree');
  assert.equal(instances.conductedSubtreeOf('nobody').length, 0);
});

// --- 5+6. boot restore: three-group split + conductor worker injection -----

// Invariant: only top-level entries are resumed; a root with a subtree — a
// conductor or a plain session alike — is told every row with its spawner, and a
// top-level session with none — a conductor included — gets the plain
// RESUME_TEXT.
test('restoreFromResumeManifest resumes top-level sessions only and tells each root its subtree', async () => {
  const transcript = path.join(os.tmpdir(), `cc-restore-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'realproj' });

    const conductorSid = randomUUID();
    const bareConductorSid = randomUUID();
    const otherSid = randomUUID();
    const otherRootSid = randomUUID();
    const otherChildSid = randomUUID();
    const otherGrandSid = randomUUID();
    const workerSid = randomUUID();
    const grandSid = randomUUID();
    const conductCwd = path.join(projectsRoot, '.conduct');
    const otherCwd = path.join(projectsRoot, 'realproj');

    // Materialize resumable jsonls at the cwd-encoded paths loadHistory reads.
    for (const [cwd, sid] of [[conductCwd, conductorSid], [conductCwd, bareConductorSid], [otherCwd, otherSid], [otherCwd, otherRootSid]]) {
      const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    }

    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([
      {
        project: '.conduct', sessionId: conductorSid, cwd: conductCwd,
        mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: null, conducted: false, debug: false, title: null,
        autoApprovePlan: false, group: 'conductor',
        workers: [
          { project: 'realproj', sessionId: workerSid, worktreeName: 'realproj_worktree_zz', parentSessionId: conductorSid },
          { project: 'realproj', sessionId: grandSid, worktreeName: null, parentSessionId: workerSid },
        ],
      },
      {
        project: '.conduct', sessionId: bareConductorSid, cwd: conductCwd,
        mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: null, conducted: false, debug: false, title: null,
        autoApprovePlan: false, group: 'conductor',
      },
      {
        project: 'realproj', sessionId: workerSid, cwd: otherCwd,
        mode: 'plan', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: 'realproj_worktree_zz', conducted: true, debug: false,
        title: null, autoApprovePlan: false, group: 'worker',
      },
      {
        project: 'realproj', sessionId: grandSid, cwd: otherCwd,
        mode: 'plan', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: null, conducted: true, debug: false,
        title: null, autoApprovePlan: false, group: 'worker',
      },
      {
        project: 'realproj', sessionId: otherSid, cwd: otherCwd,
        mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: null, persistent: true, conducted: false, debug: false, title: null,
        autoApprovePlan: false, group: 'other',
      },
      {
        project: 'realproj', sessionId: otherRootSid, cwd: otherCwd,
        mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
        worktreeName: null, persistent: true, conducted: false, debug: false, title: null,
        autoApprovePlan: false, group: 'other',
        workers: [
          { project: 'realproj', sessionId: otherChildSid, worktreeName: null, parentSessionId: otherRootSid },
          { project: 'realproj', sessionId: otherGrandSid, worktreeName: null, parentSessionId: otherChildSid },
        ],
      },
    ]);

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 4, 'both conductors + both others resumed, workers skipped');

    const sids = [...instances.byId.values()].map(i => i.sessionId);
    assert.ok(sids.includes(conductorSid), 'conductor resumed');
    assert.ok(sids.includes(otherSid), 'other resumed');
    assert.ok(!sids.includes(workerSid), 'conducted worker NOT resumed from boot loop');
    assert.ok(!sids.includes(grandSid), 'grandchild worker NOT resumed from boot loop');

    // Manifest consumed.
    await assert.rejects(() => fs.access(resumeManifestPath()));

    // Attributed per session through each one's own ring.
    const echoes = (sid) => instances.liveForSession(sid).ring.toArray()
      .filter(e => e.kind === 'user_echo').map(e => String(e.text ?? ''))
      .filter(t => t.startsWith(RESUME_TEXT.slice(0, 40)));
    await waitFor(() => [conductorSid, bareConductorSid, otherSid, otherRootSid].every(sid => echoes(sid).length === 1));
    const [rootText] = echoes(conductorSid);
    assert.ok(rootText.includes(`sessionId \`${workerSid}\`, worktree \`realproj_worktree_zz\`, spawned by you`),
      'the direct worker, spawned by the root');
    assert.ok(rootText.includes(`sessionId \`${grandSid}\`, (no worktree), spawned by \`${workerSid}\``),
      'the grandchild, naming its own spawner');
    assert.ok(rootText.includes('project `realproj`'), 'each row carries its project');
    assert.deepEqual(echoes(bareConductorSid), [RESUME_TEXT], 'a conductor with no workers gets RESUME_TEXT');
    assert.deepEqual(echoes(otherSid), [RESUME_TEXT], 'a session with no workers gets RESUME_TEXT');
    const [otherRootText] = echoes(otherRootSid);
    assert.notEqual(otherRootText, RESUME_TEXT, 'a plain session with workers does not get RESUME_TEXT');
    assert.ok(otherRootText.includes(`sessionId \`${otherChildSid}\`, (no worktree), spawned by you`),
      'a plain root is told its direct worker');
    assert.ok(otherRootText.includes(`sessionId \`${otherGrandSid}\`, (no worktree), spawned by \`${otherChildSid}\``),
      'and its grandchild, naming the spawner');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
  }
});

test('a manifest carrying the retired playbookEnforcement `off` resurrects at warn', async () => {
  // The migrate-on-read path, end to end. A pending-resume.json written by the
  // build that still had three levels is the ONLY way 'off' can reach this
  // process, and it is consumed once at boot — so it is normalized here rather
  // than by a migration.
  //
  // It must land on `warn`: that session was deliberately running unenforced,
  // and bringing it back enforced would start refusing calls that used to be
  // allowed with nothing announcing it. This is independent of whichever level
  // is currently the shipped default — "a restarted conductor keeps its OWN
  // level, not a default that changed under it" below covers that invariant
  // separately, by making the two values differ on purpose. What this test
  // pins is the migrate-on-read path itself: `off` must not reach an instance
  // field.
  const conductorSid = randomUUID();
  const conductCwd = path.join(projectsRoot, '.conduct');
  const dir = path.join(claudeProjectsRoot, encodeCwd(conductCwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${conductorSid}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  await fs.mkdir(orchStoreRoot(), { recursive: true });
  writeResumeManifest([{
    project: '.conduct', sessionId: conductorSid, cwd: conductCwd,
    mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
    worktreeName: null, conducted: false, debug: false, title: null,
    autoApprovePlan: false, playbookEnforcement: 'off', group: 'conductor',
  }]);

  await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  const inst = [...instances.byId.values()].find(i => i.sessionId === conductorSid);
  assert.ok(inst, 'conductor resumed');
  assert.equal(inst.playbookEnforcement, 'warn',
    "the retired level must normalize to warn, never resurrect as enforced");
});

test('a restarted conductor keeps its OWN level, not a default that changed under it', async () => {
  // Invariant: an explicit create-time playbookEnforcement wins over the
  // persisted Settings default, which is what makes a restart faithful.
  //
  // The two are made to DIFFER by construction — session at `enforce`, persisted
  // default at `warn` — so the assertion discriminates whatever the shipped
  // constant happens to be. Dropping the field from the manifest entry (or
  // re-reading the default on restore) resurrects this conductor unenforced:
  // exactly the silent downgrade the carry exists to prevent, and invisible to
  // any test that lets the two values coincide.
  await ensureConductProject();
  const res = await api(baseUrl, 'POST', '/api/instances', {
    project: CONDUCT_PROJECT_NAME, mode: 'bypassPermissions', playbookEnforcement: 'enforce',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  assert.equal(inst.playbookEnforcement, 'enforce');

  // The default moves AFTER the session was born, the way a user changing the
  // setting mid-life would move it.
  await setDefaultPlaybookEnforcement('warn');
  assert.notEqual(await getDefaultPlaybookEnforcement(), inst.playbookEnforcement,
    'the persisted default must differ from the session level, or this proves nothing');

  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].playbookEnforcement, 'enforce', 'the recorded level rides the manifest');
  await waitFor(() => inst.proc === null, { timeout: 20000 });

  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 1);
  const newInst = [...instances.byId.values()].find(i => i.sessionId === inst.sessionId && i.id !== inst.id);
  assert.ok(newInst, 'conductor restored as a fresh instance');
  assert.equal(newInst.playbookEnforcement, 'enforce',
    'the restored session kept its own level; it did not inherit the changed default');
  clearResumeManifest();
});

test('a restart restore relaunches each session as a resume with cause restore, attributed to the system', async () => {
  // Invariant: the event log's `session` row for a restored session says WHY it
  // came back — Manager.create({launchCause:'restore'}) from
  // restoreFromResumeManifest, announced by Instance.launch.
  await api(baseUrl, 'POST', '/api/projects', { name: 'restorecause' });
  const res = await api(baseUrl, 'POST', '/api/instances', { project: 'restorecause', mode: 'bypassPermissions' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  assert.equal(entries.length, 1);
  await waitFor(() => inst.proc === null, { timeout: 20000 });

  const launched = [];
  const onLaunch = (a) => { if (a.sessionId === inst.sessionId) launched.push(a); };
  instances.on('session_launched', onLaunch);
  try {
    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 1);
  } finally { instances.off('session_launched', onLaunch); }
  assert.deepEqual(launched.map(a => [a.event, a.cause, a.actor]), [['resume', 'restore', { type: 'system' }]]);
  clearResumeManifest();
});

// Invariant: a conducted session is its conductor's to bring back, so once adopted a
// hand-started one is not restored by cc, and its conductor's worker list names it.
test('a cc restart does not bring an adopted hand-started session back', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'adopted' });
  await ensureConductProject();
  const start = async (project) => {
    const res = await api(baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', persistent: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const inst = instances.get(res.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    await seedSessionJsonl(inst.transcriptPlace, inst.backingSessionId);
    return inst;
  };
  const [conductor, adopted, untouched] = [await start(CONDUCT_PROJECT_NAME), await start('adopted'), await start('adopted')];
  assert.equal((await instances.adoptSession(adopted, conductor)).adopted, true);

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  const mine = entries.find((e) => e.sessionId === conductor.sessionId);
  assert.deepEqual(mine.workers.map((w) => w.sessionId), [adopted.sessionId]);
  await waitFor(() => [conductor, adopted, untouched].every((i) => i.proc === null), { timeout: 20000 });
  const before = new Set(instances.byId.keys());
  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 2);
  const back = [...instances.byId.values()].filter((i) => !before.has(i.id)).map((i) => i.sessionId);
  assert.deepEqual(back.sort(), [conductor.sessionId, untouched.sessionId].sort());
  clearResumeManifest();
});

// Invariant: each row names its spawner — "you" for the root itself — and a
// row with no parentSessionId (written by a build that listed direct workers
// only) reads as the root's.
test('buildWorkersResumeText names each row\'s spawner, and a row without one is the root\'s', () => {
  const txt = buildWorkersResumeText('root', [
    { project: 'p1', sessionId: 'aaa', worktreeName: 'wt-1', parentSessionId: 'root' },
    { project: 'p2', sessionId: 'bbb', worktreeName: null, parentSessionId: 'aaa' },
    { project: 'p3', sessionId: 'ccc', worktreeName: null },
  ]);
  assert.ok(txt.includes('project `p1`, sessionId `aaa`, worktree `wt-1`, spawned by you'));
  assert.ok(txt.includes('project `p2`, sessionId `bbb`, (no worktree), spawned by `aaa`'));
  assert.ok(txt.includes('project `p3`, sessionId `ccc`, (no worktree), spawned by you'));
});

// Invariant: a row spawned by a listed `.conduct` row (a section lead) names it as
// the spawner, and the notice tells the conductor to pass it its rows; a row
// spawned by a listed non-`.conduct` row reads as the conductor's own to resume.
test('buildWorkersResumeText: a section lead is named as spawner; a non-.conduct spawner is a worker to resume yourself', () => {
  const txt = buildWorkersResumeText('root', [
    { project: '.conduct', sessionId: 'lead', worktreeName: null, parentSessionId: 'root' },
    { project: 'p1', sessionId: 'w1', worktreeName: null, parentSessionId: 'lead' },
    { project: 'p2', sessionId: 'w2', worktreeName: null, parentSessionId: 'root' },
    { project: 'p3', sessionId: 'w3', worktreeName: null, parentSessionId: 'w2' },
  ]);
  assert.ok(txt.includes('project `p1`, sessionId `w1`, (no worktree), spawned by `lead`\n'), txt);
  assert.ok(txt.includes('project `p3`, sessionId `w3`, (no worktree), spawned by `w2` (a worker — resume it yourself)'), txt);
  assert.ok(txt.includes('tell each section lead'), txt);
});

// --- 7. drain: mid-turn instance wound down to idle, written to manifest ----

test('drainToManifest winds a mid-turn instance down to idle and writes it to the manifest', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'drainproj' });
    const res = await api(baseUrl, 'POST', '/api/instances', { project: 'drainproj' });
    const inst = instances.get(res.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    const sid = inst.sessionId;
    await inst.prompt('go');
    await waitFor(() => inst.status === 'turn');

    // Pass null server/wss so the test server stays bindable for close().
    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });

    assert.equal(entries.length, 1);
    assert.equal(entries[0].sessionId, sid);
    assert.equal(entries[0].group, 'other');
    await fs.access(resumeManifestPath());
    assert.equal(readResumeManifest().instances[0].sessionId, sid);
    // inst.proc is cleared by the async _handleExit ('exit' event), which can't
    // run until the event loop turns after the sync shutdownForResumeSync()
    // returns. Wait on that real signal rather than asserting synchronously.
    await waitFor(() => inst.proc === null, { timeout: 20000 });
    clearResumeManifest();
  } finally {
    if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

// --- 8. manifest excludes non-live (exited) instances ----------------------

// --- 9. wasBusy captured correctly at drain time ---------------------------

test('drainToManifest sets wasBusy:true for mid-turn and wasBusy:false for idle', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'busycheck' });

    // Idle instance.
    const idleRes = await api(baseUrl, 'POST', '/api/instances', { project: 'busycheck' });
    const idleInst = instances.get(idleRes.body.id);
    await waitFor(() => idleInst.status === 'idle' && idleInst.sessionId);

    // Busy instance — drive into a turn with the no-turn scenario.
    const busyRes = await api(baseUrl, 'POST', '/api/instances', { project: 'busycheck' });
    const busyInst = instances.get(busyRes.body.id);
    await waitFor(() => busyInst.status === 'idle' && busyInst.sessionId);
    await busyInst.prompt('go');
    await waitFor(() => busyInst.status === 'turn');

    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const byId = Object.fromEntries(entries.map(e => [e.sessionId, e]));

    assert.equal(byId[idleInst.sessionId].wasBusy, false, 'idle session → wasBusy:false');
    assert.equal(byId[busyInst.sessionId].wasBusy, true,  'busy session → wasBusy:true');
    clearResumeManifest();
  } finally {
    if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

// Invariant: a top-level conductor carries its spawn subtree into the manifest
// (a section lead spawned under it included); a worker entry carries none.
// Invariant (same drain): once the drain begins no wake reaches any session — a
// worker the drain winds down does not wake its idle owner, whose own owner's
// wake is held on it.
test('drainToManifest carries a conductor\'s subtree and delivers no wake while draining', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'treeproj' });
    await api(baseUrl, 'POST', '/api/projects/.conduct/ensure');
    const P = await instances.create({ project: '.conduct' });
    await waitFor(() => P.sessionId);
    // C is a section lead: a conducted `.conduct` session.
    const C = await instances.create({ project: '.conduct', callerInstanceId: P.id, conducted: true });
    await waitFor(() => C.sessionId);
    const G = await instances.create({ project: 'treeproj', callerInstanceId: C.id, conducted: true });
    await waitFor(() => [P, C, G].every(i => i.status === 'idle' && i.sessionId));

    // C has ended a turn holding P's wake while G is mid-turn on C's dispatch.
    const hub = instances._idleHub;
    assert.equal(hub._suspended, false, 'premise: wakes are live before the drain');
    hub.onTurnStart(C.id);
    await G.prompt('go');
    await waitFor(() => G.status === 'turn');
    await waitFor(() => G.ring.toArray().some(ev => ev.kind === 'system' && ev.subtype === 'init'));
    instances.emit('event', { id: C.id, ev: { kind: 'turn_end', isError: false, stopReason: 'end_turn' } });
    assert.equal(hub.subscribers.get(C.id)?.has(P.id), true, 'premise: P held on C');
    assert.equal(hub.subscribers.get(G.id)?.has(C.id), true, 'premise: C armed on G');

    // A stub is built synchronously in the delivery microtask, before any I/O,
    // so this records every wake the hub tries to send.
    const built = [];
    const fold = hub._buildFoldedStub.bind(hub), plain = hub._plainStub.bind(hub);
    hub._buildFoldedStub = (sid, ...a) => { built.push(sid); return fold(sid, ...a); };
    hub._plainStub = (sid, ...a) => { built.push(sid); return plain(sid, ...a); };
    const echoesBefore = (i) => i.ring.toArray().filter(e => e.kind === 'user_echo').length;
    const before = [P, C].map(echoesBefore);

    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(hub.subscribers.get(G.id)?.has(C.id) ?? false, false,
      'premise: G\'s wound-down turn ended and consumed C\'s wake');
    assert.deepEqual(built, [], 'no wake was built during the drain');
    assert.deepEqual([P, C].map(echoesBefore), before, 'no prompt reached P or C');

    const bySid = Object.fromEntries(entries.map(e => [e.sessionId, e]));
    assert.equal(bySid[P.sessionId].group, 'conductor', 'premise: P is a conductor');
    assert.deepEqual(bySid[P.sessionId].workers.map(w => [w.sessionId, w.parentSessionId]).sort(),
      [[C.sessionId, P.sessionId], [G.sessionId, C.sessionId]].sort());
    assert.equal(bySid[C.sessionId].workers, undefined, 'a worker entry lists nothing');
    clearResumeManifest();
  } finally {
    if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

// Invariant: a hand-spawned top-level session (group `other`) carries no subtree
// into the manifest, so its restart notice is the plain resume note; the workers
// it spawned are not listed.
test('drainToManifest lists no workers for a hand-spawned top-level session', async () => {
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'handproj' });
    const H = await instances.create({ project: 'handproj' });
    await waitFor(() => H.sessionId);
    const W = await instances.create({ project: 'handproj', callerInstanceId: H.id, conducted: true });
    await waitFor(() => [H, W].every(i => i.status === 'idle' && i.sessionId));

    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const bySid = Object.fromEntries(entries.map(e => [e.sessionId, e]));
    assert.equal(bySid[H.sessionId].group, 'other', 'premise: H is not a conductor');
    assert.equal(bySid[H.sessionId].workers, undefined, 'a hand-spawned session lists no workers');
    clearResumeManifest();
  } finally {
    if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
  }
});

// --- 10. idle sessions resurrected silently, busy sessions re-prompted -----

test('restoreFromResumeManifest prompts busy sessions but not idle sessions', async () => {
  const transcript = path.join(os.tmpdir(), `cc-wasBusy-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'busygate' });
    const busySid = randomUUID();
    const idleSid = randomUUID();
    const cwd = path.join(projectsRoot, 'busygate');

    for (const sid of [busySid, idleSid]) {
      const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    }

    const baseEntry = { project: 'busygate', cwd, mode: 'plan', effort: 'high', thinking: 'adaptive', model: null, worktreeName: null, persistent: true, conducted: false, debug: false, title: null, autoApprovePlan: false, group: 'other' };
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([
      { ...baseEntry, sessionId: busySid, wasBusy: true  },
      { ...baseEntry, sessionId: idleSid, wasBusy: false },
    ]);

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 2, 'both sessions restored');

    // RESUME_TEXT carries no session id (neither do stdin lines), so a transcript
    // count alone proves a COUNT, not a TARGET. Attribute the re-prompt to the
    // busy session directly: its own ring must carry it as a user echo.
    const SNIPPET = RESUME_TEXT.slice(0, 40);
    const echoesWithSnippet = (inst) => inst.ring.toArray()
      .filter(e => e.kind === 'user_echo' && String(e.text ?? '').includes(SNIPPET));
    const busyInst = instances.liveForSession(busySid);
    const idleInst = instances.liveForSession(idleSid);
    assert.ok(busyInst && idleInst, 'both restored instances are live');

    await waitFor(() => echoesWithSnippet(busyInst).length === 1, 5000);

    // Give a short extra window to catch any spurious prompt to the idle session.
    await new Promise(r => setTimeout(r, 300));

    assert.equal(echoesWithSnippet(busyInst).length, 1,
      'exactly one resume prompt on the BUSY session');
    assert.equal(echoesWithSnippet(idleInst).length, 0,
      'the IDLE session was resurrected silently — no resume prompt');

    // Wire-level cross-check over the SHARED fake-claude stdin transcript (both
    // restored sessions append to one file): exactly one delivered prompt line.
    const dump = await fs.readFile(transcript, 'utf8');
    const promptCount = (dump.match(new RegExp(SNIPPET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
    assert.equal(promptCount, 1, 'exactly one resume prompt sent on the wire overall');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
  }
});

// --- 8. manifest excludes non-live (exited) instances ----------------------

test('drainToManifest excludes exited instances still retained in byId', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'liveonly' });
  const deadRes = await api(baseUrl, 'POST', '/api/instances', { project: 'liveonly', persistent: true });
  const dead = instances.get(deadRes.body.id);
  await waitFor(() => dead.status === 'idle' && dead.sessionId);
  const liveRes = await api(baseUrl, 'POST', '/api/instances', { project: 'liveonly' });
  const live = instances.get(liveRes.body.id);
  await waitFor(() => live.status === 'idle' && live.sessionId);

  // Kill one (persistent) instance: proc becomes null but it stays in byId.
  await dead.kill({ graceMs: 50 });
  assert.equal(dead.proc, null);
  assert.ok(instances.byId.has(dead.id), 'exited persistent instance retained in byId');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  const sids = entries.map(e => e.sessionId);
  assert.ok(sids.includes(live.sessionId), 'live instance included');
  assert.ok(!sids.includes(dead.sessionId), 'exited instance excluded');
  clearResumeManifest();
});

// --- 11b. the manifest round trip across a ROTATION (card 2026-0126) ---------

test('the restart manifest carries the PUBLIC id, so a rotated session resumes its CURRENT segment', async () => {
  // drainToManifest writes `summary().sessionId` — the public id — and
  // restoreFromResumeManifest feeds it straight back into create({resume}). That
  // has no resolution of its own, so the whole round trip rests on _doCreate
  // resolving the public id to `current`. If it resolved to the FIRST segment
  // instead, every restart after a renewal or prune would silently resurrect the
  // pre-rotation transcript — so prove it rather than infer it.
  await api(baseUrl, 'POST', '/api/projects', { name: 'rot-restart' });
  const res = await api(baseUrl, 'POST', '/api/instances', { project: 'rot-restart', mode: 'bypassPermissions' });
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  const publicId = inst.sessionId;
  const firstBacking = inst.backingSessionId;

  // Rotate through the real store API, then move the in-memory field the way the
  // system/init handler does. (Driving a live `/clear` needs the renew fixture; the
  // round trip under test is indifferent to which mechanism rotated it.)
  const rotated = 'b0000000-0000-4000-8000-00000000beef';
  const { recordRotation, resolveBacking } = await import('../src/sessionLineage.ts');
  await recordRotation(publicId, rotated, 'renew');
  inst.backingSessionId = rotated;
  inst._segments.push(rotated);
  assert.equal(await resolveBacking(publicId), rotated);

  // BOTH transcripts exist, with distinguishable content: a resume onto the wrong
  // segment would find a perfectly valid file, which is the silent failure a
  // mere existence check would miss.
  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  const line = (uuid, text) => JSON.stringify({
    type: 'user', uuid, message: { role: 'user', content: text },
  }) + '\n';
  await fs.writeFile(path.join(dir, `${firstBacking}.jsonl`), line('old-1', 'PRE-ROTATION'));
  await fs.writeFile(path.join(dir, `${rotated}.jsonl`), line('new-1', 'POST-ROTATION'));

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, publicId, 'the manifest records the PUBLIC id, not the backing one');
  await waitFor(() => inst.proc === null, { timeout: 20000 });

  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 1, 'one session restored');
  const newInst = [...instances.byId.values()].find(i => i.sessionId === publicId && i.id !== inst.id);
  assert.ok(newInst, 'restored as a fresh instance under the same public id');
  await waitFor(() => newInst.status === 'idle');

  assert.equal(newInst.backingSessionId, rotated, 'resumed the CURRENT segment');
  // The WHOLE chain is rehydrated, not just `current`. _segments is never
  // persisted — the lineage store is the durable copy and _doCreateResolved's
  // segmentsFor() is the rehydration point — and it is the entire candidate
  // universe for resolveSessionRef (D4 keeps that synchronous by staying
  // in-memory). Without the rebuild a restored session answers to its public id
  // and its current backing id but to NO older segment, so a conductor, wiki page
  // or kanban card naming a pre-rotation id gets SESSION_NOT_LIVE instead of the
  // live worker, and segmentCount under-reports. Asserted on the RESTORED
  // instance: the `_segments.push` above is fixture setup on the pre-drain one,
  // and reading that back would prove nothing about the restore.
  assert.deepEqual(newInst._segments, [firstBacking, rotated],
    'the restored instance carries its full segment chain, oldest first');
  assert.deepEqual(instances.resolveSessionRef(firstBacking), { sessionId: publicId },
    'so the pre-rotation id still resolves to the live session after a restart');
  assert.equal(instances.liveForSession(firstBacking)?.id, newInst.id,
    'and reaches the restored instance, not SESSION_NOT_LIVE');
  assert.equal(newInst.summary().segmentCount, 2, 'and segmentCount reports the real chain length');
  const at = newInst._spawnArgv.indexOf('--resume');
  assert.ok(at > 0, `--resume must be in the argv: ${JSON.stringify(newInst._spawnArgv)}`);
  assert.equal(newInst._spawnArgv[at + 1], rotated, 'and the argv names it');
  const echoes = newInst.ringSnapshot().filter(ev => ev.kind === 'user_echo').map(ev => ev.text);
  assert.ok(echoes.some(t => t.includes('POST-ROTATION')), `replayed the post-rotation transcript: ${JSON.stringify(echoes)}`);
  assert.ok(!echoes.some(t => t.includes('PRE-ROTATION')), `must NOT replay the pre-rotation one: ${JSON.stringify(echoes)}`);
  clearResumeManifest();
});

// --- 12. firstPrompt round-trips through manifest (normal session title) ---

test('drainToManifest captures firstPrompt; restoreFromResumeManifest restores it on a normal session', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'fp-roundtrip' });
  const res = await api(baseUrl, 'POST', '/api/instances', { project: 'fp-roundtrip' });
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  // Sending a prompt caches firstPrompt on the instance.
  await inst.prompt('my first test prompt');
  await waitFor(() => inst.status === 'idle');
  assert.equal(inst.firstPrompt, 'my first test prompt', 'firstPrompt set in memory after prompt');

  // Materialize a jsonl so --resume can find the session on restore.
  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  assert.equal(entries.length, 1, 'one entry in manifest');
  assert.equal(entries[0].firstPrompt, 'my first test prompt', 'firstPrompt persisted to manifest');
  assert.equal(entries[0].persistent, false, 'a normal session is recorded normal in the manifest');

  // Wait for the process to die after shutdownForResumeSync.
  await waitFor(() => inst.proc === null, { timeout: 20000 });

  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 1, 'one session restored');

  // The restored instance is a fresh object (new id) with the same sessionId.
  const newInst = [...instances.byId.values()].find(i => i.sessionId === inst.sessionId && i.id !== inst.id);
  assert.ok(newInst, 'new instance created for the restored normal session');
  assert.equal(newInst.firstPrompt, 'my first test prompt', 'firstPrompt restored on new instance');
  assert.equal(newInst.persistent, false, 'restored as a normal session');
  clearResumeManifest();
});

test('the drained manifest carries persistent, and restore brings a persistent and a normal session back as themselves', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'kind-roundtrip' });
  const spawned = {};
  for (const persistent of [true, false]) {
    const res = await api(baseUrl, 'POST', '/api/instances', { project: 'kind-roundtrip', persistent });
    const inst = instances.get(res.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    spawned[persistent] = inst;
  }

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  for (const persistent of [true, false]) {
    const entry = entries.find(e => e.sessionId === spawned[persistent].sessionId);
    assert.equal(entry.persistent, persistent, 'the manifest entry carries the session\'s kind');
    assert.equal('temp' in entry, false);
  }
  await waitFor(() => spawned[true].proc === null && spawned[false].proc === null, { timeout: 20000 });

  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 2);
  for (const persistent of [true, false]) {
    const old = spawned[persistent];
    const back = [...instances.byId.values()].find(i => i.sessionId === old.sessionId && i.id !== old.id);
    assert.ok(back, 'restored');
    assert.equal(back.persistent, persistent, `a ${persistent ? 'persistent' : 'normal'} session comes back as itself`);
  }
  clearResumeManifest();
});

test('drainToManifest captures a custom title; restoreFromResumeManifest restores it', async () => {
  // Pins: the restart manifest carries summary().title and restore re-applies it
  // via inst.setTitle. The stored title is cleared before restore, so
  // _hydrateTitle has nothing to find and the manifest is the only source.
  await api(baseUrl, 'POST', '/api/projects', { name: 'title-roundtrip' });
  const res = await api(baseUrl, 'POST', '/api/instances', { project: 'title-roundtrip' });
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  await setTitle(inst.sessionId, 'Restart survivor');
  inst.setTitle('Restart survivor');

  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  assert.equal(entries.length, 1, 'one entry in manifest');
  assert.equal(entries[0].title, 'Restart survivor', 'title persisted to manifest');

  await waitFor(() => inst.proc === null, { timeout: 20000 });
  await setTitle(inst.sessionId, '');
  assert.equal(await getTitle(inst.sessionId), null, 'the stored title is cleared before restore');

  const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
  assert.equal(restored, 1, 'one session restored');
  const newInst = [...instances.byId.values()].find(i => i.sessionId === inst.sessionId && i.id !== inst.id);
  assert.ok(newInst, 'new instance created for the restored session');
  assert.equal(newInst.title, 'Restart survivor', 'title restored on new instance from the manifest');
  clearResumeManifest();
});

// --- 11. a parked (idle, waiting-on-worker) conductor is treated as busy ----
// The regression fix: an idle conductor that ended its turn and is parked on an
// OUTGOING idle wake (waiting on a worker) has durable re-conduct work,
// so it must be wasBusy:true → re-prompted on boot. An idle conductor with NO
// subscription stays wasBusy:false → resurrected silently. The shutdown stop stays
// mid-turn-only regardless.

test('drainToManifest: idle conductor parked on a subscription is wasBusy:true; idle-no-sub stays silent; the stop is mid-turn-only', async () => {
  const transcript = path.join(os.tmpdir(), `cc-parked-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  const prevScenario = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  process.env.FAKE_CLAUDE_SCENARIO = DRAIN;
  try {
    await ensureConductProject();
    await api(baseUrl, 'POST', '/api/projects', { name: 'workproj' });

    // Three conductors in .conduct + two workers `parked` owns (spawn-side
    // ownership, via callerInstanceId).
    const midTurn   = await instances.create({ project: CONDUCT_PROJECT_NAME });
    const parked    = await instances.create({ project: CONDUCT_PROJECT_NAME });
    const idleNoSub = await instances.create({ project: CONDUCT_PROJECT_NAME });
    const worker    = await instances.create({ project: 'workproj', callerInstanceId: parked.id, conducted: true });
    const idleWorker = await instances.create({ project: 'workproj', callerInstanceId: parked.id, conducted: true });
    const all = [midTurn, parked, idleNoSub, worker, idleWorker];
    await waitFor(() => all.every(i => i.sessionId));
    await waitFor(() => all.every(i => i.status === 'idle'));

    // Nothing is armed yet: OWNING a worker is not waiting on one. `parked` owns
    // two idle workers and is still not an idle caller.
    assert.equal(instances.isIdleCaller(parked.id), false,
      'owning only IDLE workers is not waiting on one');

    // Drive `worker` into a turn. That turn start is what arms `parked`'s wake —
    // the whole point of the ownership model — so isIdleCaller(parked) is true
    // while `parked` itself stays idle. `idleWorker` never enters a turn.
    await worker.prompt('go');
    await waitFor(() => worker.status === 'turn');
    await waitFor(() => worker.ring.toArray().some(ev => ev.kind === 'system' && ev.subtype === 'init'));
    assert.equal(instances.isIdleCaller(parked.id), true, 'parked conductor is an idle caller');
    assert.equal(instances.isIdleCaller(idleNoSub.id), false, 'idle-no-sub conductor is not a caller');

    // Drive only `midTurn` into a turn (DRAIN scenario keeps it open until stopped).
    await midTurn.prompt('go');
    await waitFor(() => midTurn.status === 'turn');
    // Let the fake's lazily-emitted startup `system/init` land before draining, or
    // the post-abort drain window mistakes it for a spurious new turn and fires a
    // second interrupt (a harness artifact — see the drain-stop tests above).
    await waitFor(() => midTurn.ring.toArray().some(ev => ev.kind === 'system' && ev.subtype === 'init'));

    // Capture the stop via the status event: drainToManifest's step 2 calls
    // interrupt() which sets interrupting=true and emits 'status'. Step 3 then waits
    // for the instance to go idle (the DRAIN scenario's control:interrupt turn
    // answers with a result), which transitions status away from 'turn' and resets
    // interrupting=false via _setStatus(). We must capture the flag before that reset.
    let midTurnStopped = false;
    const captureStop = (s) => { if (s.interrupting) midTurnStopped = true; };
    midTurn.on('status', captureStop);
    let workerStopped = false;
    const captureWorkerStop = (s) => { if (s.interrupting) workerStopped = true; };
    worker.on('status', captureWorkerStop);

    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    midTurn.off('status', captureStop);
    worker.off('status', captureWorkerStop);
    const byId = Object.fromEntries(entries.map(e => [e.sessionId, e]));

    // wasBusy (the predicate Edit 1 widened): mid-turn OR parked ⇒ true.
    assert.equal(byId[midTurn.sessionId].wasBusy,   true,  'mid-turn conductor → wasBusy:true');
    assert.equal(byId[parked.sessionId].wasBusy,    true,  'idle conductor parked on a subscription → wasBusy:true');
    assert.equal(byId[idleNoSub.sessionId].wasBusy, false, 'idle conductor with no subscription → wasBusy:false (silent)');
    assert.equal(byId[worker.sessionId].wasBusy,    true,  'the mid-turn worker → wasBusy:true');
    // Regression: an OWNED but idle worker stays silent — spawn ownership alone is
    // not pending work on either end.
    assert.equal(byId[idleWorker.sessionId].wasBusy, false, 'owned idle worker → wasBusy:false');

    // Shutdown side (Bug 1, unchanged): the stop fires ONLY for what is mid-turn.
    assert.equal(midTurnStopped,         true,  'mid-turn conductor stopped');
    assert.equal(workerStopped,          true,  'mid-turn worker stopped');
    assert.equal(parked.interrupting,    false, 'idle parked conductor NOT stopped');
    assert.equal(idleNoSub.interrupting, false, 'idle conductor NOT stopped');
    assert.equal(idleWorker.interrupting, false, 'idle worker NOT stopped');

    // …and exactly two aborts reached a CLI (the two mid-turn ones). All five
    // sessions share this transcript, so a stop leaking to an idle session shows
    // up here.
    const dump = (await fs.readFile(transcript, 'utf8'))
      .split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(
      dump.filter(l => l.type === 'control_request' && l.request?.subtype === 'interrupt').length,
      2, 'two interrupts total — to the mid-turn conductor and the mid-turn worker only');

    clearResumeManifest();
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    if (prevScenario === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prevScenario;
    await fs.rm(transcript, { force: true });
  }
});

// --- 12. background work dies with the restart -------------------------------
// A worker that ends its turn with a background job still running wakes its owner
// (a job does not hold the wake), so the owner reads idle with nothing armed. The
// restart kills the job, so the top-level session above it must still be prompted
// and told — and a conducted session never is.

// Spawn under BG_JOB. The fake reads the scenario at spawn, so the env is
// restored as soon as the session is up.
async function createWithScenario(scenario, opts) {
  const prev = process.env.FAKE_CLAUDE_SCENARIO;
  process.env.FAKE_CLAUDE_SCENARIO = scenario;
  try {
    const inst = await instances.create(opts);
    await waitFor(() => inst.sessionId);
    return inst;
  } finally {
    if (prev === undefined) delete process.env.FAKE_CLAUDE_SCENARIO;
    else process.env.FAKE_CLAUDE_SCENARIO = prev;
  }
}

// Run the worker's job-starting turn; its turn start arms the owner by spawn
// ownership, and its turn end wakes it.
async function startBackgroundJob(w) {
  await w.prompt('go');
  await waitFor(() => w.status === 'idle' && w.backgroundJobs.length === 1);
}

const userEchoes = (inst) => inst.ring.toArray().filter(e => e.kind === 'user_echo');

test('drainToManifest: an idle conductor whose worker holds a live background job is wasBusy:true and lists the job\'s session; an idle conductor with only idle workers stays silent', async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'bgproj' });

  const T = await instances.create({ project: CONDUCT_PROJECT_NAME });
  const U = await instances.create({ project: CONDUCT_PROJECT_NAME });
  await waitFor(() => T.sessionId && U.sessionId);
  const W = await createWithScenario(BG_JOB, { project: 'bgproj', callerInstanceId: T.id, conducted: true });
  const V = await instances.create({ project: 'bgproj', callerInstanceId: U.id, conducted: true });
  await waitFor(() => V.sessionId);

  await startBackgroundJob(W);
  // The wake was delivered (a job does not hold it): T took its turn and is idle
  // with nothing armed.
  await waitFor(() => userEchoes(T).length >= 1);
  await waitFor(() => [T, U, W, V].every(i => i.status === 'idle') && !instances.isIdleCaller(T.id));
  assert.equal(instances.isIdleCaller(T.id), false, 'premise: T waits on no wake');
  assert.equal(instances.list().find(r => r.id === T.id)?.waitingOnJob, true, 'premise: T waits on its worker\'s job');
  assert.equal(W.backgroundJobs.length, 1, 'premise: W holds one job');
  assert.equal(instances.isIdleCaller(U.id), false, 'premise: U owns only an idle worker');

  try {
    const entries = await drainToManifest({ instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const byId = Object.fromEntries(entries.map(e => [e.sessionId, e]));
    assert.equal(byId[T.sessionId].wasBusy, true, 'the job dies with the restart, so T has work in flight');
    assert.deepEqual(byId[T.sessionId].backgroundWorkLost, [W.sessionId], 'T is told whose job died');
    assert.equal(byId[U.sessionId].wasBusy, false, 'an idle conductor owning only idle workers stays silent');
    assert.equal('backgroundWorkLost' in byId[U.sessionId], false, 'and carries no lost-work list');
  } finally {
    clearResumeManifest();
  }
});

test('restoreFromResumeManifest tells a root its background work died with the restart', async () => {
  const transcript = path.join(os.tmpdir(), `cc-bglost-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'bglost' });
    const cSid = randomUUID();
    const pSid = randomUUID();
    const wSid = randomUUID();
    const conductCwd = path.join(projectsRoot, '.conduct');
    const otherCwd = path.join(projectsRoot, 'bglost');
    for (const [cwd, sid] of [[conductCwd, cSid], [otherCwd, pSid]]) {
      const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    }
    const workers = [{ project: 'bglost', sessionId: wSid, worktreeName: null, parentSessionId: cSid }];
    const base = { mode: 'plan', effort: 'high', thinking: 'adaptive', model: null, worktreeName: null, persistent: true, conducted: false, debug: false, title: null, autoApprovePlan: false, wasBusy: true };
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([
      { ...base, project: '.conduct', sessionId: cSid, cwd: conductCwd, group: 'conductor', workers, backgroundWorkLost: [wSid] },
      { ...base, project: 'bglost', sessionId: pSid, cwd: otherCwd, group: 'other', backgroundWorkLost: [pSid] },
    ]);

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 2);

    const echoes = (sid) => userEchoes(instances.liveForSession(sid)).map(e => String(e.text ?? ''))
      .filter(t => t.startsWith(RESUME_TEXT.slice(0, 40)));
    await waitFor(() => [cSid, pSid].every(sid => echoes(sid).length === 1));
    const [cText] = echoes(cSid);
    const [pText] = echoes(pSid);
    assert.notEqual(cText, buildWorkersResumeText(cSid, workers), 'the conductor is told more than its subtree');
    assert.notEqual(pText, RESUME_TEXT, 'the plain root is told more than the bare notice');
    assert.equal(cText, `${buildWorkersResumeText(cSid, workers)}\n\n${backgroundWorkLostNote(cSid, [wSid])}`);
    assert.equal(pText, `${RESUME_TEXT}\n\n${backgroundWorkLostNote(pSid, [pSid])}`);
    assert.ok(backgroundWorkLostNote(pSid, [pSid]).includes(' you'), 'the root\'s own work reads as "you"');
    assert.ok(!backgroundWorkLostNote(pSid, [pSid]).includes(pSid), 'not as its own id');
    assert.ok(backgroundWorkLostNote(cSid, [wSid]).includes(`\`${wSid}\``), 'a worker is named by its sessionId');
    // A conducted session gets no notice of its own, so whoever resumes it is asked to pass it on.
    assert.match(cText, /when you resume one, tell it/);
    assert.doesNotMatch(pText, /when you resume one, tell it/);
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
    clearResumeManifest();
  }
});

test('drainToManifest: background work under a conducted session marks only the top-level root above it', async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'bgchain' });

  // T2 → L (a section lead) → W; O (conducted, owner unknown) → W2.
  const T2 = await instances.create({ project: CONDUCT_PROJECT_NAME });
  await waitFor(() => T2.sessionId);
  const L = await instances.create({ project: CONDUCT_PROJECT_NAME, conducted: true, callerInstanceId: T2.id });
  const O = await instances.create({ project: 'bgchain', conducted: true, callerInstanceId: null });
  await waitFor(() => L.sessionId && O.sessionId);
  const W = await createWithScenario(BG_JOB, { project: 'bgchain', callerInstanceId: L.id, conducted: true });
  const W2 = await createWithScenario(BG_JOB, { project: 'bgchain', callerInstanceId: O.id, conducted: true });

  await startBackgroundJob(W);
  await startBackgroundJob(W2);
  // Each wake ran: L woke on W, T2 on L, O on W2.
  await waitFor(() => [L, T2, O].every(i => userEchoes(i).length >= 1));
  const all = [T2, L, O, W, W2];
  await waitFor(() => all.every(i => i.status === 'idle') && all.every(i => !instances.isIdleCaller(i.id)));
  assert.equal(W.backgroundJobs.length + W2.backgroundJobs.length, 2, 'premise: both jobs still run');

  try {
    const entries = await drainToManifest({ instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const byId = Object.fromEntries(entries.map(e => [e.sessionId, e]));
    assert.equal(byId[T2.sessionId].wasBusy, true, 'the top-level root above the job is prompted');
    assert.deepEqual(byId[T2.sessionId].backgroundWorkLost, [W.sessionId]);
    for (const [name, inst] of [['the section lead', L], ['the unknown-owner session', O]]) {
      const e = byId[inst.sessionId];
      assert.equal(e.group, 'worker', `${name} is a worker entry`);
      assert.equal(e.wasBusy, false, `${name} is not newly prompted`);
      assert.equal('backgroundWorkLost' in e, false, `${name} carries no lost-work list`);
      assert.equal('workers' in e, false, `${name} carries no subtree`);
    }
    assert.deepEqual(entries.filter(e => 'backgroundWorkLost' in e).map(e => e.sessionId), [T2.sessionId],
      'only the top-level root carries a lost-work list');
  } finally {
    clearResumeManifest();
  }
});

test('restoreFromResumeManifest delivers the restart prompt exactly once to a session the browser auto-resume already attached', async () => {
  const transcript = path.join(os.tmpdir(), `cc-attached-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'attached' });
    const aSid = randomUUID();
    const bSid = randomUUID();
    const cwd = path.join(projectsRoot, 'attached');
    const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    for (const sid of [aSid, bSid]) await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    const base = { project: 'attached', cwd, mode: 'plan', effort: 'high', thinking: 'adaptive', model: null, worktreeName: null, persistent: true, conducted: false, debug: false, title: null, autoApprovePlan: false, group: 'other', wasBusy: true };
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    // B first, so the restore reaches it while the browser's resume is in flight.
    writeResumeManifest([{ ...base, sessionId: bSid }, { ...base, sessionId: aSid }]);

    // A: the browser's anchor auto-resume finished before the restore began.
    const res = await api(baseUrl, 'POST', '/api/instances', { project: 'attached', resume: aSid });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const browserA = instances.get(res.body.id);
    await waitFor(() => browserA.status === 'idle');
    // B: the browser's resume is in flight when the restore reaches it.
    const browserB = instances.create({ project: 'attached', resume: bSid });
    // Record, at the restore's own create() call for B, that B was not yet
    // attached and that create() handed back the browser's in-flight promise.
    const restoreCreates = [];
    instances.create = (opts) => {
      const unattached = instances.liveForSession(opts.resume) === null;
      const p = Object.getPrototypeOf(instances).create.call(instances, opts);
      restoreCreates.push({ resume: opts.resume, unattached, coalesced: p === browserB });
      return p;
    };

    const warns = [];
    let restored;
    try {
      ({ restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn: (...a) => warns.push(a.join(' ')) }, staggerMs: 0 }));
    } finally {
      delete instances.create;
    }
    const instB = await browserB;
    assert.deepEqual(restoreCreates, [{ resume: bSid, unattached: true, coalesced: true }],
      'the restore created only B, while the browser\'s resume of it was still in flight, and coalesced onto it; A was adopted');
    assert.equal(restored, 2, warns.join('\n'));
    assert.deepEqual(warns.filter(w => w.includes('failed to resume')), []);
    assert.equal(instances.liveForSession(aSid), browserA, 'A kept the browser\'s instance');
    assert.equal(instances.liveForSession(bSid), instB, 'B coalesced onto the browser\'s resume');

    const SNIPPET = RESUME_TEXT.slice(0, 40);
    const echoes = (inst) => userEchoes(inst).filter(e => String(e.text ?? '').includes(SNIPPET));
    await waitFor(() => echoes(browserA).length === 1 && echoes(instB).length === 1, { timeout: 5000 });
    await new Promise(r => setTimeout(r, 300));
    for (const [name, sid, inst] of [['A', aSid, browserA], ['B', bSid, instB]]) {
      assert.equal([...instances.byId.values()].filter(i => i.proc && i.sessionId === sid).length, 1, `${name}: one live instance`);
      assert.deepEqual(echoes(inst).map(e => e.text), [RESUME_TEXT], `${name}: exactly one restart prompt`);
    }
    const dump = await fs.readFile(transcript, 'utf8');
    const onWire = (dump.match(new RegExp(SNIPPET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
    assert.equal(onWire, 2, 'two restart prompts on the wire overall');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
    clearResumeManifest();
  }
});

// Attach a `.conduct` session the way the browser's anchor auto-resume does, let
// `prepare` set the state it came up with, then restore a manifest entry
// carrying `fields` for it. Returns the browser's instance after the restore.
async function adoptConductorWith(fields, prepare) {
  await ensureConductProject();
  const sid = randomUUID();
  const cwd = path.join(projectsRoot, '.conduct');
  const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  writeResumeManifest([{
    project: CONDUCT_PROJECT_NAME, sessionId: sid, cwd, mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
    worktreeName: null, persistent: true, conducted: false, title: null, group: 'conductor', wasBusy: true, ...fields,
  }]);
  try {
    const res = await api(baseUrl, 'POST', '/api/instances', { project: CONDUCT_PROJECT_NAME, resume: sid });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const browser = instances.get(res.body.id);
    await waitFor(() => browser.status === 'idle');
    prepare(browser);
    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 1);
    assert.equal(instances.liveForSession(sid), browser, 'the browser\'s instance was adopted');
    return browser;
  } finally {
    clearResumeManifest();
  }
}

// Invariant: an adopted instance is RAISED to the manifest's playbook
// enforcement, autoApprovePlan and debug, from the defaults the browser's resume
// created it with.
test('restoreFromResumeManifest raises a session the browser already attached to the entry\'s playbookEnforcement, autoApprovePlan and debug', async () => {
  await setDefaultPlaybookEnforcement('warn');
  const browser = await adoptConductorWith({ playbookEnforcement: 'enforce', autoApprovePlan: true, debug: true }, (b) => {
    assert.deepEqual([b.playbookEnforcement, b.autoApprovePlan, b.debug], ['warn', false, false],
      'premise: the browser\'s resume came up at the defaults');
  });
  assert.equal(browser.playbookEnforcement, 'enforce', 'the manifest\'s enforcement applies');
  assert.equal(browser.autoApprovePlan, true, 'the manifest\'s autoApprovePlan applies');
  assert.equal(browser.debug, true, 'the manifest\'s debug applies');
  assert.ok(browser.debugDir, 'with its mirrors open');
});

// Invariant: an adopted instance is LOWERED to the manifest's values, the
// retired `off` normalises to `warn` exactly as the create() path reads it, and
// an entry with debug off leaves debug capture off.
test('restoreFromResumeManifest lowers a session the browser already attached to the entry\'s values, normalising a retired `off`', async () => {
  const browser = await adoptConductorWith({ playbookEnforcement: 'off', autoApprovePlan: false, debug: false }, (b) => {
    b.setPlaybookEnforcement('enforce');
    b.setAutoApprovePlan(true);
    assert.deepEqual([b.playbookEnforcement, b.autoApprovePlan], ['enforce', true], 'premise: the browser\'s instance is at enforce/true');
    assert.deepEqual([b.debug, b.debugDir], [false, null], 'premise: the browser\'s instance has debug off');
  });
  assert.equal(browser.playbookEnforcement, 'warn', '`off` normalises to warn and lowers enforce');
  assert.equal(browser.autoApprovePlan, false, 'autoApprovePlan is lowered');
  assert.deepEqual([browser.debug, browser.debugDir], [false, null], 'an entry without debug does not turn it on');
});

// Invariant: a top-level session's OWN live background job counts — it is
// listed first, ahead of its subtree's — and the restored notice names it "you".
test('drainToManifest: a root holding its own background job and a worker holding one lists both, the root first, and the restored notice reads "you"', async () => {
  const transcript = path.join(os.tmpdir(), `cc-ownbg-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'ownbg' });
    await api(baseUrl, 'POST', '/api/projects/.conduct/ensure');
    const R = await createWithScenario(BG_JOB, { project: '.conduct' });
    const W = await createWithScenario(BG_JOB, { project: 'ownbg', callerInstanceId: R.id, conducted: true });
    // W's turn ends with a job and wakes R; R's wake turn starts R's own job.
    await startBackgroundJob(W);
    await waitFor(() => R.status === 'idle' && R.backgroundJobs.length === 1 && !instances.isIdleCaller(R.id));
    assert.equal(W.backgroundJobs.length, 1, 'premise: W still holds its job');

    const entries = await drainToManifest({ instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const entry = entries.find(e => e.sessionId === R.sessionId);
    assert.equal(entry.wasBusy, true);
    assert.deepEqual(entry.backgroundWorkLost, [R.sessionId, W.sessionId]);

    await waitFor(() => R.proc === null && W.proc === null, { timeout: 20000 });
    const dir = path.join(claudeProjectsRoot, encodeCwd(R.cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${R.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 1, 'only the root is resumed');
    const echoes = () => userEchoes(instances.liveForSession(R.sessionId)).map(e => String(e.text ?? ''))
      .filter(t => t.startsWith(RESUME_TEXT.slice(0, 40)));
    await waitFor(() => echoes().length === 1);
    const [text] = echoes();
    assert.ok(text.includes(` in you, \`${W.sessionId}\`.`), text);
    assert.equal(text, `${buildWorkersResumeText(R.sessionId, entry.workers)}\n\n${backgroundWorkLostNote(R.sessionId, [R.sessionId, W.sessionId])}`);
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
    clearResumeManifest();
  }
});

// Invariant: a live background subagent alone (no Bash job) is background work
// the restart kills, so the root above it lists that session.
test('drainToManifest: a worker ending its turn with a live background subagent and no job marks its root', async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'bgagent' });
  const T = await instances.create({ project: CONDUCT_PROJECT_NAME });
  await waitFor(() => T.sessionId);
  const W = await createWithScenario(BG_AGENT, { project: 'bgagent', callerInstanceId: T.id, conducted: true });
  await W.prompt('go');
  await waitFor(() => W.status === 'idle' && W.activeAgentTaskCount === 1);
  assert.equal(W.backgroundJobs.length, 0, 'premise: no background Bash job');

  try {
    const entries = await drainToManifest({ instances, log: { warn() {}, log() {}, error() {} }, graceMs: 200 });
    const entry = entries.find(e => e.sessionId === T.sessionId);
    assert.equal(entry.wasBusy, true);
    assert.deepEqual(entry.backgroundWorkLost, [W.sessionId]);
  } finally {
    clearResumeManifest();
  }
});

// Invariant: a subtree row whose session is no longer live by the time
// finishDrain runs is skipped, not dereferenced, and is not listed as lost.
// Invariant: a restart neither waits for a background program nor leaves one
// behind, and every session that lost one is named to the top-level session above it.
test('a restart goes ahead past background programs, ends their process groups and lists who lost one', async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'runproj' });
  // Not plan mode, whose programs can neither write the pid file nor spawn.
  const C = await instances.create({ project: CONDUCT_PROJECT_NAME, mode: 'bypassPermissions' });
  const W = await instances.create({ project: 'runproj', mode: 'bypassPermissions', callerInstanceId: C.id, conducted: true });
  await waitFor(() => C.status === 'idle' && W.status === 'idle');
  const programs = [await pidProgram({ ignoreTerm: true }), await pidProgram()];
  await startRun(ctx, C.sessionId, programs[0].code);
  await startRun(ctx, W.sessionId, programs[1].code);
  const pids = (await Promise.all(programs.map(p => p.pids()))).flat();

  try {
    // The windows are far longer than the test: a drain that waited would time it out.
    const facts = await drainToIdle({ instances, log: { warn() {}, log() {}, error() {} } });
    assert.ok(pids.every(pidAlive), 'the drain ends with the programs still running');
    const entries = finishDrain({ instances, log: { warn() {}, log() {}, error() {} } }, facts);
    await waitFor(() => !pids.some(pidAlive), { label: 'every program and child to be gone' });
    const root = entries.find(e => e.sessionId === C.sessionId);
    assert.equal(root.wasBusy, true);
    assert.deepEqual(root.backgroundWorkLost, [C.sessionId, W.sessionId]);
  } finally {
    clearResumeManifest();
  }
});

// Invariant: a report the drain holds back is lost with the stop, so the restored
// caller's notice names background programs, finished but unreported ones included.
test('a background program that ends during the drain is reported lost, not delivered', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'runproj' });
  const inst = await instances.create({ project: 'runproj' });
  await waitFor(() => inst.status === 'idle');
  const run = heldRun(instances, inst);
  const log = { warn() {}, log() {}, error() {} };
  try {
    const facts = await drainToIdle({ instances, log });
    run.end();
    await waitFor(() => instances.backgroundRuns.listFor(inst.id)[0]?.state === 'ended');
    await quiesceHub(instances._idleHub);
    const [entry] = finishDrain({ instances, log }, facts);
    assert.equal(wakesOf(inst, run.runId).length, 0);
    assert.deepEqual(entry.backgroundWorkLost, [inst.sessionId]);
    assert.equal(entry.wasBusy, true);

    await waitFor(() => inst.proc === null);
    const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    await restoreFromResumeManifest({ instances, log, staggerMs: 0 });
    const notice = await waitFor(() => userEchoes(instances.liveForSession(inst.sessionId))
      .map(e => String(e.text ?? '')).find(text => text.startsWith(RESUME_TEXT)));
    assert.match(notice, /background `run_code` programs/);
    assert.match(notice, /still running or not yet reported in you\./);
  } finally {
    clearResumeManifest();
  }
});

// Invariant: an aborted restart costs a background program nothing: it runs on
// and its one report arrives.
test('after an aborted restart a background program still reports, once', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'runproj' });
  const inst = await instances.create({ project: 'runproj' });
  await waitFor(() => inst.status === 'idle');
  const g = await gate();
  const { runId } = await startRun(ctx, inst.sessionId, `${g.block} return 'done';`);
  const log = { warn() {}, log() {}, error() {} };
  abortDrain({ instances, log }, await drainToIdle({ instances, log }));
  await waitFor(() => userEchoes(inst).some(e => e.text.startsWith(RESTART_ABORTED_TEXT)));
  await g.open();
  await waitFor(() => wakesOf(inst, runId).length >= 1);
  await quiesceHub(instances._idleHub);
  assert.equal(wakesOf(inst, runId).length, 1);
});

test('finishDrain skips a subtree worker that is gone by the time it runs', async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'bggone' });
  const T = await instances.create({ project: CONDUCT_PROJECT_NAME });
  await waitFor(() => T.sessionId);
  const W = await createWithScenario(BG_JOB, { project: 'bggone', callerInstanceId: T.id, conducted: true });
  await startBackgroundJob(W);
  await waitFor(() => userEchoes(T).length >= 1 && T.status === 'idle' && !instances.isIdleCaller(T.id));

  const log = { warn() {}, log() {}, error() {} };
  const state = await drainToIdle({ instances, log, graceMs: 200 });
  assert.deepEqual(state.subtreeOf.get(T.id).map(r => r.sessionId), [W.sessionId], 'premise: W is in the snapshot');
  await W.kill({ graceMs: 50 });
  await waitFor(() => W.proc === null);
  assert.equal(instances.liveForSession(W.sessionId), null, 'premise: W is gone');

  try {
    const entries = finishDrain({ instances, log }, state);
    const entry = entries.find(e => e.sessionId === T.sessionId);
    assert.equal('backgroundWorkLost' in entry, false, 'a gone worker is not listed');
    assert.equal(entry.wasBusy, false);
    assert.deepEqual(entry.workers.map(r => r.sessionId), [W.sessionId], 'its subtree row is still carried');
  } finally {
    clearResumeManifest();
  }
});

// --- 13. overage resume survives a restart: manifest round-trip -------------
// A pending overage auto-resume (in-memory-only sweep deadline) must be captured
// in the manifest so boot can re-arm it. Arm a real resume via _armAutoResume,
// then drain and assert the deadline + intent round-trip into the entry.

test('drainToManifest persists a pending overage auto-resume (overageResumeAt/overageStopped)', async () => {
  await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-rt' });
  const res = await api(baseUrl, 'POST', '/api/instances', { project: 'ovg-rt' });
  const inst = instances.get(res.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);

  // Materialize a jsonl so the entry is a valid resume target.
  const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

  // Arm a real overage resume: stamp the reset time + intent, then let the
  // controller compute the fire deadline (resetsAt + buffer) exactly as the
  // live idle-transition path does.
  inst.autoStoppedForOverage = true;
  inst._overageWasStopped = true;
  inst._overageDroppedCallbacks = true;              // this stop severed a callback
  inst._overageUnarmedWorkers = true;                // …and left a worker un-armed
  inst._overageResetsAt = nowSec() + 100;          // 100s out, comfortably future
  inst._overageQueue = [{ text: 'hold this for me', attachments: [], ts: Date.now() }];
  instances._armAutoResume(inst);
  assert.ok(Number.isFinite(inst.autoResumeAt), 'resume deadline armed');
  assert.ok(instances._autoResumeTimers.has(inst.id), 'sweep deadline set');

  const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
  const e = entries.find(x => x.sessionId === inst.sessionId);
  assert.ok(e, 'session captured in manifest');
  assert.equal(e.overageStopped, true, 'stop-resume intent persisted');
  assert.equal(e.overageResumeAt, inst.autoResumeAt, 'fire deadline (epoch secs) persisted');
  assert.equal(e.overageResetsAt, inst._overageResetsAt, 'reset time persisted');
  assert.deepEqual(e.overageQueue, inst._overageQueue, 'queued messages persisted');
  // Every preamble selector, for the same reason: losing any of them delivers a
  // resume prompt missing a fact the conductor must act on, and it then waits
  // forever for a wake nothing will send. `overageStoppedWorkers` is the
  // pre-rename manifest key for `_overageDroppedCallbacks` (see the writer).
  assert.equal(e.overageWasStopped, true, 'full-preamble selector persisted');
  assert.equal(e.overageStoppedWorkers, true, 'dropped-callbacks clause persisted');
  assert.equal(e.overageUnarmedWorkers, true, 'un-armed-workers clause persisted');
  await waitFor(() => inst.proc === null, { timeout: 20000 });
  clearResumeManifest();
});

// Card 2026-0203 (REGRESSION) — the THIRD preamble selector, both directions in one
// test. An idle-parked conductor (the overage stop found it idle, so nothing of its
// own was interrupted) must not come back resuming on "continue where you left off".
// Mutant: dropping `overageIdleParked` from the manifest writer or the reader — the
// restored conductor then reads `false` for both selectors and resumes queued-only,
// promising messages it never queued.
test('the idle-parked preamble selector round-trips through the resume manifest', async () => {
  const prevSweep = process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
  process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = '40';
  try {
    // The boot re-arm is gated on the LIVE policy (card 2026-0231): these tests
    // exercise the manifest mechanism, not the policy, so state it explicitly
    // instead of inheriting the default 'none'.
    await setOnOverageAction('stop-resume');

    // ── writer ──
    await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-park' });
    const res = await api(baseUrl, 'POST', '/api/instances', { project: 'ovg-park' });
    const inst = instances.get(res.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    const dir = path.join(claudeProjectsRoot, encodeCwd(inst.cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${inst.backingSessionId}.jsonl`), '{"type":"user","uuid":"u1"}\n');

    inst.autoStoppedForOverage = true;
    inst._overageWasStopped = false;      // it was NOT stopped mid-work…
    inst._overageWasIdleParked = true;    // …it was idle when the stop fired
    inst._overageResetsAt = nowSec() + 100;
    instances._armAutoResume(inst);

    const entries = await drainToManifest({ server: null, wss: null, instances, log: { warn() {}, log() {}, error() {} }, graceMs: 100 });
    const e = entries.find(x => x.sessionId === inst.sessionId);
    assert.ok(e, 'session captured in manifest');
    assert.equal(e.overageIdleParked, true, 'the idle-parked selector persisted');
    assert.equal(e.overageWasStopped, false, 'and it is distinct from the mid-work one');
    await waitFor(() => inst.proc === null, { timeout: 20000 });
    clearResumeManifest();

    // ── reader ──
    const sid = randomUUID();
    const cwd = path.join(projectsRoot, 'ovg-park');
    const rdir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(rdir, { recursive: true });
    await fs.writeFile(path.join(rdir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    writeResumeManifest([{
      ...e, sessionId: sid, cwd, project: 'ovg-park', group: 'conductor', wasBusy: true,
      overageResumeAt: nowSec() + 3600, overageStopped: true,
      overageWasStopped: false, overageIdleParked: true,
      overageResetsAt: nowSec() + 3600, overageQueue: [],
    }]);
    await restoreFromResumeManifest({ instances, log: { warn() {}, log() {}, error() {} } });
    const revived = await waitFor(() => [...instances.byId.values()].find(i => i.sessionId === sid));
    // The re-arm is fire-and-forget after live+idle and is what reads the restored
    // flags — wait on the deadline, then read them.
    await waitFor(() => instances._autoResumeTimers.has(revived.id), { timeout: 20000 });
    assert.equal(revived._overageWasIdleParked, true, 'the selector survived the restart');
    assert.equal(revived._overageWasStopped, false, 'and did not become the mid-work one');
    clearResumeManifest();
  } finally {
    if (prevSweep === undefined) delete process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
    else process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = prevSweep;
  }
});

// REGRESSION — the RESTORE half of the same field. drainToManifest writing it is
// worthless if boot drops it, and the two live in different files.
test('restoreFromResumeManifest restores overageStoppedWorkers onto the revived session', async () => {
  const prevSweep = process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
  process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = '40';
  try {
    // The boot re-arm is gated on the LIVE policy (card 2026-0231): these tests
    // exercise the manifest mechanism, not the policy, so state it explicitly
    // instead of inheriting the default 'none'.
    await setOnOverageAction('stop-resume');

    await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-swk' });
    const sid = randomUUID();
    const cwd = path.join(projectsRoot, 'ovg-swk');
    const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');

    writeResumeManifest([{
      project: 'ovg-swk', sessionId: sid, cwd, mode: 'bypassPermissions',
      effort: null, thinking: null, model: null, contextWindowTokens: null,
      backend: 'claude', worktreeName: null, persistent: true, conducted: false,
      debug: false, title: null, firstPrompt: null, autoApprovePlan: false,
      playbookEnforcement: getDefaultPlaybookEnforcement(), group: 'conductor',
      wasBusy: true,
      // Far-future deadline: this test is about the FLAG surviving the restore,
      // not about the resume firing (which test 14 covers).
      overageResumeAt: nowSec() + 3600,
      overageStopped: true,
      overageWasStopped: true,
      overageStoppedWorkers: true,
      overageUnarmedWorkers: true,
      overageResetsAt: nowSec() + 3600,
      overageQueue: [],
    }]);

    await restoreFromResumeManifest({ instances, log: { warn() {}, log() {}, error() {} } });
    const inst = await waitFor(() => [...instances.byId.values()].find(i => i.sessionId === sid));
    // The re-arm is fire-and-forget after live+idle, and it is what reads the
    // restored flags — so wait on the deadline, then read them.
    await waitFor(() => instances._autoResumeTimers.has(inst.id), { timeout: 20000 });
    assert.equal(inst._overageDroppedCallbacks, true,
      'the dropped-callbacks clause survived the restart');
    assert.equal(inst._overageUnarmedWorkers, true,
      'and so did the un-armed-workers clause');
    assert.equal(inst._overageWasStopped, true, 'and so did the full-preamble selector');
    clearResumeManifest();
  } finally {
    if (prevSweep === undefined) delete process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
    else process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = prevSweep;
  }
});

// --- 14. CRITICAL: a PAST-DUE overage resume fires on the first boot tick ----
// The whole point: a window that reset while the orchestrator was down must
// resume immediately after boot. armRestored re-inserts the (already-past)
// deadline as-is; the wall-clock sweep fires it on the first tick — now routed
// through the usage-verified fire, so we inject an under-threshold usage fetcher
// (the window HAS reset) and assert AUTO_RESUME_TEXT lands. We drive the sweep
// fast via ORCH_OVERAGE_RESUME_SWEEP_MS.

test('restoreFromResumeManifest fires a PAST-DUE overage resume promptly on boot', async () => {
  const transcript = path.join(os.tmpdir(), `cc-ovg-past-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  const prevSweep = process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = '40'; // drive the sweep fast
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-past' });
    const sid = randomUUID();
    const cwd = path.join(projectsRoot, 'ovg-past');
    const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');

    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([{
      project: 'ovg-past', sessionId: sid, cwd, mode: 'plan', effort: 'high',
      thinking: 'adaptive', model: null, worktreeName: null, persistent: true,
      conducted: false, debug: false, title: null, autoApprovePlan: false,
      group: 'other', wasBusy: false,
      overageStopped: true, overageResumeAt: nowSec() - 10, overageResetsAt: nowSec() - 15,
    }]);

    // The boot re-arm is gated on the LIVE policy (card 2026-0231) — this test
    // exercises the manifest mechanism, not the policy, so state it explicitly
    // instead of inheriting the default 'none'.
    await setOnOverageAction('stop-resume');

    // Fire-time verify sees the window clear (util 10 < 100) ⇒ the restored resume
    // actually fires rather than parking for a recheck.
    instances._overageResume.fetchUsage = async () => ({
      five_hour: { utilization: 10, resets_at: new Date((nowSec() + 3600) * 1000).toISOString() },
      seven_day: { utilization: 0, resets_at: new Date((nowSec() + 90000) * 1000).toISOString() },
      extra_usage: { is_enabled: false },
    });

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 1, 'session restored');

    // The sweep fires the past-due deadline → AUTO_RESUME_TEXT is sent.
    await waitFor(async () => {
      try { return (await fs.readFile(transcript, 'utf8')).includes(AUTO_RESUME_TEXT); }
      catch { return false; }
    }, { timeout: 8000 });
    const dump = await fs.readFile(transcript, 'utf8');
    assert.ok(dump.includes(AUTO_RESUME_TEXT), 'AUTO_RESUME_TEXT delivered on boot');
    // Firing tears the deadline down (the resume prompt's user_prompt cancels it).
    // The restored session got a fresh instanceId, so assert on the map emptying
    // (single session under test) rather than the manifest sessionId.
    await waitFor(() => instances._autoResumeTimers.size === 0);
    assert.equal(instances._autoResumeTimers.size, 0, 'deadline cleared after firing');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    if (prevSweep === undefined) delete process.env.ORCH_OVERAGE_RESUME_SWEEP_MS;
    else process.env.ORCH_OVERAGE_RESUME_SWEEP_MS = prevSweep;
    await fs.rm(transcript, { force: true });
  }
});

// --- 15. FUTURE deadline re-arms but does NOT fire; non-overage unaffected ---
// One restore with two entries: (a) overage-stopped with a far-future deadline
// → timer armed + badge set, AUTO_RESUME_TEXT NOT sent and no RESUME_TEXT;
// (b) plain wasBusy session → unchanged RESUME_TEXT, no overage timer.

test('restoreFromResumeManifest arms a FUTURE overage deadline without firing; leaves non-overage sessions unchanged', async () => {
  const transcript = path.join(os.tmpdir(), `cc-ovg-future-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-fut' });
    const ovgSid = randomUUID();
    const plainSid = randomUUID();
    const cwd = path.join(projectsRoot, 'ovg-fut');
    const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    for (const sid of [ovgSid, plainSid]) {
      await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    }

    const futureAt = nowSec() + 3600; // 1h out — never fires within the test
    const base = { project: 'ovg-fut', cwd, mode: 'plan', effort: 'high', thinking: 'adaptive', model: null, worktreeName: null, persistent: true, conducted: false, debug: false, title: null, autoApprovePlan: false, group: 'other' };
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([
      { ...base, sessionId: ovgSid, wasBusy: false, overageStopped: true, overageResumeAt: futureAt, overageResetsAt: futureAt - 5,
        overageQueue: [{ text: 'queued while paused', attachments: [], ts: Date.now() }] },
      { ...base, sessionId: plainSid, wasBusy: true }, // no overage fields
    ]);

    await setOnOverageAction('stop-resume'); // live-policy gate on the re-arm — see above

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 2, 'both restored');

    // (a) Overage session: deadline armed + badge set, but not fired. The
    // restored session has a fresh instanceId, so probe the timer by that id.
    const ovgInst = [...instances.byId.values()].find(i => i.sessionId === ovgSid);
    assert.ok(instances._autoResumeTimers.has(ovgInst.id), 'future overage deadline armed');
    assert.equal(ovgInst.autoResumeAt, futureAt, 'badge deadline set to persisted value');
    assert.equal(ovgInst._overageQueue.length, 1, 'queued messages restored');
    assert.equal(ovgInst.summary().queuedCount, 1, 'restored queuedCount surfaced on summary');

    // (b) Plain session: gets RESUME_TEXT, no overage timer.
    await waitFor(async () => {
      try { return (await fs.readFile(transcript, 'utf8')).includes(RESUME_TEXT); }
      catch { return false; }
    });
    await new Promise(r => setTimeout(r, 300)); // let any stray prompt surface
    const dump = await fs.readFile(transcript, 'utf8');
    assert.ok(dump.includes(RESUME_TEXT), 'plain session re-prompted with RESUME_TEXT');
    assert.ok(!dump.includes(AUTO_RESUME_TEXT), 'future overage deadline did NOT fire');
    const plainInst = [...instances.byId.values()].find(i => i.sessionId === plainSid);
    assert.ok(!instances._autoResumeTimers.has(plainInst.id), 'non-overage session has no resume timer');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
  }
});


// --- 15b. Card 2026-0231: a manifest mark cannot outlive the policy ---------
// pending-resume.json records the MARK; settings.json records the POLICY. If the
// operator moved off `stop-resume` before the restart (or between drain and boot),
// the persisted mark is dead: restoring it would revive an auto-resume the operator
// just switched off — the one disk→memory seam the settings-write sweep can't reach.
// A declined mark falls back to the ORDINARY restart path: RESUME_TEXT iff wasBusy,
// which is exactly what a plain-`stop` session gets.

test('restoreFromResumeManifest refuses a persisted overage mark when the policy is no longer stop-resume', async () => {
  const transcript = path.join(os.tmpdir(), `cc-ovg-policy-${randomUUID()}.log`);
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
  try {
    await api(baseUrl, 'POST', '/api/projects', { name: 'ovg-pol' });
    const idleSid = randomUUID();
    const busySid = randomUUID();
    const cwd = path.join(projectsRoot, 'ovg-pol');
    const dir = path.join(claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    for (const sid of [idleSid, busySid]) {
      await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');
    }

    const futureAt = nowSec() + 3600;
    const base = { project: 'ovg-pol', cwd, mode: 'plan', effort: 'high', thinking: 'adaptive', model: null, worktreeName: null, persistent: true, conducted: false, debug: false, title: null, autoApprovePlan: false, group: 'other' };
    const mark = { overageStopped: true, overageResumeAt: futureAt, overageResetsAt: futureAt - 5,
      overageQueue: [{ text: 'queued while paused', attachments: [], ts: Date.now() }] };
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([
      { ...base, sessionId: idleSid, wasBusy: false, ...mark },
      { ...base, sessionId: busySid, wasBusy: true, ...mark },
    ]);

    // The operator switched OFF stop-resume before this boot.
    await setOnOverageAction('stop');

    const { restored } = await restoreFromResumeManifest({ instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    assert.equal(restored, 2, 'both restored');

    for (const [name, sid] of [['idle', idleSid], ['busy', busySid]]) {
      const inst = [...instances.byId.values()].find(i => i.sessionId === sid);
      assert.ok(inst, `${name} session restored`);
      assert.equal(instances._autoResumeTimers.has(inst.id), false, `${name}: no deadline re-armed`);
      assert.equal(inst.autoResumeAt, null, `${name}: no badge`);
      assert.equal(inst.autoStoppedForOverage, false, `${name}: not marked auto-stopped`);
      assert.equal(inst._overageQueue.length, 0, `${name}: persisted queue dropped with the mark`);
    }
    assert.equal(instances._autoResumeTimers.size, 0, 'nothing armed anywhere');

    // The declined mark falls back to the ordinary restart path: the wasBusy entry
    // is re-prompted with RESUME_TEXT (not skipped as an overage session), and
    // NOTHING gets the auto-resume prompt.
    await waitFor(async () => {
      try { return (await fs.readFile(transcript, 'utf8')).includes(RESUME_TEXT); }
      catch { return false; }
    });
    await new Promise(r => setTimeout(r, 300)); // let any stray prompt surface
    const dump = await fs.readFile(transcript, 'utf8');
    assert.ok(dump.includes(RESUME_TEXT), 'the wasBusy entry took the ordinary re-prompt path');
    assert.ok(!dump.includes(AUTO_RESUME_TEXT), 'a policy-refused mark never delivers AUTO_RESUME_TEXT');
  } finally {
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT;
    else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await fs.rm(transcript, { force: true });
  }
});


// ── graceful restart carries {backend, model, contextWindowTokens} ────────
// The manifest is the ONLY carrier across a graceful restart, and a
// substitution session's model id is an opaque registry key. Losing the tag or
// the backend here re-spawns the session against the real `claude` backend, or
// silently drops its context env vars.
test('a drained substitution session restores with its exact model, backend and capacity', async () => {
  const ctx = await bootServer({ scenarioPath: BASIC });
  try {
    await addBackend({
      id: 'codex', label: 'Codex',
      template: 'codexctl run claude --model {model} --', env: [],
    });
    await addCustomModel({ label: 'Sol', model: 'gpt-5.6-sol[1m]', backend: 'codex', contextWindow: 1_000_000 });
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'restartsub' });

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'restartsub', mode: 'bypassPermissions',
      backend: 'codex', model: 'gpt-5.6-sol[1m]',
    });
    assert.equal(r.status, 201);
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');
    const sessionId = ctx.instances.get(id).sessionId;

    await drainToManifest({ instances: ctx.instances, log: { log() {}, warn() {} } });

    const entry = readResumeManifest().instances.find(e => e.sessionId === sessionId);
    assert.ok(entry, 'the live session must be in the manifest');
    assert.equal(entry.backend, 'codex');
    assert.equal(entry.model, 'gpt-5.6-sol[1m]', 'the registry key rides the manifest byte-exact');
    assert.equal(entry.contextWindowTokens, 1_000_000);
    assert.ok(!('sonnetWindow' in entry), 'the retired field must not be written');
  } finally { await ctx.close(); }
});

test('a restored session whose custom-model row was DELETED keeps its last known capacity', async () => {
  // The one path where two sources of the same number can disagree: live
  // registry resolution returns null, so the carried value is the only thing
  // standing between the user and a ctx bar that reads `—` for the rest of the
  // session. The live registry still WINS whenever it can resolve.
  const ctx = await bootServer({ scenarioPath: BASIC });
  try {
    await addBackend({
      id: 'codex', label: 'Codex',
      template: 'codexctl run claude --model {model} --', env: [],
    });
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'restartgone' });
    const cwd = path.join(ctx.projectsRoot, 'restartgone');
    const sid = randomUUID();
    const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sid}.jsonl`), '{"type":"user","uuid":"u1"}\n');

    await fs.mkdir(orchStoreRoot(), { recursive: true });
    writeResumeManifest([{
      project: 'restartgone', sessionId: sid, cwd,
      mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive',
      // The model is NOT in customModels — the row was deleted before restart.
      backend: 'codex', model: 'gpt-5.6-sol[1m]', contextWindowTokens: 1_000_000,
      worktreeName: null, persistent: true, conducted: false, debug: false, title: null,
      autoApprovePlan: false, group: 'other',
    }]);

    await restoreFromResumeManifest({ instances: ctx.instances, log: { log() {}, warn() {} }, staggerMs: 0 });
    const inst = ctx.instances.liveForSession(sid);
    assert.ok(inst, 'the session must be restored');
    assert.equal(inst.backend, 'codex');
    assert.equal(inst.model, 'gpt-5.6-sol[1m]');
    assert.equal(inst.contextWindowTokens, 1_000_000,
      'the carried capacity is the fallback when the registry can no longer resolve one');
  } finally { await ctx.close(); }
});

// Invariant: a background program's agent ends with its program, so no session is
// told to resume it and its own entry is marked for the boot to archive.
test("a program's agent is in no resume list and its entry is marked", async () => {
  await ensureConductProject();
  await api(baseUrl, 'POST', '/api/projects', { name: 'agents' });
  const C = await instances.create({ project: CONDUCT_PROJECT_NAME });
  const W = await instances.create({ project: 'agents', callerInstanceId: C.id, conducted: true });
  const A = await instances.create({ project: 'agents', callerInstanceId: C.id, conducted: true, runId: 'run-00000001' });
  await waitFor(() => [C, W, A].every(i => i.status === 'idle'));

  const entries = buildResumeEntries(instances, captureResumeFacts(instances));
  const byId = Object.fromEntries(entries.map(e => [e.sessionId, e]));
  assert.deepEqual(byId[C.sessionId].workers.map(w => w.sessionId), [W.sessionId]);
  assert.equal(byId[A.sessionId].runAgent, true);
  assert.equal('runAgent' in byId[W.sessionId], false);
  assert.match(backgroundWorkLostNote(C.sessionId, [C.sessionId]), /`cc\.agent`.*do not resume/);
});
