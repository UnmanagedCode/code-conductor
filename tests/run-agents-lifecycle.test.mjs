// The life of a background program's agents: the live limit and its queue, what
// ends an agent early, and that none is left when its program is reported. The
// call itself and its results: tests/run-agents.test.mjs.

import './shortSettle.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServerResponse } from 'node:http';
import { waitFor } from './poll.mjs';
import { boot, answer, interrupted, jobs, startTurn, write } from './runAgentCase.mjs';
import { callTool, gate } from './backgroundRunCase.mjs';
import { endTurn, say } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { ollamaModels } from './relaunchCase.mjs';
import { installUsageSeamTripwire, assertUsageSeamsInstalled } from './overageUsageSeam.mjs';
import { setOnOverageAction } from '../src/appSettings.ts';
import { drainToIdle, abortDrain } from '../src/resumeRestart.ts';

const settles = () => new Promise((r) => setTimeout(r, 150)); // several settle windows
const codes = (slots) => slots.map((s) => (s.ok ? s.value : s.error.code));

// Program source: the agents `prompts` name, taken by cc in that order, as slots.
const inOrder = (...prompts) => `const slots = [];
  for (const [i, p] of ${JSON.stringify(prompts)}.entries()) { slots.push(slot(cc.agent(p, { project: 'p' }))); await accepted(i + 1); }`;

// How many agents were in the registry at each agent's creation. `hold(n)` holds the nth.
function creations(r, hold = () => null) {
  const seen = [];
  const create = r.instances.create.bind(r.instances);
  r.instances.create = async (opts) => {
    if (opts.runId) await hold(seen.push(r.agents().length));
    return create(opts);
  };
  return seen;
}

// ── the limit, the queue and the time limit ──────────────────────────────────

// Invariant: with every place taken an agent waits its turn, and that wait is
// not part of its time limit.
test('past the limit an agent starts once another is retired, and its time limit starts then', async (t) => {
  const r = await boot(t);
  r.instances.runAgents.limit = 1;
  const seen = creations(r);
  await r.run(`const one = slot(cc.agent('one', { project: 'p' }));
    await accepted(1);
    return await Promise.all([one, slot(cc.agent('two', { project: 'p', timeoutMs: 1000 }))]);`);
  const one = await r.agent('one');
  await new Promise((res) => setTimeout(res, 1200)); // past the second one's limit
  assert.equal(r.agents().length, 1);
  answer(one, '1');
  answer(await r.agent('two'), '2');
  assert.deepEqual(codes((await r.report()).value), ['1', '2']);
  assert.deepEqual(seen, [0, 0], 'the first was gone when the second started');
});

test('a timed-out agent fails its own slot and names the job that was still running', async (t) => {
  const r = await boot(t);
  await r.run(`return await Promise.all([slot(cc.agent('slow', { project: 'p', timeoutMs: 700 })), slot(cc.agent('other', { project: 'p' }))]);`);
  const [slow, other] = await Promise.all([r.agent('slow'), r.agent('other')]);
  jobs(slow, 'npm test');
  answer(slow, 'tests are running');
  await waitFor(() => r.agents().length === 1);
  answer(other, 'fine');
  const { value: [a, b] } = await r.report();
  assert.deepEqual([a.error.code, a.error.output, b.value], ['AGENT_TIMEOUT', 'tests are running', 'fine']);
  assert.match(a.error.message, /"npm test"/);
});

test('the open agent request carries keep-alive bytes that leave the reply intact', async (t) => {
  const r = await boot(t, { server: { codeModeTiming: { agentKeepaliveMs: 10 } } });
  let beats = 0;
  const { write: orig } = ServerResponse.prototype;
  t.mock.method(ServerResponse.prototype, 'write', function counted(...args) {
    if (args[0] === ' ') beats += 1;
    return orig.apply(this, args);
  });
  await r.run(`return await cc.agent('go', { project: 'p' });`);
  const a = await r.agent('go');
  await waitFor(() => beats >= 3);
  answer(a, 'whole');
  assert.equal((await r.report()).value, 'whole');
});

// ── the program's end ────────────────────────────────────────────────────────

