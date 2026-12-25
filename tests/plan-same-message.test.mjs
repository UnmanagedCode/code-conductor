// A plan-file Write and its ExitPlanMode in ONE assistant message: both blocks
// finish streaming before the CLI has run either, so the plan card waits for the
// CLI's `can_use_tool` request, which carries the plan being submitted. These
// pin what a card shows and when it goes out (src/planFile.ts, HeldPlans).

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, driveTurn, settle } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-exit-plan-same-message.json');
const V1 = '# Plan\n- Paint the shed green\n';
const V2 = '# Plan\n- Paint the shed blue\n- Then the fence\n';

let ctx, instances, home, planFile;
before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  // Named, never written by the fake CLI: whatever is on disk is not the plan.
  planFile = path.join(home, '.claude', 'plans', 'shed.md');
  process.env.FAKE_PLAN_FILE = planFile;
});
afterEach(async () => {
  await instances.shutdown();
  await rmrf(home);
  delete process.env.FAKE_PLAN_FILE;
});

let nextRpcId = 1;
async function callTool(name, args) {
  const res = await fetch(`${ctx.baseUrl}/mcp?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextRpcId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result } = await res.json();
  assert.ok(result && !result.isError, `${name}: ${JSON.stringify(result)}`);
  return result.content.map(c => c.text);
}

async function spawn(project = 'p', mode = 'plan') {
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode });
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  return inst;
}

const events = (inst) => inst.ring.toArray();
const cards = (inst) => events(inst).filter(ev => ev.kind === 'plan_request');
const turn = (inst, text) => driveTurn(instances, inst.sessionId, () => inst.prompt(text));
const feed = (inst, frame) => inst._handleStdoutLine(JSON.stringify(frame));
const toolResult = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'denied', is_error: true }] } });
const canUseTool = (id, input) => ({ type: 'control_request', request_id: `ct_${id}`, request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: id, input } });
const turnEnd = { type: 'result', subtype: 'success', stop_reason: 'end_turn', duration_ms: 1, total_cost_usd: 0, is_error: false };

// Drives to the state between the ExitPlanMode block's end and whatever the CLI
// sends next.
async function held() {
  const inst = await spawn();
  await inst.prompt('hold open');
  await waitFor(() => events(inst).some(ev => ev.kind === 'tool_use' && ev.name === 'ExitPlanMode'));
  await settle();
  assert.equal(cards(inst).length, 0, 'premise: no card before the CLI submits the plan');
  return inst;
}

// Every subscriber-visible event from here on, in order.
function record(inst) {
  const seen = [];
  inst.on('event', (ev) => seen.push({ ev, status: inst.status }));
  return seen;
}

test('a first plan shows its full text though the plan file does not exist', async () => {
  const inst = await spawn();
  await turn(inst, 'write the first plan');
  assert.equal(existsSync(planFile), false, 'premise');
  assert.deepEqual(cards(inst).map(c => [c.toolUseId, c.plan, c.planPath]), [['tu_sm_exit_1', V1, planFile]]);
  const kinds = events(inst).map(ev => ev.kind);
  assert.ok(kinds.indexOf('plan_request') < kinds.indexOf('turn_end'));
});

test('a revised plan shows the new text while the file and the CLI envelope hold the old one', async () => {
  const inst = await spawn();
  await turn(inst, 'write the first plan');
  await fs.mkdir(path.dirname(planFile), { recursive: true });
  await fs.writeFile(planFile, V1);
  await turn(inst, 'revise the plan');
  assert.deepEqual(cards(inst).map(c => [c.toolUseId, c.plan]), [['tu_sm_exit_1', V1], ['tu_sm_exit_2', V2]]);
});

test('get_recent_messages and a forward carry the submitted text', async () => {
  const inst = await spawn();
  const target = await spawn('q', 'bypassPermissions');
  const prompts = [];
  target.prompt = async (text) => { prompts.push(text); };
  for (const [text, plan] of [['write the first plan', V1], ['revise the plan', V2]]) {
    await turn(inst, text);
    const body = `--- plan · saved to ${planFile} ---\n${plan}`;
    const [, message] = await callTool('get_recent_messages', { sessionId: inst.sessionId });
    assert.ok(message.endsWith(body), message);
    await callTool('send_prompt', { sessionId: target.sessionId, forward: { sessionId: inst.sessionId }, text: 'go' });
    assert.ok(prompts.at(-1).includes(body), prompts.at(-1));
  }
});

test('the request\'s plan and path win over the recorded Write', async () => {
  const inst = await held();
  feed(inst, canUseTool('tu_sm_exit_3', { plan: 'edited outside the Write', planFilePath: '/elsewhere/.claude/plans/x.md' }));
  assert.deepEqual(cards(inst).map(c => [c.plan, c.planPath]), [['edited outside the Write', '/elsewhere/.claude/plans/x.md']]);
});

test('a request that carries no plan leaves the recorded Write on the card', async () => {
  const inst = await held();
  feed(inst, canUseTool('tu_sm_exit_3', {}));
  assert.deepEqual(cards(inst).map(c => [c.plan, c.planPath]), [[V1, planFile]]);
});

test('a request for another call releases nothing', async () => {
  const inst = await held();
  feed(inst, canUseTool('tu_other', { plan: 'not this one' }));
  feed(inst, toolResult('tu_other'));
  assert.equal(cards(inst).length, 0);
  feed(inst, canUseTool('tu_sm_exit_3', { plan: V1, planFilePath: planFile }));
  assert.deepEqual(cards(inst).map(c => c.plan), [V1]);
});

test('the card goes out once, whatever follows the release', async (t) => {
  const releases = {
    can_use_tool: canUseTool('tu_sm_exit_3', { plan: V1, planFilePath: planFile }),
    tool_result: toolResult('tu_sm_exit_3'),
  };
  for (const name of Object.keys(releases)) {
    await t.test(name, async () => {
      const inst = await held();
      feed(inst, releases[name]);
      assert.equal(cards(inst).length, 1);
      feed(inst, canUseTool('tu_sm_exit_3', { plan: V1, planFilePath: planFile }));
      feed(inst, toolResult('tu_sm_exit_3'));
      feed(inst, turnEnd);
      await inst.kill();
      assert.equal(cards(inst).length, 1);
    });
  }
});

test('without a request, the tool_result releases the card ahead of itself', async () => {
  const inst = await held();
  const seen = record(inst);
  feed(inst, toolResult('tu_sm_exit_3'));
  assert.deepEqual(seen.map(s => s.ev.kind), ['plan_request', 'tool_result']);
  assert.equal(seen[0].ev.plan, V1);
  assert.equal(seen[0].ev.planPath, planFile);
});

test('without a request or a result, turn_end releases the card before the turn is over', async () => {
  const inst = await held();
  const seen = record(inst);
  feed(inst, turnEnd);
  assert.deepEqual(seen.map(s => [s.ev.kind, s.status]), [['plan_request', 'turn'], ['turn_end', 'idle']]);
  assert.equal(seen[0].ev.plan, V1);
  assert.equal(inst.summary().awaitingUser, 'plan');
});

test('a forced interrupt releases the card once, and does not auto-approve it', async (t) => {
  for (const [name, afterStop] of [
    ['the turn just ends', () => {}],
    ['the CLI had already asked', (inst) => feed(inst, canUseTool('tu_sm_exit_3', { plan: V1, planFilePath: planFile }))],
  ]) {
    await t.test(name, async () => {
      const inst = await held();
      inst.setAutoApprovePlan(true);
      const stopped = inst.interrupt({ force: true });
      afterStop(inst);
      await stopped;
      await waitFor(() => events(inst).some(ev => ev.kind === 'turn_end'));
      await settle();
      assert.deepEqual(cards(inst).map(c => [c.plan, c.autoApproved]), [[V1, undefined]]);
      assert.equal(inst.mode, 'plan');
      assert.equal(events(inst).filter(ev => ev.kind === 'user_echo').length, 1, 'no approval prompt restarts the stopped work');
      assert.equal(inst.summary().awaitingUser, 'plan');
    });
  }
});

const echoes = (inst) => events(inst).filter(ev => ev.kind === 'user_echo').length;
const askExit = (inst) => feed(inst, canUseTool('tu_sm_exit_3', { plan: V1, planFilePath: planFile }));

test('a soft stop still waiting for its boundary keeps a plan from being auto-approved, that turn only', async () => {
  const inst = await held();
  inst.setAutoApprovePlan(true);
  await inst.interrupt();
  assert.equal(inst.interrupting && !inst._interruptFired, true, 'premise: armed, not sent');
  askExit(inst);
  await settle();
  assert.deepEqual(cards(inst).map(c => c.autoApproved), [undefined]);
  assert.equal(inst.mode, 'plan');
  assert.equal(echoes(inst), 1);
  assert.equal(inst.summary().awaitingUser, 'plan');

  // Both tools return, so the stop goes out and ends the turn.
  feed(inst, toolResult('tu_sm_write_3'));
  feed(inst, toolResult('tu_sm_exit_3'));
  await waitFor(() => inst.status === 'idle');
  await inst.prompt('write the first plan');
  await waitFor(() => inst.mode === 'bypassPermissions');
  assert.deepEqual(cards(inst).map(c => [c.toolUseId, c.autoApproved]), [['tu_sm_exit_3', undefined], ['tu_sm_exit_1', true]]);
});

test('a commanded kill keeps a plan released before the exit from being auto-approved', async () => {
  const inst = await held();
  inst.setAutoApprovePlan(true);
  const killed = inst.kill();
  askExit(inst);
  await killed;
  assert.deepEqual(cards(inst).map(c => c.autoApproved), [undefined]);
  assert.equal(inst.mode, 'plan');
  assert.equal(echoes(inst), 1);
});

test('a stop that lands after the release but before the approval is sent cancels the approval', async (t) => {
  const windows = {
    'ahead of the mode change': async (inst) => {
      inst.on('event', (ev) => { if (ev.kind === 'plan_request') inst.interrupt(); });
      askExit(inst);
    },
    'while the mode change is under way': async (inst) => {
      askExit(inst);
      await Promise.resolve();
      assert.ok([...inst._pending.values()].length > 0, 'premise: the mode change is unanswered');
      await inst.interrupt();
    },
  };
  for (const [name, stop] of Object.entries(windows)) {
    await t.test(name, async () => {
      const inst = await held();
      inst.setAutoApprovePlan(true);
      await stop(inst);
      const cancelled = () => events(inst).some(ev => ev.kind === 'system' && ev.subtype === 'stderr' && /auto-approve/.test(ev.data.line));
      await waitFor(() => cancelled() || echoes(inst) > 1);
      assert.equal(echoes(inst), 1, 'no approval prompt');
      assert.equal(inst.mode, 'plan');
    });
  }
});

test('two ExitPlanMode calls in one message are each released once, by their own request', async () => {
  const inst = await held();
  for (const event of [
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_second', name: 'ExitPlanMode', input: {} } },
    { type: 'content_block_stop', index: 2 },
  ]) feed(inst, { type: 'stream_event', event });
  const shown = () => cards(inst).map(c => [c.toolUseId, c.plan]);
  assert.deepEqual(shown(), []);
  feed(inst, canUseTool('tu_sm_exit_3', { plan: 'first text', planFilePath: planFile }));
  assert.deepEqual(shown(), [['tu_sm_exit_3', 'first text']]);
  feed(inst, canUseTool('tu_second', { plan: 'second text', planFilePath: planFile }));
  const both = [['tu_sm_exit_3', 'first text'], ['tu_second', 'second text']];
  assert.deepEqual(shown(), both);
  feed(inst, toolResult('tu_sm_exit_3'));
  feed(inst, toolResult('tu_second'));
  feed(inst, turnEnd);
  assert.deepEqual(shown(), both);
});

test('a process exit releases the card before the exit is announced', async () => {
  const inst = await held();
  const seen = record(inst);
  await inst.kill();
  const kinds = seen.map(s => (s.ev.kind === 'system' ? s.ev.subtype : s.ev.kind));
  assert.equal(kinds.filter(k => k === 'plan_request').length, 1);
  assert.ok(kinds.indexOf('plan_request') < kinds.indexOf('exit'), kinds.join());
});

test('an ExitPlanMode read after the process exited is not held', async () => {
  const inst = await spawn();
  await inst.prompt('hold open');
  await waitFor(() => events(inst).some(ev => ev.kind === 'tool_use' && ev.name === 'ExitPlanMode'));
  await inst.kill();
  const before = cards(inst).length;
  for (const event of [
    { type: 'message_start', message: { id: 'msg_late', role: 'assistant' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_late', name: 'ExitPlanMode', input: {} } },
    { type: 'content_block_stop', index: 0 },
  ]) inst._handleStdoutLine(JSON.stringify({ type: 'stream_event', event }), true);
  assert.deepEqual(cards(inst).slice(before).map(c => c.toolUseId), ['tu_late']);
});

test('a resume wipe drops a held card, leaving it to the replay', async () => {
  const inst = await held();
  inst._wipeForResume();
  feed(inst, turnEnd);
  assert.equal(cards(inst).length, 0);
});
