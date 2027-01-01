// `cc.agent` in a background run_code program, end to end: a real program, the
// real run-agent route and spawn_instance gate, and agents whose CLI the test
// plays. The limit, the queue and what ends an agent early:
// tests/run-agents-lifecycle.test.mjs.

import './shortSettle.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { waitFor } from './poll.mjs';
import { boot, answer, apiError, jobs, prompts, startTurn, submit, toolNames, write } from './runAgentCase.mjs';
import { callTool } from './backgroundRunCase.mjs';
import { runCodeRest } from './codeModeClient.mjs';
import { say, textOf } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { addBackend, addCustomModel } from '../src/appSettings.ts';
import { HEADLESS_QUESTION_ANSWER, structuredOutputFragment, schemaRetryPrompt } from '../src/headless/fragment.ts';
import { DEFAULT_JSON_SCHEMA_RETRIES } from '../src/headless/args.ts';
import { isArchived } from '../src/sessionStore.ts';

const FREE = `{ project: 'p' }`;

// Invariant: an agent returns the message that stands when it and everything it
// started are done, and is retired by then.
test('cc.agent returns the final message after a subagent and its follow-up turn, and retires the worker', async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('look around', { project: 'p' });`);
  const a = await r.agent('look around');
  const task = (subtype, extra) => say(a.proc, { type: 'system', subtype, task_id: 'sub1', tool_use_id: 'tu1', task_type: 'local_agent', ...extra });
  task('task_started', { description: 'dig' });
  answer(a, 'the subagent is on it');
  await waitFor(() => a.status === 'idle' && a.activeAgentTaskCount === 1);
  await new Promise((res) => setTimeout(res, 120)); // three settle windows
  assert.equal(r.agents().length, 1, 'a running subagent keeps the agent going');

  task('task_updated', { patch: { status: 'completed' } });
  task('task_notification', { status: 'completed', summary: 'dug' });
  startTurn(a);
  await waitFor(() => a.status === 'turn');
  answer(a, 'the answer');

  const { value, left } = await r.report();
  assert.equal(value, 'the answer');
  assert.deepEqual(left, []);
  assert.equal(await isArchived(a.backingSessionId), true);
});

// Invariant: two agents finishing wake the caller once, with the report.
test('the agents of a program wake nobody; the caller gets the one report', async (t) => {
  const r = await boot(t);
  await r.run(`return await Promise.all(['one', 'two'].map(p => cc.agent(p, ${FREE})));`);
  const [one, two] = await Promise.all([r.agent('one'), r.agent('two')]);
  answer(one, '1');
  await waitFor(() => r.agents().length === 1);
  await quiesceHub(r.hub);
  assert.equal(r.wakes().length, 0);
  assert.equal(r.instances.isIdleCaller(r.c.id), true, 'the caller reads as waiting');
  answer(two, '2');
  assert.deepEqual((await r.report()).value, ['1', '2']);
});

test('an agent spawns with the defaults, and every option reaches the spawn', async (t) => {
  const r = await boot(t);
  await addCustomModel({ label: 'alpha', model: 'alpha:cloud', backend: 'ollama', contextWindow: 100_000 });
  await r.run(`return await Promise.all([
    cc.agent('plain', { project: 'p', label: 'Look at p' }),
    cc.agent('full', { project: 'p', mode: 'bypassPermissions', model: 'alpha:cloud', backend: 'ollama', effort: 'low', createWorktree: true, name: 'side', title: 'Own title', label: 'L' }),
  ]);`);
  const [plain, full] = await Promise.all([r.agent('plain'), r.agent('full')]);
  const view = (i) => ({ mode: i.mode, conducted: i.conducted, caller: i.callerInstanceId, title: i.summary().title });
  assert.deepEqual(view(plain), { mode: 'bypassPermissions', conducted: true, caller: r.c.id, title: 'Look at p' });
  assert.deepEqual(view(full), { mode: 'bypassPermissions', conducted: true, caller: r.c.id, title: 'Own title' });
  assert.deepEqual([full.model, full.backend, full.effort], ['alpha:cloud', 'ollama', 'low']);
  assert.match(full.worktree.worktreeName, /side/);
  const { body } = await callTool(r, r.c.sessionId, 'describe_session', { sessionId: plain.sessionId });
  assert.deepEqual([body.live.playbook, body.live.stage, body.live.runId], ['freeform', 'freeform', plain.runId]);
  answer(plain, 'a');
  answer(full, 'b');
  assert.deepEqual((await r.report()).value, ['a', 'b']);
});

// Invariant: input that cannot be run is refused before anything starts.
test('what an agent cannot be is refused with nothing spawned', async (t) => {
  const r = await boot(t);
  const launched = r.launcher.children.length;
  await r.run(`return await Promise.all([
    cc.agent('x', { project: 'p', mode: 'plan' }), cc.agent('x', { resume: 'deadbeef' }), cc.agent('x', { project: '.conduct' }),
    cc.agent('x', { project: 'p', schema: { type: 'object' } }), cc.agent('  ', { project: 'p' }), cc.agent(7),
  ].map(async (p) => { const s = await slot(p); return [s.error?.name, s.error?.code]; }));`);
  assert.deepEqual((await r.report()).value, Array.from({ length: 6 }, () => ['AgentError', 'ARGS_INVALID']));
  assert.equal(r.launcher.children.length, launched);
});

const SCHEMA = `{ type: 'object', additionalProperties: false, required: ['n'], properties: { n: { type: 'integer' } } }`;

// Invariant: the agent is offered the tool, is re-prompted while nothing valid
// is submitted, and the program gets the submitted value.
test('with a schema the agent is re-prompted until it submits, and the submitted value comes back', async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('count', { project: 'p', schema: ${SCHEMA} });`);
  const a = await r.agent('count');
  assert.ok((await toolNames(r, a)).includes('submit_output'));
  assert.ok(prompts(a)[0].startsWith(`count\n\n${structuredOutputFragment()}`), prompts(a)[0]);
  answer(a, '{"n": 3}');
  await waitFor(() => prompts(a).length === 2);
  assert.ok(prompts(a)[1].startsWith(schemaRetryPrompt(['no `submit_output` call was made'], 1, DEFAULT_JSON_SCHEMA_RETRIES)), prompts(a)[1]);
  await waitFor(() => a.status === 'turn');
  await submit(r, a, { n: 3 });
  answer(a, 'I counted three.');
  assert.deepEqual((await r.report()).value, { n: 3 });
});

