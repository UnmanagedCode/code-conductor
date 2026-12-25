// awaitingUser on a live, hand-spawned session (bootServer + the fake CLI):
// what sets it, what clears it, what must NOT clear it, that a conducted worker
// never carries it, that a resume hydrates it from the transcript and the
// history replay does not wipe it, and that every surface reports it.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, seedSessionJsonl, instForSession } from './helpers.mjs';
import { localPlace } from '../src/projects.ts';
import { sendPrompt } from '../src/mcp/handlers.ts';
import { markPlainStub } from '../shared/wakeCallback.ts';
import { buildRenewSeed } from '../shared/renewSeed.ts';
import { RESUME_TEXT, buildWorkersResumeText } from '../src/resumeRestart.ts';
import { buildRenewRequest } from '../src/sessionRenew.ts';
import { pluginSend, SCENARIO_WORKER, PLUGIN_MARK, PLUGIN_PAGE_MARK } from './promptAuthorCase.mjs';
import { mintPublicId, recordRotation } from '../src/sessionLineage.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fx = (f) => path.join(__dirname, 'fixtures', f);
const TEXT_ASK = fx('scenario-text-ask.json');
const TEXT_ASK_RECONCILED = fx('scenario-text-ask-reconciled.json');
const TEXT_NO_ASK = fx('scenario-text-no-ask.json');
const Q_STREAM = fx('scenario-canusetool-question.json');
const Q_RECONCILED = fx('scenario-ask-user-question-inline-reconciled.json');
const PLAN_STREAM = fx('scenario-exit-plan-inline.json');
const PLAN_RECONCILED = fx('scenario-exit-plan-inline-reconciled.json');

let ctx;
before(async () => { ctx = await bootServer({ scenarioPath: TEXT_ASK }); });
after(async () => { await ctx.close(); });
afterEach(async () => { await ctx.instances.shutdown(); });

let n = 0;
const ask = (inst) => [inst.summary().awaitingUser, inst.summary().awaitingUserSource];

async function spawnHand(scenario, extra = {}) {
  const project = `au-live-${++n}`;
  process.env.FAKE_CLAUDE_SCENARIO = scenario;
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', persistent: true, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = ctx.instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.sessionId);
  return inst;
}

// Every awaitingUser value the instance ever broadcast — "never set" is a claim
// about the whole run, not the end state.
function watchAsks(inst) {
  const seen = [];
  const on = (s) => { if (s.id === inst.id) seen.push(s.awaitingUser); };
  ctx.instances.on('status', on);
  return { seen, stop: () => ctx.instances.off('status', on) };
}

async function turn(inst, text) {
  await inst.prompt(text);
  await waitFor(() => inst.status === 'idle');
}

async function askedWithText() {
  const inst = await spawnHand(TEXT_ASK);
  await turn(inst, 'do the first pass');
  assert.deepEqual(ask(inst), ['question', 'text'], 'premise: the turn ended asking');
  return inst;
}

function wsClient(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch { /* not JSON */ } });
    ws.once('open', () => resolve({
      send(obj) { ws.send(JSON.stringify(obj)); },
      wait(p) { return waitFor(() => messages.find(p)); },
      close() { return new Promise(r => { ws.once('close', r); ws.close(); }); },
    }));
  });
}

async function wsPrompt(inst, text, fields = {}) {
  const c = await wsClient(ctx.wsUrl);
  try {
    c.send({ t: 'prompt', id: inst.id, text, reqId: 'r1', ...fields });
    await c.wait(m => m.t === 'ack' || m.reqId === 'r1');
  } finally { await c.close(); }
}

