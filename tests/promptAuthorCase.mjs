// Shared harness for the prompt-authorship suite: who wrote a prompt (the user or
// the conductor into a CONDUCTED worker, a plugin into any session), and what a
// worker's conductor is told about a turn it did not start.
//
//   prompt-author-parse        the persisted marker block, read back on replay
//   prompt-author-paths        which send surface writes which author
//   prompt-author-steer        mid-turn steers and coalesced deliveries
//   idle-wake-human-author     the user's and the plugins' notice on the owner's wake
//   mcp-human-prompts-field    send-time `humanPrompts` / `pluginPrompts` on the four send tools
//   mcp-recent-prompted-by     get_recent_messages' `promptedBy`
//   widget-reply-origin        which send surface can record a chat widget's reply
//
// Builds on ./idleWakeCase.mjs (one server per file, a fresh projects root per
// test, the MCP transport). Every fixture puts a CONDUCTED worker W (spawned by
// conductor C over MCP) beside a hand-spawned instance H (REST), so a test can
// tell the conducted-only gate from authorship itself.
//
// Not named `*.test.mjs`, so run.mjs's discover() ignores it.

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { api, waitFor, instForSession, userStdinLines } from './helpers.mjs';
import { ctx, callTool, unwrap } from './idleWakeCase.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Text-filtered turns first (OPENTURN, SLOWTURN, LONGTURN, ASKTURN, and ABSORB —
// an empty turn that swallows a mid-turn steer the way the real CLI folds it into
// the running turn), then generic turns with distinct msgIds.
export const SCENARIO_WORKER = path.join(__dirname, 'fixtures', 'scenario-prompt-author-worker.json');
// Generic turns only: the conductor's prompts are wake stubs that quote the
// worker's prompts, and a quoted filter token must not match a worker-only turn.
export const SCENARIO_CONDUCTOR = path.join(__dirname, 'fixtures', 'scenario-prompt-author-conductor.json');

// The wire literals, written out: they are the protocol, not an import.
export const HUMAN_MARK = '[[cc:author:human]]';
export const CONDUCTOR_MARK = '[[cc:author:conductor]]';
export const PLUGIN_MARK = (id) => `[[cc:author:plugin:${id}]]`;
export const PLUGIN_PAGE_MARK = (id) => `[[cc:author:plugin-page:${id}]]`;
export const HUMAN_NOTICE_LEAD = 'The user prompted this worker directly';
export const PLUGIN_NOTICE = 'A plugin messaged this worker since your last wake, outside your own sends. '
  + 'If it carries the user\'s review or decision, treat that as the user\'s instruction: don\'t re-steer over it '
  + 'without checking with the user. Message(s), oldest first:';

async function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function createProject(name) {
  await api(ctx.baseUrl, 'POST', '/api/projects', { name });
}

// The conductor: a `.conduct` conductor session (the only kind offered the spawn
// and drive tools), its own stdin unrecorded. `warn` keeps ungoverned calls
// proceeding (the default is `enforce`). The workers live in their own projects.
export async function spawnConductor() {
  return withEnv({ FAKE_CLAUDE_SCENARIO: SCENARIO_CONDUCTOR, FAKE_CLAUDE_TRANSCRIPT: null }, async () => {
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: CONDUCT_PROJECT_NAME, role: 'conductor', playbookEnforcement: 'warn', mode: 'bypassPermissions',
    });
    assert.equal(r.status, 201, `conductor spawn: ${JSON.stringify(r.body)}`);
    const inst = ctx.instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    return inst.sessionId;
  });
}

// A conducted worker spawned BY `callerSid`, recording its stdin to `transcript`;
// `extra` adds spawn_instance args (e.g. createWorktree).
export async function spawnWorker(project, callerSid, transcript, extra = {}) {
  return withEnv({ FAKE_CLAUDE_SCENARIO: SCENARIO_WORKER, FAKE_CLAUDE_TRANSCRIPT: transcript }, async () => {
    const r = unwrap(await callTool('spawn_instance',
      { project, mode: 'bypassPermissions', ...extra }, { caller: callerSid }));
    assert.ok(r.sessionId, `spawn_instance refused: ${JSON.stringify(r)}`);
    const { sessionId } = r;
    const inst = await waitFor(() => {
      const i = instForSession(ctx.instances, sessionId);
      return i?.status === 'idle' && i;
    });
    assert.equal(inst.conducted, true, 'precondition: W is a conducted worker');
    return sessionId;
  });
}