// Invariant: a schema that cannot be a tool's input still gives the program the bare value.
test('a list schema comes back as the list', async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('list', { project: 'p', schema: { type: 'array', items: { type: 'integer' } } });`);
  const a = await r.agent('list');
  await submit(r, a, { value: [1, 2] });
  answer(a, 'Two of them.');
  assert.deepEqual((await r.report()).value, [1, 2]);
});

// Invariant: the last valid call wins, and nothing is returned while a job still runs.
test('the last valid submission is returned, and only once the agent\'s jobs are done', async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('watch', { project: 'p', schema: ${SCHEMA} });`);
  const a = await r.agent('watch');
  await submit(r, a, { n: 1 });
  jobs(a, 'build');
  answer(a, 'waiting on the build');
  await new Promise((res) => setTimeout(res, 120)); // three settle windows
  assert.equal(r.calls[0].reply, null, 'no reply while the job runs');
  startTurn(a);
  await waitFor(() => a.status === 'turn');
  await submit(r, a, { n: 2 });
  assert.equal((await submit(r, a, { n: 'x' })).isError, true);
  jobs(a);
  // Read off the process, which the retired agent no longer holds.
  const { sent } = a.proc;
  answer(a, 'It is two.');
  assert.deepEqual((await r.report()).value, { n: 2 });
  assert.equal(sent.filter((m) => m.type === 'user').length, 1, 'no re-prompt');
});

// One row per way an agent gives no result: how the test brings it about, and
// the error the program sees.
const FAILURES = [
  ['a spawn the gate refuses', 'PROJECT_UNKNOWN', `project: 'nope'`, null, { output: null, sessionId: null }],
  ['a schema never met', 'AGENT_SCHEMA_MISMATCH', `project: 'p', schema: ${SCHEMA}`, async (a) => {
    for (let i = 0; i <= DEFAULT_JSON_SCHEMA_RETRIES; i++) {
      await waitFor(() => prompts(a).length === i + 1 && a.status === 'turn');
      answer(a, `no ${i}`);
    }
  }, { output: `no ${DEFAULT_JSON_SCHEMA_RETRIES}` }],
  ['its time limit', 'AGENT_TIMEOUT', `project: 'p', timeoutMs: 600`, async (a) => { write(a, 'so far'); }, { output: 'so far' }],
  ['a crash', 'AGENT_EXITED', `project: 'p'`, async (a) => { write(a, 'half'); await waitFor(() => a.ringSnapshot().some((e) => e.kind === 'assistant_message')); a.proc.crash('fatal: boom', 3); }, { output: 'half' }, /code 3.*fatal: boom/s],
  ['a provider error', 'AGENT_TURN_ERROR', `project: 'p'`, async (a) => { write(a, 'before it'); apiError(a, 429, 'quota exhausted'); }, { output: 'before it', apiStatus: 429 }, /quota exhausted/],
];
for (const [name, code, opts, play, fields, message = /./] of FAILURES) {
  test(`${name}: the program gets an AgentError saying so`, async (t) => {
    const r = await boot(t);
    await r.run(`return await slot(cc.agent('go', { ${opts}, label: 'Probe' }));`);
    let sessionId = null;
    if (play) {
      const a = await r.agent('go');
      sessionId = a.sessionId;
      await play(a, r);
    }
    const { value: { ok, error }, left } = await r.report();
    assert.equal(ok, false);
    assert.deepEqual([error.name, error.label], ['AgentError', 'Probe']);
    for (const [k, v] of Object.entries({ code, sessionId, ...fields })) assert.deepEqual(error[k], v, k);
    assert.ok(error.message.includes('Probe') && error.message.includes(sessionId ?? 'Probe'), error.message);
    assert.match(error.message, message);
    if (code === 'AGENT_SCHEMA_MISMATCH') assert.ok(error.schemaErrors.length > 0);
    assert.deepEqual(left, []);
  });
}