// How a program with one agent running, one queued and one starting ends:
// [name, the program's last lines, run_code's extras, what the test does].
const ENDS = [
  ['a return', (g) => `${g.block} return 'over';`, {}, (r, run, g) => g.open()],
  ['a throw', (g) => `${g.block} throw new Error('no');`, {}, (r, run, g) => g.open()],
  ['its time limit', () => `await new Promise(() => {});`, { timeoutMs: 3000 }, () => {}],
  ['a cancel', () => `await new Promise(() => {});`, {}, (r, run) => callTool(r, r.c.sessionId, 'cancel_run', { runId: run.runId })],
  ["its caller's kill", () => `await new Promise(() => {});`, {}, (r) => r.c.kill({ graceMs: 50 })],
];
for (const [name, tail, extra, end] of ENDS) {
  test(`after ${name} no agent is left when the program is reported, not even one that was starting`, async (t) => {
    const r = await boot(t);
    r.instances.runAgents.limit = 2;
    const g = await gate();
    let release;
    const held = new Promise((res) => { release = res; });
    const seen = creations(r, (n) => (n === 2 ? held : null));
    t.after(() => release());

    const run = await r.run(`setInterval(() => {}, 1e6);
      ${inOrder('running', 'starting', 'queued')}
      ${tail(g)}`, extra);
    const running = await r.agent('running');
    await waitFor(() => seen.length === 2 && r.calls.length === 3);
    await end(r, run, g);
    const codeOf = (i) => r.calls[i].reply?.error.code;
    await waitFor(() => codeOf(0) && codeOf(2));
    assert.equal(r.instances.byId.has(running.id), false);
    await quiesceHub(r.hub);
    assert.equal(r.wakes().length, 0, 'the report waits for the agent that is starting');

    release();
    if (name === "its caller's kill") {
      await waitFor(() => r.hub._deferredWakes.get(r.c.id)?.length === 1);
      await r.respawned(r.c);
    }
    assert.deepEqual((await r.report()).left, []);
    assert.deepEqual([0, 1, 2].map(codeOf), ['RUN_CANCELLED', 'RUN_CANCELLED', 'RUN_CANCELLED']);
    assert.equal(seen.length, 2, 'the queued one never started');
  });
}

test('when its caller is deleted a program is dropped with its agents', async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('go', { project: 'p' });`);
  await r.agent('go');
  await r.ok(r.remove(r.c));
  await waitFor(() => r.agents().length === 0);
  await waitFor(() => !r.instances.backgroundRuns.owes(r.c.id));
});

// ── what others do to an agent ───────────────────────────────────────────────

// Invariant: the program gets the message that stands when the agent is quiet,
// whoever prompted it.
test("a user's prompt extends an agent, and the program gets the later answer", async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('go', { project: 'p' });`);
  const a = await r.agent('go');
  await a.promptOrQueueSteer('and the other half', [], { author: 'human' });
  answer(a, 'half');
  say(a.proc, { type: 'system', subtype: 'init', session_id: a.backingSessionId, cwd: a.cwd, model: 'claude-sonnet-4-6', permissionMode: a.mode });
  startTurn(a);
  await waitFor(() => a.status === 'turn');
  await settles();
  assert.equal(r.agents().length, 1);
  answer(a, 'all of it');
  assert.equal((await r.report()).value, 'all of it');
});

const STOPS = [
  ['an interrupt', 'AGENT_INTERRUPTED', async (r, a) => { const p = a.interrupt({ force: true }); interrupted(a); await p; }],
  ['a kill', 'AGENT_EXITED', (r, a) => a.kill({ graceMs: 50 })],
  ['its removal', 'AGENT_EXITED', (r, a) => r.ok(r.remove(a))],
];
for (const [name, code, stop] of STOPS) {
  test(`${name} by the user fails the agent with ${code}, keeping what it wrote`, async (t) => {
    const r = await boot(t);
    await r.run(`return await slot(cc.agent('go', { project: 'p' }));`);
    const a = await r.agent('go');
    write(a, 'so far');
    await waitFor(() => a.ringSnapshot().some((e) => e.kind === 'assistant_message'));
    await stop(r, a);
    const { value: { error }, left } = await r.report();
    assert.deepEqual([error.code, error.output, error.sessionId], [code, 'so far', a.sessionId]);
    assert.deepEqual(left, []);
  });
}

test('an agent that cannot be prompted fails saying why, and is retired', async (t) => {
  const r = await boot(t);
  const create = r.instances.create.bind(r.instances);
  r.instances.create = async (opts) => {
    const inst = await create(opts);
    if (opts.runId) inst.promptOrQueueSteer = async () => { throw new Error('stdin is closed'); };
    return inst;
  };
  await r.run(`return await slot(cc.agent('go', { project: 'p' }));`);
  const { value: { error }, left } = await r.report();
  assert.equal(error.code, 'AGENT_PROMPT_FAILED');
  assert.match(error.message, /stdin is closed/);
  assert.deepEqual(left, []);
});

// ── a usage-limit stop ───────────────────────────────────────────────────────

