// The notify_conductor MCP tool end to end: a session in its turn tells the
// conductor waiting on it something, through the caller identity in the
// `/mcp/<sessionId>` path. Who is woken when, and in what words, is
// tests/idle-wake-notify.test.mjs.
//
// Real server and real Instances; the test plays the CLI (a ControllableLauncher
// child per launch), so a turn stays open until the test ends it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, api, waitFor } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { listen, say, textOf } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { ensureConductProject, CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { NOTIFY_MESSAGE_MAX_CHARS } from '../src/idleSubscriptions.ts';
import { WORKER_TOOLS_POLICY } from '../src/settings.ts';
import { WAKE_CALLBACK_MARKER, parseWakeCallback } from '../shared/wakeCallback.ts';

let ctx, launcher;
before(async () => {
  launcher = new ControllableLauncher();
  const launch = launcher.launch.bind(launcher);
  launcher.launch = (spec) => { const child = launch(spec); listen(child); return child; };
  ctx = await bootServer({ claudeLauncher: launcher });
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'p' });
  await ensureConductProject();
});
after(async () => {
  for (const child of launcher.children) if (!child._exited) child.crash('test over');
  await ctx.close();
});

let rpcId = 0;
async function rpc(caller, method, params) {
  const path = caller ? `/mcp/${encodeURIComponent(caller.sessionId)}` : '/mcp';
  const res = await fetch(`${ctx.baseUrl}${path}?format=json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return res.json();
}
const notify = (caller, message) => rpc(caller, 'tools/call', { name: 'notify_conductor', arguments: { message } });

async function session(project, extra = {}) {
  const inst = await ctx.instances.create({ project, mode: 'bypassPermissions', ...extra });
  await waitFor(() => inst.status === 'idle' && inst.proc);
  return inst;
}
const conductor = (extra) => session(CONDUCT_PROJECT_NAME, extra);
// A session of `project` that a conductor spawned, in an open turn.
async function owned(project, extra = {}) {
  const cond = await conductor();
  const sender = await session(project, { conducted: true, callerInstanceId: cond.id, ...extra });
  await sender.prompt('go');
  assert.equal(sender.status, 'turn', 'premise: the sender is in its turn');
  return { cond, sender };
}
// The messages written to a session's CLI, parsed.
const messagesTo = (inst) => inst.proc.sent.map(textOf)
  .filter(text => text.includes(WAKE_CALLBACK_MARKER)).map(parseWakeCallback);

// Invariant: the tool is offered to, and works for, a worker and a conductor that
// is itself conducted; it answers while the sender's turn is still running, and
// leaves that turn running.
for (const [who, project] of [['a worker', 'p'], ['a section lead', CONDUCT_PROJECT_NAME]]) {
  test(`${who} is offered the tool and reaches its conductor mid-turn`, async () => {
    const { cond, sender } = await owned(project);
    const listed = (await rpc(sender, 'tools/list', {})).result.tools.map(t => t.name);
    assert.ok(listed.includes('notify_conductor'));
    const { result } = await notify(sender, 'the schema is wrong');
    assert.deepEqual(result.structuredContent, { delivered: 1, held: 0 });
    assert.equal(sender.status, 'turn', 'the sender keeps working');
    await waitFor(() => messagesTo(cond).length >= 1);
    await quiesceHub(ctx.instances._idleHub);
    assert.deepEqual(messagesTo(cond).map(m => [m.kind, m.body]), [['message', 'the schema is wrong']]);
    assert.ok(messagesTo(cond)[0].summary.includes(sender.sessionId));
  });
}

// Invariant: a call that names no session throws — the uncoded TOOL_ERROR result,
// not a delivery or a refusal with a code of its own.
test('an anonymous call errors', async () => {
  const { result } = await notify(null, 'hello');
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'TOOL_ERROR');
  assert.match(result.structuredContent.reason, /caller identity missing/);
});

// Invariant: plan mode does not stand in the way. The tool's own call succeeds,
// cc's PreToolUse check makes no decision about it, and a permission request the
// CLI raises for it is answered `allow` with nothing put to the user.
test('a sender in plan mode is not stopped or prompted', async () => {
  const { cond, sender } = await owned('p', { mode: 'plan' });
  assert.equal(sender.mode, 'plan', 'premise');
  const tool = 'mcp__code-conductor__notify_conductor';
  const input = { message: 'the plan needs a decision' };

  const hook = await api(ctx.baseUrl, 'POST', `/api/instances/${sender.id}/hook-callback?policy=${WORKER_TOOLS_POLICY}`, {
    hook_event_name: 'PreToolUse', tool_use_id: 'tu_notify', tool_name: tool, tool_input: input,
  });
  assert.equal(hook.status, 200);
  assert.deepEqual(hook.body, {});

  say(sender.proc, { type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: tool, input } });
  const answer = await waitFor(() => sender.proc.sent.find(m => m.response?.request_id === 'perm-1'));
  assert.deepEqual(answer.response.response, { behavior: 'allow', updatedInput: input });
  assert.equal(sender.ring.toArray().some(ev => ev.kind === 'user_question' || ev.kind === 'plan_request'), false);

  const { result } = await notify(sender, input.message);
  assert.deepEqual(result.structuredContent, { delivered: 1, held: 0 });
  await waitFor(() => messagesTo(cond).length >= 1);
});

// Invariant: a session nobody conducts is refused with a reason, whether it was
// started by hand or is itself a top-level conductor.
test('a session without a conductor is refused with NO_CONDUCTOR', async (t) => {
  for (const [who, start] of [['started by hand', () => session('p')], ['a top-level conductor', () => conductor()]]) {
    await t.test(who, async () => {
      const inst = await start();
      await inst.prompt('go');
      const { result } = await notify(inst, 'anyone?');
      assert.equal(result.isError, true);
      const { ok, code, sessionId, reason } = result.structuredContent;
      assert.deepEqual({ ok, code, sessionId }, { ok: false, code: 'NO_CONDUCTOR', sessionId: inst.sessionId });
      assert.ok(reason);
    });
  }
});

// Invariant: a blank or over-long message is refused by the schema (ARGS_INVALID)
// before anything is sent, the over-long one naming the limit; one exactly at the limit arrives whole.
test('blank and over-long messages are refused; one at the limit arrives whole', async (t) => {
  const { cond, sender } = await owned('p');
  const cases = { empty: ['', /message/], blank: [' \n\t ', /message/],
    'over the limit': ['x'.repeat(NOTIFY_MESSAGE_MAX_CHARS + 1), new RegExp(String(NOTIFY_MESSAGE_MAX_CHARS))] };
  for (const [name, [message, says]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const body = await notify(sender, message);
      assert.equal(body.error?.data?.code, 'ARGS_INVALID', JSON.stringify(body));
      assert.match(body.error.data.reason, says);
      await quiesceHub(ctx.instances._idleHub);
      assert.equal(messagesTo(cond).length, 0);
    });
  }
  await t.test('at the limit', async () => {
    const message = `a${'\n\nb'.repeat(NOTIFY_MESSAGE_MAX_CHARS)}`.slice(0, NOTIFY_MESSAGE_MAX_CHARS);
    assert.deepEqual((await notify(sender, message)).result.structuredContent, { delivered: 1, held: 0 });
    await waitFor(() => messagesTo(cond).length >= 1);
    assert.equal(messagesTo(cond)[0].body, message);
  });
});