async function mcpText(name, args) {
  const res = await fetch(ctx.baseUrl + '/mcp?format=text', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  assert.ok(body.result, JSON.stringify(body));
  return body.result.content[0].text;
}

// ── What sets it ─────────────────────────────────────────────────────────

test('sets: a tool ask from either arm, a text ask from either arm; a plain ending sets nothing', async (t) => {
  for (const [label, scenario, want] of [
    ['streamed AskUserQuestion', Q_STREAM, ['question', 'tool']],
    ['reconciled-only AskUserQuestion', Q_RECONCILED, ['question', 'tool']],
    ['streamed ExitPlanMode', PLAN_STREAM, ['plan', 'tool']],
    ['reconciled-only ExitPlanMode', PLAN_RECONCILED, ['plan', 'tool']],
    ['text ask, streamed deltas', TEXT_ASK, ['question', 'text']],
    ['text ask, envelope only', TEXT_ASK_RECONCILED, ['question', 'text']],
    ['no ask', TEXT_NO_ASK, [null, null]],
  ]) {
    await t.test(label, async () => {
      const inst = await spawnHand(scenario);
      await turn(inst, 'go');
      assert.deepEqual(ask(inst), want);
    });
  }
});

test('sets nothing, ever: a plan the server auto-approves (both arms)', async (t) => {
  for (const [label, scenario] of [['streamed', PLAN_STREAM], ['reconciled-only', PLAN_RECONCILED]]) {
    await t.test(label, async () => {
      const inst = await spawnHand(scenario, { mode: 'plan', autoApprovePlan: true });
      const w = watchAsks(inst);
      try {
        await inst.prompt('plan it');
        // The streamed arm's plan_request is what the gate annotates; the
        // reconciled-only envelope carries the ExitPlanMode with no such event.
        await waitFor(() => inst.ringSnapshot().some(e =>
          (e.kind === 'plan_request' && e.autoApproved)
          || (e.kind === 'assistant_message' && e.message?.content?.some(b => b.name === 'ExitPlanMode'))));
        // Streamed: the approval opens a turn the one-turn fixture never ends.
        await waitFor(() => inst.status === 'idle' || inst.ringSnapshot().some(e => e.kind === 'plan_request'));
        assert.ok(!w.seen.includes('plan'), `awaitingUser was never 'plan' (saw ${JSON.stringify(w.seen)})`);
        assert.equal(ask(inst)[0], null);
      } finally { w.stop(); }
    });
  }
});

test('a conducted worker never carries the flag', async () => {
  const project = `au-live-${++n}`;
  process.env.FAKE_CLAUDE_SCENARIO = Q_STREAM;
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const inst = await ctx.instances.create({ project, mode: 'bypassPermissions', conducted: true });
  await waitFor(() => inst.status === 'idle');
  const w = watchAsks(inst);
  try {
    await inst.prompt('ask me');
    await waitFor(() => inst.ringSnapshot().some(e => e.kind === 'user_question'));
    await waitFor(() => inst.status === 'idle');
    assert.deepEqual(ask(inst), [null, null]);
    assert.ok(w.seen.every(v => v == null), 'and it never broadcast one');
  } finally { w.stop(); }
});

// ── What clears it, and what must not ────────────────────────────────────

test('clears: a WS prompt frame (the composer and both answer cards)', async () => {
  const inst = await askedWithText();
  await wsPrompt(inst, 'yes, continue');
  await waitFor(() => ask(inst)[0] === null);
});

test('clears — the stated limit: a plain MCP send_prompt reads as a real user message', async () => {
  const inst = await askedWithText();
  const driver = await spawnHand(TEXT_NO_ASK);
  const r = await sendPrompt({ sessionId: inst.sessionId, text: 'yes' }, { instances: ctx.instances, callerId: driver.sessionId });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  await waitFor(() => ask(inst)[0] === null);
});

test('does NOT clear: every server-injected turn delivered to the session', async (t) => {
  const cases = {
    // Instance.prompt is the one path each of these reaches the session by —
    // the idle hub (wake / heartbeat), SessionRenewController (reseed),
    // resumeRestart (restart notice) and renew_session's request.
    // deliver(caller, target): the CALLER (our session) is the one woken.
    'wake callback': (inst, driver) => ctx.instances._idleHub.deliver(inst.id, driver.id, {}),
    'heartbeat': (inst, driver) => ctx.instances._idleHub.deliver(inst.id, driver.id, { timedOut: true }),
    'plain wake stub': (inst) => inst.prompt(markPlainStub('session x was INTERRUPTED'), [], { internal: true }),
    'renew reseed': (inst) => inst.prompt(buildRenewSeed({ summary: '## Live work roster\n- none', stateBlock: 'state' }), [], { internal: true }),
    'renew request': (inst) => inst.prompt(buildRenewRequest()),
    'restart notice': (inst) => inst.prompt(RESUME_TEXT),
    'restart notice with workers': (inst) => inst.prompt(buildWorkersResumeText('root', [{ project: 'p', sessionId: 's1', worktreeName: null, parentSessionId: 'root' }])),
    'forwarded output (send_prompt forward)': async (inst, driver) => {
      const r = await sendPrompt({ sessionId: inst.sessionId, text: 'review it', forward: { sessionId: driver.sessionId } },
        { instances: ctx.instances, callerId: driver.sessionId });
      assert.notEqual(r?.ok, false, JSON.stringify(r));
    },
    'setEffort': (inst) => inst.setEffort('high'),
  };
  for (const [label, deliver] of Object.entries(cases)) {
    await t.test(label, async () => {
      const inst = await askedWithText();
      const driver = await spawnHand(TEXT_NO_ASK);
      await turn(driver, 'produce output'); // something forwardable
      const echoes = inst.ringSnapshot().filter(e => e.kind === 'user_echo').length;
      await deliver(inst, driver);
      await waitFor(() => inst.ringSnapshot().filter(e => e.kind === 'user_echo').length > echoes);
      await waitFor(() => inst.status === 'idle');
      assert.deepEqual(ask(inst), ['question', 'text'], `${label} must leave the ask in place`);
    });
  }
});

// ── A plugin's message ───────────────────────────────────────────────────

async function fromPluginBackend(inst, text) {
  const r = await pluginSend(ctx.baseUrl, inst.sessionId, text, 'code-inbox');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.ok, false, JSON.stringify(r.body));
  await waitFor(() => inst.ringSnapshot().some(e => e.kind === 'user_echo' && e.text === text));
}

