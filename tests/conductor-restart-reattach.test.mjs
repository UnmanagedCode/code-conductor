// A conductor that is stopped and started again comes back as a new instance of
// the same session. Its workers keep running, belong to it again as soon as it is
// back, and what they finished meanwhile is reported to it once.
//
// The rig: tests/relaunchCase.mjs — a real server, the test playing every CLI, so
// a worker's turn ends when the test says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { api, waitFor, instForSession, seedSessionJsonl } from './helpers.mjs';
import { boot } from './relaunchCase.mjs';
import { endTurn, say } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { installUsageSeamTripwire, assertUsageSeamsInstalled } from './overageUsageSeam.mjs';
import { Instance } from '../src/instances.ts';
import { setOnOverageAction } from '../src/appSettings.ts';
import { localPlace } from '../src/projects.ts';
import { CONDUCT_PROJECT_NAME } from '../src/conduct.ts';

async function callAs(r, caller, name, args) {
  const res = await fetch(`${r.baseUrl}/mcp/${encodeURIComponent(caller.sessionId)}?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.json();
}

// A worker spawned by `caller` through spawn_instance, idle.
async function worker(r, caller, args = {}) {
  const body = await callAs(r, caller, 'spawn_instance', { project: 'p', mode: 'bypassPermissions', ...args });
  const { sessionId } = JSON.parse(body.result.content[0].text);
  assert.ok(sessionId, JSON.stringify(body));
  return waitFor(() => {
    const inst = instForSession(r.instances, sessionId);
    return inst?.status === 'idle' && inst;
  });
}

const sectionLead = (r, caller) => worker(r, caller, {
  project: CONDUCT_PROJECT_NAME, playbook: 'section-lead', stage: 'section-lead',
});
const freeform = { playbook: 'freeform', stage: 'freeform' };

// × or Archive.
async function stop(r, inst) {
  await r.ok(r.remove(inst));
  assert.equal(r.instances.byId.has(inst.id), false, 'premise: the stopped session left the registry');
}

const resumeBody = (inst) => ({
  project: inst.project, resume: inst.sessionId, playbookEnforcement: 'warn', mode: 'bypassPermissions',
});

// The user's resume of a stopped session: the new instance, its replay done.
async function start(r, inst) {
  const res = await api(r.baseUrl, 'POST', '/api/instances', resumeBody(inst));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const back = r.instances.get(res.body.id);
  assert.notEqual(back.id, inst.id, 'premise: a new instance');
  assert.equal(back.sessionId, inst.sessionId, 'premise: the same session');
  await waitFor(() => back.proc && !back.replayPending);
  return back;
}

async function userTurn(r, w, text) {
  await w.prompt(text, [], { author: 'human' });
  await r.finish(w);
}

const wakesAbout = (r, w) => r.wakes().filter(({ text }) => text.includes(w.sessionId));

// `cond` was woken about `w` once, by its current process, and by nothing else.
// The short wait keeps a red file well inside the suite's per-file deadline.
async function wokenOnceAbout(r, cond, w) {
  await waitFor(() => r.wakes().length > 0, { timeout: 3000, label: 'the wake' });
  const text = await r.deliveredOnce(cond);
  assert.ok(text.includes(w.sessionId), text);
  return text;
}

async function neverWoken(r, cond) {
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'no wake');
  assert.equal(cond.status, 'idle', 'no turn was started');
  assert.equal(r.instances.isIdleCaller(cond.id), false, 'the conductor waits on nothing');
}

// Holds the next history replay of any instance until `open()`.
function holdNextReplay(t) {
  const { loadHistory } = Instance.prototype;
  const restore = () => { Instance.prototype.loadHistory = loadHistory; };
  let open;
  const opened = new Promise((res) => { open = res; });
  t.after(() => { restore(); open(); });
  Instance.prototype.loadHistory = async function held(...args) {
    restore();
    await opened;
    return loadHistory.apply(this, args);
  };
  return { open };
}

// Turns the usage-limit lock on, and returns what lifts it.
async function lockOverage(r, t) {
  await assertUsageSeamsInstalled(r.instances, installUsageSeamTripwire(r.instances));
  await setOnOverageAction('stop-resume');
  t.after(() => { r.instances._clearOverage(); r.instances._overageResume.clearAll(); });
  r.instances._handleOverageTrip(null, { resetsAt: Math.floor(Date.now() / 1000) + 3600 });
  return () => r.instances._clearOverage();
}

// A turn the CLI opens by itself: no send reaches a worker under the lock.
async function cliOpensTurn(w) {
  say(w.proc, { type: 'system', subtype: 'init', session_id: w.backingSessionId, cwd: w.cwd, model: 'claude-sonnet-4-6', permissionMode: w.mode });
  await waitFor(() => w.status === 'turn', { timeout: 3000, label: 'the turn the CLI opened' });
}

// A worker of `caller` that stays listed when its process ends.
async function persistentWorker(r, caller) {
  const w = await worker(r, caller);
  await r.ok(r.track(api(r.baseUrl, 'POST', `/api/instances/${w.id}/persist`)));
  await seedSessionJsonl(localPlace(path.join(r.projectsRoot, 'p')), w.backingSessionId);
  return w;
}

// ── the link ─────────────────────────────────────────────────────────────────

// Invariant: whichever way the conductor was stopped, its running workers name its
// new instance as soon as it is back, every client is told, and a later turn end
// wakes it once.
async function reattaches(t, { persist }) {
  const r = await boot(t);
  const c = await r.conductor({ persistent: false });
  const workers = [await worker(r, c), await worker(r, c)];
  if (persist) await r.ok(r.track(api(r.baseUrl, 'POST', `/api/instances/${c.id}/persist`)));
  assert.equal(c.persistent, persist, 'premise');
  await stop(r, c);

  const announced = [];
  const onStatus = (sum) => announced.push(sum);
  r.instances.on('status', onStatus);
  const back = await start(r, c);
  r.instances.off('status', onStatus);

  const rows = (await api(r.baseUrl, 'GET', '/api/instances')).body;
  for (const w of workers) {
    const row = rows.find((x) => x.id === w.id);
    assert.equal(row.callerInstanceId, back.id, 'listed under the new instance');
    assert.equal(row.parentSessionId, c.sessionId);
    assert.equal(row.rootSessionId, c.sessionId);
    assert.ok(announced.some((s) => s.id === w.id && s.callerInstanceId === back.id), 'a status event carries the new link');
    assert.equal(w.proc.sent.filter((m) => m.type === 'user').length, 0, 'the worker was sent nothing');
  }
  await neverWoken(r, back);

  await userTurn(r, workers[0], 'go');
  await wokenOnceAbout(r, back, workers[0]);
}
test('a persistent conductor stopped with × and resumed has its workers back', (t) => reattaches(t, { persist: true }));
test('a normal conductor archived and resumed has its workers back', (t) => reattaches(t, { persist: false }));

// Invariant: the link is the direct spawner's, so a section lead gets its own
// workers and the top conductor stays their root.
test('a section lead stopped and resumed by its lead has its worker back, and that worker wakes it and not the lead', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const lead = await sectionLead(r, c);
  const w = await worker(r, lead, freeform);
  await seedSessionJsonl(localPlace(path.join(r.projectsRoot, CONDUCT_PROJECT_NAME)), lead.backingSessionId);
  await stop(r, lead);
  const body = await callAs(r, c, 'spawn_instance', { resume: lead.sessionId, mode: 'bypassPermissions', playbook: 'section-lead', stage: 'section-lead' });
  assert.equal(JSON.parse(body.result.content[0].text).sessionId, lead.sessionId, JSON.stringify(body));
  const back = await waitFor(() => {
    const i = instForSession(r.instances, lead.sessionId);
    return i?.status === 'idle' && !i.replayPending && i;
  });
  assert.equal(w.callerInstanceId, back.id);
  assert.equal(w.parentSessionId, lead.sessionId);
  assert.equal(w.rootSessionId, c.sessionId);
  await w.prompt('go');
  endTurn(w);
  await waitFor(() => wakesAbout(r, w).length > 0, { timeout: 3000, label: 'the wake' });
  await quiesceHub(r.hub);
  assert.equal(wakesAbout(r, w).length, 1);
  assert.ok(wakesAbout(r, w)[0].child === back.proc, 'sent to the section lead');
});

// Invariant: only direct workers are taken back; a live section lead keeps its own.
test('a top conductor stopped and resumed above a live section lead has the lead back, and the lead keeps its worker', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const lead = await sectionLead(r, c);
  const w = await worker(r, lead, freeform);
  await stop(r, c);
  const back = await start(r, c);
  assert.equal(lead.callerInstanceId, back.id);
  assert.equal(lead.rootSessionId, c.sessionId);
  assert.equal(w.callerInstanceId, lead.id);
  assert.equal(w.parentSessionId, lead.sessionId);
  assert.equal(w.rootSessionId, c.sessionId);
});

// Stops a worker and resumes it, by `caller` or by the user.
async function resumeWorker(r, w, caller) {
  await seedSessionJsonl(localPlace(path.join(r.projectsRoot, 'p')), w.backingSessionId);
  await stop(r, w);
  if (caller) return worker(r, caller, { project: undefined, resume: w.sessionId });
  return start(r, w);
}

// Invariant: the last conductor to take a worker keeps it.
test('a worker another conductor took over while its first one was down stays with the second', async (t) => {
  const r = await boot(t);
  const a = await r.conductor();
  const b = await r.conductor();
  const w = await worker(r, a);
  await stop(r, a);
  const taken = await resumeWorker(r, w, b);
  assert.equal(taken.callerInstanceId, b.id, 'premise: taken over');
  const back = await start(r, a);
  assert.equal(taken.callerInstanceId, b.id);
  assert.equal(taken.parentSessionId, b.sessionId);
  await neverWoken(r, back);
});

// Invariant: a worker the user resumed while its conductor was down still records
// that conductor, so it goes back to it.
test('a worker the user resumed while its conductor was down belongs to the conductor once it is back', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  const resumed = await resumeWorker(r, w, null);
  assert.equal(resumed.callerInstanceId, null, 'premise: no conductor to belong to');
  const back = await start(r, c);
  assert.equal(resumed.callerInstanceId, back.id);
  assert.equal(resumed.rootSessionId, c.sessionId);
});

// Invariant: overage scoping, the renewal state block and the cc restart's worker
// list all see the worker under its conductor again.
test('the overage, renewal and restart readers find the worker under the resumed conductor', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  const back = await start(r, c);
  assert.equal(r.instances.agentTreeRoot(w).id, back.id);
  assert.deepEqual(r.instances.liveOwnedBy(back.id).map((x) => x.sessionId), [w.sessionId]);
  assert.deepEqual(r.instances.conductedSubtreeOf(back.id).map((x) => x.sessionId), [w.sessionId]);
});

// ── what happened while the conductor was down ───────────────────────────────

// Invariant: a turn that outlives the stop and the start wakes the conductor once,
// and the conductor reads as waiting for it from the start.
test('a worker mid-turn across the stop and the start is waited for at once and wakes the conductor once', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await w.prompt('a long job');
  await stop(r, c);
  const back = await start(r, c);
  assert.equal(w.status, 'turn', 'premise: still running');
  assert.equal(r.instances.hasArmedWake(w.id), true);
  const row = (await api(r.baseUrl, 'GET', '/api/instances')).body.find((x) => x.id === back.id);
  assert.equal(row.awaitingWake, true);
  await r.finish(w);
  await wokenOnceAbout(r, back, w);
});

// Invariant: however many turns ended while the conductor was down, it is woken
// once, and told what the user asked the worker meanwhile.
test('a worker that ended two turns while the conductor was down wakes it once, with the user\'s prompt', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  await userTurn(r, w, 'please rename the module');
  await w.prompt('carry on');
  await r.finish(w);
  const back = await start(r, c);
  const text = await wokenOnceAbout(r, back, w);
  assert.match(text, /finished its turn/);
  assert.ok(text.includes('> please rename the module'), text);
});

// Invariant: a worker that ended no turn while the conductor was down is not
// reported, and the conductor starts no turn.
test('a worker that ended no turn while the conductor was down does not wake it', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  await worker(r, c);
  await stop(r, c);
  await neverWoken(r, await start(r, c));
});

// Invariant: a conductor whose process died and was respawned in place hears of a
// turn that ended in between.
test('a persistent conductor whose process died is told once, on its respawn, of a turn that ended meanwhile', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await r.die(c);
  await userTurn(r, w, 'work without the conductor');
  await r.respawned(c);
  const text = await wokenOnceAbout(r, c, w);
  assert.ok(text.includes('> work without the conductor'), text);
});

// Invariant: a wake held for a conductor that could not take it mid-turn is not
// lost with the stop.
test('a wake held for a mid-turn conductor when it is stopped is reported once after the resume', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await c.prompt('think');
  Object.defineProperty(c, 'acceptsMidTurnSteering', { value: false });
  await userTurn(r, w, 'the held turn');
  assert.equal(r.hub._deferredWakes.get(c.id)?.length, 1, 'premise: held');
  await stop(r, c);
  const back = await start(r, c);
  const text = await wokenOnceAbout(r, back, w);
  assert.ok(text.includes('> the held turn'), text);
});

// Invariant: a wake on its way to a conductor that is stopped before it is sent is
// not lost.
test('a wake still being built when the conductor is stopped is reported once after the resume', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await w.prompt('go');
  const stub = r.holdNext(r.hub, '_buildFoldedStub');
  endTurn(w);
  await stub.entered();
  await stop(r, c);
  stub.open();
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'premise: never sent');
  await wokenOnceAbout(r, await start(r, c), w);
});

// Invariant: one wake stands for everything the worker finished before it, and
// carries every prompt the user gave it meanwhile.
test('a turn that ended while the conductor was dead and one that ends during its respawn give one wake', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await r.die(c);
  await userTurn(r, w, 'first');
  const g = await r.gap(c, r.respawn);
  await userTurn(r, w, 'second');
  g.open();
  await r.ok(g.done);
  const text = await wokenOnceAbout(r, c, w);
  assert.ok(text.includes('> first') && text.includes('> second'), text);
});
test('a turn that ended while the conductor was down and one that ends during its replay give one wake', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  await userTurn(r, w, 'first');
  await w.prompt('second');
  const replay = holdNextReplay(t);
  const res = await api(r.baseUrl, 'POST', '/api/instances', resumeBody(c));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const back = r.instances.get(res.body.id);
  assert.equal(back.replayPending, true, 'premise: the replay is held');
  await r.finish(w);
  replay.open();
  await waitFor(() => !back.replayPending);
  const text = await wokenOnceAbout(r, back, w);
  assert.ok(text.includes('> first'), text);
});

// Invariant: only the spawner's own wake covers what it was not told: another
// conductor waiting on the same worker leaves that owed.
test('a turn that ended while the spawner was down stays owed to it while another conductor waits on the worker', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const other = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  await r.dispatch(other, w);
  // A live subagent defers the other conductor's wake, so it stays armed.
  say(w.proc, { type: 'system', subtype: 'task_started', task_id: 'bg1', task_type: 'local_agent', tool_use_id: 'tu1' });
  await r.finish(w);
  assert.equal(w.activeAgentTaskCount, 1, 'premise: deferred');
  const res = await callAs(r, other, 'set_idle_timeout', { sessionId: w.sessionId, timeoutSeconds: 600 });
  assert.equal(res.result.isError ?? false, false, JSON.stringify(res));
  const back = await start(r, c);
  assert.equal(r.instances.isIdleCaller(back.id), true, 'the spawner is owed the report');
  assert.equal(r.wakes().length, 0, 'premise: both still wait for the subagent');
  say(w.proc, { type: 'system', subtype: 'task_updated', task_id: 'bg1', patch: { status: 'completed' } });
  await waitFor(() => w.activeAgentTaskCount === 0);
  await userTurn(r, w, 'wrap up');
  const count = (inst) => wakesAbout(r, w).filter(({ child }) => child === inst.proc).length;
  assert.deepEqual([count(back), count(other)], [1, 1]);
});

// Invariant: a report the conductor is owed when the usage-limit lock is on waits
// for the lock to lift, and is then sent once.
async function owedUnderTheLock(t, duringTheLock) {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await worker(r, c);
  await stop(r, c);
  await userTurn(r, w, 'finished while you were down');
  const lift = await lockOverage(r, t);
  const back = await start(r, c);
  assert.equal(back.overageLocked, true, 'premise: the conductor is locked');
  await duringTheLock(r, w);
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0, 'nothing is sent under the lock');
  lift();
  return wokenOnceAbout(r, back, w);
}
test('a report owed to a conductor resumed under the usage-limit lock is sent once the lock lifts', async (t) => {
  const text = await owedUnderTheLock(t, async () => {});
  assert.ok(text.includes('> finished while you were down'), text);
});
test('a report owed under the usage-limit lock is sent once it lifts, also when the worker started a turn meanwhile', async (t) => {
  await owedUnderTheLock(t, async (r, w) => {
    await cliOpensTurn(w);
    await r.finish(w);
  });
});

// Invariant: the wake that says a worker exited covers the turns it ended before.
test('a worker that exits while it owes its conductor a report wakes it once, and not again after its respawn', async (t) => {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await persistentWorker(r, c);
  await stop(r, c);
  await userTurn(r, w, 'first');
  const replay = holdNextReplay(t);
  const res = await api(r.baseUrl, 'POST', '/api/instances', resumeBody(c));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const back = r.instances.get(res.body.id);
  await w.prompt('second');
  await r.die(w);
  replay.open();
  await waitFor(() => !back.replayPending);
  const text = await wokenOnceAbout(r, back, w);
  assert.match(text, /exited/i);
  await r.respawned(w);
  await r.ok(r.rewind(back));
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 1, 'no second wake');
});

// ── a worker with no process ─────────────────────────────────────────────────

// Invariant: a worker that has no process when its conductor comes back belongs to
// it all the same, so it is listed there and wakes it once it runs again. A turn
// it ended before it died adds no second wake.
async function deadWorkerComesBack(t, { owing }) {
  const r = await boot(t);
  const c = await r.conductor();
  const w = await persistentWorker(r, c);
  if (!owing) await r.die(w);
  await stop(r, c);
  if (owing) {
    await userTurn(r, w, 'before it died');
    await r.die(w);
  }
  const back = await start(r, c);
  const row = (await api(r.baseUrl, 'GET', '/api/instances')).body.find((x) => x.id === w.id);
  assert.equal(row.callerInstanceId, back.id, 'listed under the new instance');
  await neverWoken(r, back);
  await r.respawned(w);
  await neverWoken(r, back);
  await userTurn(r, w, 'go');
  await wokenOnceAbout(r, back, w);
}
test('a persistent worker that was dead when its conductor came back belongs to it and wakes it once after its respawn', (t) => deadWorkerComesBack(t, { owing: false }));
test('a persistent worker that ended a turn and died while its conductor was down wakes it once after its respawn', (t) => deadWorkerComesBack(t, { owing: true }));