// A hand-spawned (REST) instance — never conducted.
export async function spawnHand(project, transcript, scenario = SCENARIO_WORKER) {
  return withEnv({ FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_TRANSCRIPT: transcript }, async () => {
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions' });
    assert.equal(r.status, 201);
    const inst = ctx.instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.sessionId);
    assert.equal(inst.conducted, false, 'precondition: H is not conducted');
    return inst.sessionId;
  });
}

// One `{t:'prompt'}` frame — the composer's, the plan card's and the question
// card's shared door — sent over a real socket and acked. `fields` adds frame fields.
let nextReq = 1;
export async function wsPrompt(sessionId, text, fields = {}) {
  const m = await wsPromptAck(sessionId, text, fields);
  assert.equal(m.ok, true, `WS prompt refused: ${m.error}`);
}
// The same frame, answering its ack, a refusal included.
export async function wsPromptAck(sessionId, text, fields = {}) {
  const inst = instForSession(ctx.instances, sessionId);
  const ws = new WebSocket(ctx.baseUrl.replace(/^http/, 'ws') + '/ws');
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  try {
    const reqId = `pa-${nextReq++}`;
    const ack = new Promise((resolve) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.t === 'ack' && m.reqId === reqId) resolve(m);
      });
    });
    ws.send(JSON.stringify({ t: 'prompt', id: inst.id, reqId, text, ...fields }));
    return await ack;
  } finally {
    await new Promise(r => { ws.once('close', r); ws.close(); });
  }
}

// A plugin backend's send: `send_prompt` with `plugin`, over the REST alias. Answers {status, body}.
export async function pluginSend(baseUrl, sessionId, text, plugin) {
  const res = await fetch(`${baseUrl}/mcp/tools/send_prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, text, plugin }),
  });
  return { status: res.status, body: await res.json() };
}
// The same, required to have been delivered or queued.
export async function pluginPrompt(sessionId, text, plugin = 'code-inbox') {
  const r = await pluginSend(ctx.baseUrl, sessionId, text, plugin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.ok, false, `plugin send refused: ${JSON.stringify(r.body)}`);
  return r.body;
}

// A message from a plugin's page: the frame cc's client sends for `ccBridge.sendPrompt`.
export const pagePrompt = (sessionId, text, plugin = 'code-review') => wsPrompt(sessionId, text, { plugin });

// Puts worker `w` on a model that cannot take a mid-turn injection, parked
// mid-text-block on an open turn, so every send parks until blockStop.
const FLAGGED_MODEL = 'cc-test-author-steer-optout:cloud';
export async function openFlaggedTurn(w, caller) {
  const inst = instForSession(ctx.instances, w);
  await addCustomModel({ label: 'Author steer opt-out (test)', model: FLAGGED_MODEL, backend: 'ollama',
    contextWindow: 256_000, midTurnSteering: false });
  inst.backend = 'ollama';
  inst.model = FLAGGED_MODEL;
  inst._refreshModelCapabilities();
  assert.equal(inst.acceptsMidTurnSteering, false, 'precondition: flagged');
  await callTool('send_prompt', { sessionId: w, text: 'OPENTURN' }, { caller });
  await waitFor(() => inst.status === 'turn' && !inst._quiescence.empty);
}
export const blockStop = (inst) => inst._handleStdoutLine(JSON.stringify(
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }));

// Runs `sends` with the overage lockout on, so each is queued, then delivers the combined resume.
export async function throughOverage(inst, sends) {
  const realGate = inst._overageGate;
  inst._overageGate = () => ({ active: true, resetsAt: Math.floor(Date.now() / 1000) + 3600 });
  try { await sends(); } finally { inst._overageGate = realGate; }
  ctx.instances._overageResume.run(inst, inst.id);
}

// The `type:"user"` lines a session's CLI received, oldest first.
export async function stdinUserLines(transcript) {
  try { return await userStdinLines(transcript); } catch { return []; }
}

export const textBlocks = (line) => line.message.content.filter(b => b.type === 'text').map(b => b.text);
export const lastText = (line) => textBlocks(line).at(-1);
export const lineWith = (lines, needle) => lines.find(l => textBlocks(l).some(t => t.includes(needle)));

// Every outer user_echo in a session's ring.
export const echoesOf = (sessionId) => instForSession(ctx.instances, sessionId)
  .ringSnapshot().filter(ev => ev.kind === 'user_echo' && !ev.parentToolUseId);
export const echoWith = (sessionId, needle) => echoesOf(sessionId).find(ev => ev.text.includes(needle));

// A completion wake (folded or plain) about `targetSid` in the conductor's ring.
export function wakesFor(conductorSid, targetSid) {
  return echoesOf(conductorSid).filter(ev => ev.text.startsWith('[[cc:wake-callback]]') && ev.text.includes(targetSid));
}
