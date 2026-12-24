// wsHub's `projects` hints. 'list_changed', the manager event an instance spawn
// or exit fires, hints clients to re-read both lists and leaves the cached git
// facts alone: those facts hold nothing derived from the instance list (session
// ids and counts are computed per request), and a worktree record write
// invalidates them through projectsChanged. The project listing's own two
// signals are a change cc made, and a measurement that outdated an answer.
//
// Same bare-EventEmitter hub as tests/wshub-playbook-hint.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { attachWsHub } from '../src/wsHub.ts';
import { readProjectFacts, _resetForTest } from '../src/projectsCache.ts';
import { unreachableFacts } from '../src/projectFacts.ts';
import { markProjectsChanged } from '../src/projectsChanged.ts';
import { waitFor } from './helpers.mjs';

const P = { name: 'p', system: 'local', remoteId: null, path: '/srv/p' };

async function bootHub() {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const instances = Object.assign(new EventEmitter(), { get() { return undefined; }, pristine: { drop() {} } });
  attachWsHub({ wss, instances });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    instances,
    url: `ws://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    },
  };
}

function wsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', raw => { messages.push(JSON.parse(raw.toString())); });
    ws.once('open', () => resolve({
      messages,
      close: () => new Promise(r => { ws.once('close', r); ws.close(); }),
    }));
    ws.once('error', reject);
  });
}

test('list_changed broadcasts both hints and keeps cached git facts', async () => {
  let computed = 0;
  _resetForTest(60_000, async () => { computed++; return { facts: unreachableFacts('x') }; });
  const hub = await bootHub();
  const client = await wsClient(hub.url);
  try {
    await waitFor(() => client.messages.some(m => m.t === 'hello'));
    client.messages.length = 0;
    await readProjectFacts(P);
    hub.instances.emit('list_changed');
    await waitFor(() => client.messages.some(m => m.t === 'instances') && client.messages.some(m => m.t === 'projects'));
    await readProjectFacts(P);
    assert.equal(computed, 1, 'the cached facts survived the spawn/exit hint');
  } finally { await client.close(); await hub.close(); _resetForTest(); }
});

test('a projectsChanged signal invalidates the cached git facts of the projects it names', async () => {
  let computed = 0;
  _resetForTest(60_000, async () => { computed++; return { facts: unreachableFacts('x') }; });
  const hub = await bootHub();
  const client = await wsClient(hub.url);
  try {
    await waitFor(() => client.messages.some(m => m.t === 'hello'));
    client.messages.length = 0;
    await readProjectFacts(P);
    markProjectsChanged('other');
    await waitFor(() => client.messages.filter(m => m.t === 'projects').length === 1);
    await readProjectFacts(P);
    assert.equal(computed, 1, 'a change to another project keeps them');
    markProjectsChanged('p');
    await waitFor(() => client.messages.filter(m => m.t === 'projects').length === 2);
    await readProjectFacts(P);
    assert.equal(computed, 2, 'a change to this one recomputes');
  } finally { await client.close(); await hub.close(); _resetForTest(); }
});

// PINS: a measurement that lands different from what a read was answered with
// reaches every client as exactly one `projects` frame.
test('a background measurement that outdates an answer sends each client one projects frame', async () => {
  const land = [];
  _resetForTest(1, () => new Promise((r) => { land.push((facts) => r({ facts })); }));
  const hub = await bootHub();
  const clients = await Promise.all([wsClient(hub.url), wsClient(hub.url)]);
  const sent = () => clients.map(c => c.messages.filter(m => m.t === 'projects').length);
  try {
    const first = readProjectFacts(P);
    land[0](unreachableFacts('gone'));
    await first;
    await waitFor(async () => { await readProjectFacts(P); return land.length === 2; });
    assert.deepEqual(sent(), [0, 0]);
    land[1]({ ...unreachableFacts('gone'), systemUnreachable: null, isGitRepo: false });
    await waitFor(() => sent().every(n => n > 0));
    hub.instances.emit('subscription_changed');
    await waitFor(() => clients.every(c => c.messages.some(m => m.t === 'instances')));
    assert.deepEqual(sent(), [1, 1]);
  } finally { await Promise.all(clients.map(c => c.close())); await hub.close(); _resetForTest(); }
});