test('does NOT clear: a plugin backend\'s send_prompt, for each kind of ask', async (t) => {
  for (const [label, scenario, want] of [
    ['text ask', TEXT_ASK, ['question', 'text']],
    ['tool question', Q_STREAM, ['question', 'tool']],
    ['plan', PLAN_STREAM, ['plan', 'tool']],
  ]) {
    await t.test(label, async () => {
      const inst = await spawnHand(scenario);
      await turn(inst, 'go');
      assert.deepEqual(ask(inst), want, 'premise: the turn ended asking');
      await fromPluginBackend(inst, 'you have mail');
      assert.deepEqual(ask(inst), want);
    });
  }
});

test('clears: a prompt frame from a plugin\'s page, for each kind of ask', async (t) => {
  for (const [label, scenario, want] of [
    ['text ask', TEXT_ASK, ['question', 'text']],
    ['tool question', Q_STREAM, ['question', 'tool']],
    ['plan', PLAN_STREAM, ['plan', 'tool']],
  ]) {
    await t.test(label, async () => {
      const inst = await spawnHand(scenario);
      await turn(inst, 'go');
      assert.deepEqual(ask(inst), want, 'premise: the turn ended asking');
      await wsPrompt(inst, 'the review is in', { plugin: 'code-review' });
      assert.equal(inst.ringSnapshot().findLast(e => e.kind === 'user_echo').author, 'plugin-page:code-review', 'premise: marked');
      assert.deepEqual(ask(inst), [null, null]);
    });
  }
});

test('does NOT clear: a plugin backend\'s send_prompt steered into a running turn', async () => {
  const inst = await spawnHand(SCENARIO_WORKER);
  await turn(inst, 'ASKTURN');
  assert.deepEqual(ask(inst), ['question', 'tool'], 'premise: waiting');
  await inst.prompt(markPlainStub('SLOWTURN session x finished'), [], { internal: true });
  assert.equal(inst.status, 'turn', 'premise: a turn is running');
  await fromPluginBackend(inst, 'ABSORB you have mail');
  assert.equal(inst.status, 'turn', 'premise: the message landed mid-turn');
  await waitFor(() => inst.status === 'idle');
  assert.deepEqual(ask(inst), ['question', 'tool']);
});

test('a resume after a plugin message: a backend\'s left the ask open, a page\'s ended it', async (t) => {
  for (const [label, mark, want] of [
    ['backend', PLUGIN_MARK('code-inbox'), ['question', 'tool']],
    ['page', PLUGIN_PAGE_MARK('code-review'), [null, null]],
  ]) {
    await t.test(label, async () => {
      const inst = await resumed([
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'real prompt' }] } },
        { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tq', name: 'AskUserQuestion', input: { questions: [{ question: 'q' }] } }], stop_reason: 'tool_use' } },
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'from a plugin' }, { type: 'text', text: mark }] } },
        { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Noted.' }], stop_reason: 'end_turn' } },
      ]);
      assert.ok(inst.ringSnapshot().some(e => e.kind === 'user_echo' && e.text === 'from a plugin'), 'premise: the replay re-emitted it');
      assert.deepEqual(ask(inst), want);
    });
  }
});

// A session resumed from a transcript holding `records`, once its history is replayed.
async function resumed(records) {
  const project = `au-live-${++n}`;
  process.env.FAKE_CLAUDE_SCENARIO = TEXT_NO_ASK;
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const sid = `cc00dd11-0000-4000-8000-${String(n).padStart(12, '0')}`;
  await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, project)), sid, records);
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', resume: sid });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = ctx.instances.get(r.body.id);
  await waitFor(() => inst.ringSnapshot().some(e => e.kind === 'system' && e.subtype === 'history_replayed'));
  await waitFor(() => inst.status === 'idle');
  return inst;
}

// ── Hydrate at resume, and the replay does not wipe it ───────────────────

