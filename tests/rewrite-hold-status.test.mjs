// A rewind / prune / restart model switch holds prompts (409) from its claim
// until `prompts_unblocked`, but the relaunched CLI reports `idle` while the
// hold is still in place. `rewriteBlocksPrompts` rides every status emit
// (summary + `status` frame) so a client never sees an enabled-looking idle
// while prompt() would refuse, and learns when the hold ends.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { encodeCwd } from '../src/projects.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-resume-strict.json');

let ctx, baseUrl, wsUrl, instances, home, projectsRoot, claudeProjectsRoot;
before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ baseUrl, wsUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home, projectsRoot, claudeProjectsRoot } = await freshProjectsRoot()); });
afterEach(async () => { await instances.shutdown(); await rmrf(home); });

const HEAD = [
  { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-03T00:00:00.000Z', content: 'queued' },
  { type: 'queue-operation', operation: 'dequeue', timestamp: '2026-10-03T00:00:00.010Z' },
];
const LINES = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first prompt' } },
  { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'first reply' }] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second prompt' } },
  { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'second reply' }] } },
];

// Seed a session, resume it idle, and record the ordered status/unblocked log.
async function boot(name, sid) {
  await api(baseUrl, 'POST', '/api/projects', { name });
  const sessionDir = path.join(claudeProjectsRoot, encodeCwd(path.join(projectsRoot, name)));
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, `${sid}.jsonl`), [...HEAD, ...LINES].map(l => JSON.stringify(l)).join('\n') + '\n');
  const r = await api(baseUrl, 'POST', '/api/instances', { project: name, mode: 'bypassPermissions', resume: sid });
  assert.equal(r.status, 201);
  const id = r.body.id;
  await waitFor(() => instances.get(id).status === 'idle');
  const log = [];
  instances.on('status', (s) => { if (s.id === id) log.push({ status: s.status, blocked: s.rewriteBlocksPrompts }); });
  instances.get(id).on('prompts_unblocked', () => log.push('unblocked'));
  return { id, log };
}

function wsClient() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ } });
    ws.once('open', () => resolve({
      messages,
      send(obj) { ws.send(JSON.stringify(obj)); },
      close() { return new Promise(r => { ws.once('close', r); ws.close(); }); },
      wait(pred, timeout = 8000) { return waitFor(() => messages.find(pred), { timeout }); },
    }));
    ws.once('error', reject);
  });
}

// The claim itself is announced: the first status after it is the OLD process still idle, already
// blocked — before any exit/spawn of the relaunch (whose own frames also carry the hold).
function assertAnnouncedAtClaim(log) {
  const first = log.find(e => typeof e === 'object');
  assert.deepEqual(first, { status: 'idle', blocked: true }, `the claim emits idle+blocked first: ${JSON.stringify(log)}`);
}

function assertHeldThenReleased(log) {
  assertAnnouncedAtClaim(log);
  const end = log.indexOf('unblocked');
  assert.ok(end > 0, `prompts_unblocked fired: ${JSON.stringify(log)}`);
  const before = log.slice(0, end);
  assert.ok(before.length > 0 && before.every(e => e.blocked === true), `every status before the release is blocked: ${JSON.stringify(log)}`);
  const after = log.slice(end + 1).find(e => typeof e === 'object');
  assert.ok(after && after.blocked === false, `the first status after the release is unblocked: ${JSON.stringify(log)}`);
  return before;
}

test('rewind: the hold is visible from claim to release, including the relaunched idle', async () => {
  const { id, log } = await boot('rw1', 'aaaaaaaa-2222-3333-4444-555555555551');
  const c = await wsClient();
  try {
    c.send({ t: 'subscribe', id });
    await c.wait(m => m.t === 'snapshot');
    const rew = await api(baseUrl, 'POST', `/api/instances/${id}/rewind`, { userMessageIndex: 1, text: 'second prompt' });
    assert.equal(rew.status, 200);
    await waitFor(() => log.includes('unblocked') && log.slice(log.indexOf('unblocked')).some(e => e.blocked === false));
    const held = assertHeldThenReleased(log);
    assert.ok(held.some(e => e.status === 'idle'), 'the relaunched CLI idle arrives while the hold is in place');
    await c.wait(m => m.t === 'status' && m.id === id && m.rewriteBlocksPrompts === true);
    await c.wait(m => m.t === 'status' && m.id === id && m.rewriteBlocksPrompts === false);
  } finally { await c.close(); }
});

test('a rewind refused after the claim still announces the hold ending', async () => {
  const { id, log } = await boot('rw2', 'aaaaaaaa-2222-3333-4444-555555555552');
  const rew = await api(baseUrl, 'POST', `/api/instances/${id}/rewind`, { userMessageIndex: 1, text: 'NOT the second prompt' });
  assert.notEqual(rew.status, 200);
  await waitFor(() => log.some(e => e.blocked === false));
  assert.ok(log.some(e => e.blocked === true), JSON.stringify(log));
  assert.equal(log.filter(e => typeof e === 'object').at(-1).blocked, false);
  assert.equal(instances.get(id).transition.blockedBy('prompt') !== null, false);
});

test('prune: the hold is visible from claim to release', async () => {
  const { id, log } = await boot('pr1', 'aaaaaaaa-2222-3333-4444-555555555553');
  const pr = await api(baseUrl, 'POST', `/api/instances/${id}/prune`, { cutTurnIndex: 1, pruneThinking: true, inputMode: 'truncate' });
  assert.equal(pr.status, 200, JSON.stringify(pr.body));
  await waitFor(() => log.includes('unblocked') && log.slice(log.indexOf('unblocked')).some(e => e.blocked === false));
  assertHeldThenReleased(log);
});

test('a fork never emits a blocked status', async () => {
  const { id, log } = await boot('fk1', 'aaaaaaaa-2222-3333-4444-555555555554');
  const fk = await api(baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second prompt' });
  assert.equal(fk.status, 201, JSON.stringify(fk.body));
  await waitFor(() => log.includes('unblocked'));
  assert.ok(!log.some(e => e && e.blocked === true), JSON.stringify(log));
});