// Invariant: a usage-limit stop takes the caller's whole session tree, so every
// agent of the program fails, whatever its own backend, and none starts under it.
test('a usage-limit stop fails the running, the queued and the next agent, on any backend', async (t) => {
  const r = await boot(t);
  const seam = installUsageSeamTripwire(r.instances);
  await assertUsageSeamsInstalled(r.instances, seam);
  await setOnOverageAction('stop-resume');
  t.after(() => { r.instances._clearOverage(); r.instances._overageResume.clearAll(); });
  await ollamaModels();
  r.instances.runAgents.limit = 2;
  const seen = creations(r);
  await r.run(`
    const first = [slot(cc.agent('claude', { project: 'p' }))];
    first.push(slot(cc.agent('other', { project: 'p', model: 'alpha:cloud', backend: 'ollama' })));
    await accepted(2);
    first.push(slot(cc.agent('queued', { project: 'p' })));
    return [...await Promise.all(first), await slot(cc.agent('later', { project: 'p' }))];`);
  await Promise.all([r.agent('claude'), r.agent('other')]);
  await waitFor(() => r.calls.length === 3);
  r.instances._handleOverageTrip(null, { resetsAt: Math.floor(Date.now() / 1000) + 3600 });
  await waitFor(() => r.instances.backgroundRuns.listFor(r.c.id)[0]?.state === 'ended');
  assert.equal(r.agents().length, 0);
  r.instances._clearOverage();
  assert.deepEqual(codes((await r.report()).value), Array(4).fill('AGENT_USAGE_LIMIT'));
  assert.equal(seen.length, 2, 'nothing started under the limit');
});

// ── the caller's relaunch, and a restart that is called off ──────────────────

test("an agent admitted while its caller is being rewound starts once the caller is back", async (t) => {
  const r = await boot(t);
  r.instances.runAgents.limit = 1;
  const seen = creations(r);
  await r.run(`${inOrder('one', 'two')} return await Promise.all(slots);`);
  const one = await r.agent('one');
  const gap = await r.gap(r.c, r.rewind);
  answer(one, '1');
  await waitFor(() => r.agents().length === 0);
  await settles();
  assert.equal(seen.length, 1, 'no spawn without a caller');
  gap.open();
  await r.ok(gap.done);
  answer(await r.agent('two'), '2');
  assert.deepEqual(codes((await r.report()).value), ['1', '2']);
});

// cc has judged an agent once it closes that agent's stdin: retiring starts so, at
// once, while the session leaves the registry only when its process is gone.
const judged = (cli) => cli.stdin.writableEnded;

// Invariant: a restart being prepared starts no agent, and calling it off starts
// the ones called for meanwhile.
test('an agent called for while a restart is prepared is spawned only once the restart is called off', async (t) => {
  const r = await boot(t);
  const seen = creations(r);
  const g = await gate();
  await r.run(`${g.block} return await slot(cc.agent('go', { project: 'p' }));`);
  r.instances.suspendWakes();
  await g.open();
  await waitFor(() => r.calls.length === 1);
  await settles();
  assert.equal(seen.length, 0, 'taken by cc, with a place free, and not spawned');
  r.instances.resumeWakes();
  answer(await r.agent('go'), 'went');
  assert.deepEqual((await r.report()).value, { ok: true, value: 'went' });
  assert.equal(seen.length, 1);
});

// Invariant: a restart being prepared judges no agent, and calling it off is
// itself enough to judge the ones that finished meanwhile.
test('an agent that finishes while a restart is prepared is judged once the restart is called off, with no further event', async (t) => {
  const r = await boot(t);
  await r.run(`return await slot(cc.agent('go', { project: 'p' }));`);
  const a = await r.agent('go');
  const cli = a.proc;
  r.instances.suspendWakes();
  answer(a, 'finished');
  await waitFor(() => a.status === 'idle');
  await settles();
  assert.equal(judged(cli), false, 'not judged while the restart is prepared');
  const events = [];
  for (const name of ['status', 'subscription_changed', 'event']) r.instances.on(name, () => { if (!judged(cli)) events.push(name); });
  r.instances.resumeWakes();
  await waitFor(() => judged(cli), { label: 'the agent is judged' });
  assert.deepEqual(events, [], 'premise: nothing but resumeWakes caused it');
  assert.deepEqual((await r.report()).value, { ok: true, value: 'finished' });
});

// Invariant: a restart that is called off costs a program only the turns it stopped.
test('after a restart is called off, the agent it stopped has failed as interrupted and the finished and queued ones give results', async (t) => {
  const r = await boot(t);
  r.instances.runAgents.limit = 2;
  await r.run(`${inOrder('done', 'stopped', 'queued')} return await Promise.all(slots);`);
  const [done, stopped] = await Promise.all([r.agent('done'), r.agent('stopped')]);
  const quiet = { info() {}, log() {}, warn() {}, error() {} };
  answer(done, 'finished');
  await waitFor(() => done.status === 'idle');
  const draining = drainToIdle({ instances: r.instances, log: quiet, graceMs: 50 });
  await waitFor(() => stopped.stopRequestedThisTurn);
  interrupted(stopped);
  abortDrain({ instances: r.instances, log: quiet }, await draining);
  // The caller, which waits on the program, is told; the test ends that turn.
  await waitFor(() => r.c.status === 'turn');
  endTurn(r.c);
  answer(await r.agent('queued'), 'late');
  assert.deepEqual(codes((await r.report()).value), ['finished', 'AGENT_INTERRUPTED', 'late']);
});