test('a resume hydrates the ask from the transcript, and the history replay does not clear it', async (t) => {
  for (const [label, records, want] of [
    ['text ask', [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'real prompt' }] } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Which option?' }], stop_reason: 'end_turn' } },
    ], ['question', 'text']],
    ['tool ask', [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'real prompt' }] } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tq', name: 'AskUserQuestion', input: { questions: [{ question: 'q' }] } }], stop_reason: 'tool_use' } },
    ], ['question', 'tool']],
  ]) {
    await t.test(label, async () => {
      const project = `au-live-${++n}`;
      process.env.FAKE_CLAUDE_SCENARIO = TEXT_NO_ASK;
      await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
      const sid = `cc00dd11-0000-4000-8000-${String(n).padStart(12, '0')}`;
      await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, project)), sid, records);
      const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', resume: sid });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const inst = ctx.instances.get(r.body.id);
      await waitFor(() => inst.ringSnapshot().some(e => e.kind === 'system' && e.subtype === 'history_replayed'));
      await waitFor(() => inst.status === 'idle');
      assert.ok(inst.ringSnapshot().some(e => e.kind === 'user_echo' && e.text === 'real prompt'),
        'premise: the replay re-emitted the real user prompt that precedes the ask');
      assert.deepEqual(ask(inst), want);
      await wsPrompt(inst, 'answer');
      await waitFor(() => ask(inst)[0] === null);
    });
  }
});

// INVARIANT: hydrate derives over the session's whole live segment chain, so an
// ask in an OLDER segment survives a resume whose newest segment is undecided
// (the renew shape: an injected reseed, then a non-ask reply).
test('a resume hydrates an ask that sits in an older segment of the lineage chain', async () => {
  const project = `au-live-${++n}`;
  process.env.FAKE_CLAUDE_SCENARIO = TEXT_NO_ASK;
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const place = localPlace(path.join(ctx.projectsRoot, project));
  const first = `cc00dd22-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const second = `cc00dd22-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  await seedSessionJsonl(place, first, [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'keep going' }] } },
    { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Do you want me to start step two?' }], stop_reason: 'end_turn' } },
  ]);
  await seedSessionJsonl(place, second, [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: buildRenewSeed({ summary: '## Live work roster\n- none' }) }] } },
    { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Resumed from the summary.' }], stop_reason: 'end_turn' } },
  ]);
  const publicId = await mintPublicId(first);
  await recordRotation(publicId, second, 'renew');
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', resume: publicId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = ctx.instances.get(r.body.id);
  await waitFor(() => inst.ringSnapshot().some(e => e.kind === 'system' && e.subtype === 'history_replayed'));
  await waitFor(() => inst.status === 'idle');
  assert.deepEqual(inst._segments, [first, second], 'premise: the instance holds the two-segment chain');
  assert.deepEqual(ask(inst), ['question', 'text']);
});

// ── Surfaces ──────────────────────────────────────────────────────────────

test('surfaces: GET /api/instances, GET /api/projects/:name/sessions, and the list_sessions / describe_session text', async () => {
  const inst = await askedWithText();
  const rows = (await api(ctx.baseUrl, 'GET', '/api/instances')).body;
  const row = rows.find(r => r.id === inst.id);
  assert.equal(row.awaitingUser, 'question');
  assert.equal(row.awaitingUserSource, 'text');
  assert.equal(row.rootSessionId, null, 'a hand-spawned session has no root');

  // An inactive row: a seeded transcript no process is attached to.
  const sid = `ee00ff11-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, inst.project)), sid, [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
    { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tp', name: 'ExitPlanMode', input: { plan: 'p' } }], stop_reason: 'tool_use' } },
  ]);
  const sessions = (await api(ctx.baseUrl, 'GET', `/api/projects/${inst.project}/sessions`)).body;
  const disk = (Array.isArray(sessions) ? sessions : sessions.sessions).find(s => s.sessionId === sid);
  assert.equal(disk.awaitingUser, 'plan');
  assert.equal(disk.awaitingUserSource, 'tool');
  assert.ok(!('rootSessionId' in disk) && !('parentSessionId' in disk));

  const listed = await mcpText('list_sessions', { project: inst.project });
  const liveBlock = listed.slice(listed.indexOf(`LIVE ${inst.sessionId}`));
  assert.match(liveBlock.split('\n\n')[0], /flags .*awaiting-user question {2}awaiting-user-via text/);
  const inactiveLine = listed.split('\n').find(l => l.trim().startsWith(sid));
  assert.match(inactiveLine, /awaiting-user plan,awaiting-user-via tool/);

  assert.match(await mcpText('describe_session', { sessionId: inst.sessionId }), /awaiting-user question/);
  assert.match(await mcpText('describe_session', { sessionId: sid }), /awaiting-user plan/);
  assert.equal(instForSession(ctx.instances, inst.sessionId), inst);
});