// Invariant: an agent goes through the gate a direct spawn_instance does.
test('a refused spawn has the code a direct spawn_instance gets, with no fallback', async (t) => {
  const r = await boot(t, { cond: { playbookEnforcement: 'enforce' } });
  await addBackend({ id: 'second', label: 'Second', template: 'second claude --model {model} --' });
  for (const backend of ['ollama', 'second']) await addCustomModel({ label: `twice-${backend}`, model: 'twice:cloud', backend, contextWindow: 100_000 });
  const cases = [{ playbook: 'solo', stage: 'nope' }, { model: 'no-such-model' }, { model: 'twice:cloud' }, { playbook: 'nope', stage: 'x' }];
  await r.run(`return await Promise.all(${JSON.stringify(cases)}.map(o => slot(cc.agent('x', { project: 'p', ...o }))));`);
  const { value } = await r.report();
  for (const [i, o] of cases.entries()) {
    const direct = await callTool(r, r.c.sessionId, 'spawn_instance', { project: 'p', mode: 'bypassPermissions', ...(o.playbook ? {} : { playbook: 'freeform', stage: 'freeform' }), ...o });
    assert.equal(typeof direct.body.code, 'string', JSON.stringify(direct.body));
    assert.equal(value[i].error.code, direct.body.code);
  }
  assert.equal(value[2].error.code, 'MODEL_AMBIGUOUS', 'premise: the id is on two backends');
});

// What a CLI writes for a turn that asks the user something.
const QUESTION_TURN = JSON.parse(readFileSync(new URL('./fixtures/scenario-question.json', import.meta.url), 'utf8')).turns[0].emit;

// Invariant: nobody answers an agent, so its question gets the no-person answer,
// and nothing sent to it reads as the user's.
test("an agent's question is answered with the no-person text, once", async (t) => {
  const r = await boot(t);
  await r.run(`return await cc.agent('choose', { project: 'p' });`);
  const a = await r.agent('choose');
  const cli = a.proc;
  const answers = () => cli.sent.map(textOf).filter((x) => x.includes(HEADLESS_QUESTION_ANSWER)).length;
  for (const frame of QUESTION_TURN) say(a.proc, frame);
  // The answer was steered into the asking turn, so its own turn follows.
  say(a.proc, { type: 'system', subtype: 'init', session_id: a.backingSessionId, cwd: a.cwd, model: 'claude-sonnet-4-6', permissionMode: a.mode });
  startTurn(a);
  await waitFor(() => answers() === 1);
  answer(a, 'A');
  assert.equal((await r.report()).value, 'A');
  assert.equal(answers(), 1);
  const authors = a.ringSnapshot().filter((e) => e.kind === 'user_echo').map((e) => [e.text.includes(HEADLESS_QUESTION_ANSWER), e.author]);
  assert.deepEqual(authors, [[false, 'conductor'], [true, 'conductor']]);
});

test('a call from a foreground program is refused, seen by the pre-check or not', async (t) => {
  const r = await boot(t);
  const { body: literal } = await runCodeRest(r, r.c.sessionId, `return await cc.agent('x', { project: 'p' });`);
  assert.deepEqual([literal.ok, literal.code], [false, 'AGENT_NEEDS_BACKGROUND']);
  assert.match(literal.reason, /background: true/);
  const { body: computed } = await runCodeRest(r, r.c.sessionId, `return await cc['agent']('x', { project: 'p' });`);
  assert.equal(computed.error.code, 'AGENT_NEEDS_BACKGROUND');
  assert.deepEqual(r.agents(), []);
});

test('a session that is not offered spawn_instance cannot start agents, in either kind of program', async (t) => {
  const r = await boot(t);
  const w = await r.session({ conducted: true });
  for (const background of [false, true]) {
    const { body } = await runCodeRest(r, w.sessionId, `return await cc.agent('x', { project: 'p' });`, { background });
    assert.deepEqual([body.ok, body.code], [false, 'TOOL_UNAVAILABLE_TO_CALLER']);
  }
  const { body } = await runCodeRest(r, w.sessionId, `return await cc['agent']('x', { project: 'p' });`);
  assert.equal(body.error.code, 'TOOL_UNAVAILABLE_TO_CALLER');
});
