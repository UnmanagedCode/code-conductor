// The rig for `cc.agent` tests: tests/relaunchCase.mjs's server, whose CLIs the
// test plays, a conductor, and a real background program that starts agents.
// Import ./shortSettle.mjs before this, so an agent is judged soon after its turn.
//
// This module is NOT named `*.test.mjs`, so run.mjs's discover() ignores it.

import { boot as bootRelaunch } from './relaunchCase.mjs';
import { startRun, parseRunWake } from './backgroundRunCase.mjs';
import { say, textOf, endTurn } from './playedCli.mjs';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { waitFor } from './poll.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { OPEN_LEASE } from './playbook-fixtures.mjs';

// Program source. `slot(promise)` settles to {ok, value} or {ok, error};
// `accepted(n)` waits until cc has taken n agent calls, so a program can fix
// the order they queue in.
const prelude = (dir) => `const { existsSync: __has } = await import('node:fs');
const accepted = async (n) => { while (!__has(${JSON.stringify(dir)} + '/' + n)) await new Promise((r) => setTimeout(r, 5)); };
const slot = async (p) => {
  try { return { ok: true, value: await p }; }
  catch (e) { return { ok: false, error: { name: e.name, message: e.message, ...e } }; }
};`;

let messages = 0;
export function write(inst, text) {
  say(inst.proc, { type: 'assistant', message: { id: `m-agent-${++messages}`, role: 'assistant', content: [{ type: 'text', text }] } });
}
// The CLI starts a turn nobody prompted just now: a follow-up, or a queued message's.
export function startTurn(inst) {
  say(inst.proc, { type: 'stream_event', event: { type: 'message_start', message: { id: `m-agent-${++messages}`, role: 'assistant', usage: { input_tokens: 1, output_tokens: 0 } } } });
}
// The agent's CLI writes `text` and ends its turn.
export function answer(inst, text) { write(inst, text); endTurn(inst); }
// The agent's CLI gives up on a failed model call, shaped as
// tests/fixtures/cli-result-404.json.
export function apiError(inst, status, text) {
  write(inst, text);
  say(inst.proc, { type: 'result', subtype: 'success', stop_reason: 'stop_sequence', is_error: true, api_error_status: status, result: text, duration_ms: 1, total_cost_usd: 0 });
}
// What the CLI answers an interrupt with.
export function interrupted(inst) {
  say(inst.proc, { type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 1, total_cost_usd: 0 });
}
// The agent's CLI calls one of its MCP tools, on the connection cc gave it: the result.
async function mcp(r, inst, method, params) {
  const res = await fetch(`${r.baseUrl}/mcp/${encodeURIComponent(inst.sessionId)}?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json()).result;
}
export const submit = (r, inst, args) => mcp(r, inst, 'tools/call', { name: 'submit_output', arguments: args });
export const toolNames = async (r, inst) => (await mcp(r, inst, 'tools/list')).tools.map((t) => t.name);
// The user texts cc wrote to a session's CLI.
export const prompts = (inst) => inst.proc.sent.filter((m) => m.type === 'user').map(textOf);
// The running background Bash jobs, as the CLI lists them.
export const jobs = (inst, ...titles) => say(inst.proc, {
  type: 'system', subtype: 'background_tasks_changed',
  tasks: titles.map((description, i) => ({ task_id: `job-${i}`, task_type: 'local_bash', description })),
});

// `cond` are the conductor's create fields, `server` bootServer's options.
export async function boot(t, { cond = {}, server = {} } = {}) {
  const r = await bootRelaunch(t, { eventLogLease: OPEN_LEASE, ...server });
  const c = await r.conductor(cond);
  const agents = () => [...r.instances.byId.values()].filter((i) => i.runId);
  // The agent whose first prompt starts with `prompt`, once it is in its turn.
  const agent = (prompt) => waitFor(
    () => agents().find((i) => i.status === 'turn' && prompts(i)[0]?.startsWith(prompt)),
    { label: `the agent for "${prompt}"` });
  // Every agent call cc took, in order, with the reply it got.
  const calls = [];
  const dir = await mkdtemp('cc-agent-calls-');
  const { runAgents } = r.instances;
  const start = runAgents.start.bind(runAgents);
  runAgents.start = (input) => {
    const call = { prompt: input.prompt, reply: null };
    const reply = start(input);
    void reply.then((x) => { call.reply = x; });
    writeFileSync(path.join(dir, String(calls.push(call))), '');
    return reply;
  };
  const run = (code, extra) => startRun(r, c.sessionId, `${prelude(dir)}\n${code}`, extra);
  // The run's one report. It must arrive with none of its agents left.
  const report = async () => {
    await waitFor(() => r.wakes().length >= 1, { label: 'the report' });
    const left = agents().map((i) => i.sessionId);
    const wake = parseRunWake(await r.deliveredOnce(c));
    return { ...wake, left, value: wake.meta.resultKind === 'json' ? JSON.parse(wake.result) : wake.result };
  };
  return { ...r, c, calls, agents, agent, run, report };
}
