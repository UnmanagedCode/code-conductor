// Forwarding WebSockets to another cc under /servers/<id>/ (src/servers/proxy.ts
// handleUpgrade): both ccs' Origin checks stay in force, and a socket lives
// exactly as long as its server does.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { waitFor } from './helpers.mjs';
import { startFakeOtherCc } from './fakeOtherCc.mjs';
import { bootPortal, NO_POLL } from './serversRig.mjs';
import { BAD_ANSWERS, settles, uncaughtDuring } from './badAnswers.mjs';
import { assertPassedOn, fileNameAnswers, socketAnswer } from './fileNameAnswers.mjs';

let portal, fake;
before(async () => { portal = await bootPortal(); });
after(async () => { await portal.close(); });
beforeEach(async () => { fake = await startFakeOtherCc(); });
afterEach(async () => { await portal.removeAll(); await fake.close(); });

const wsUrl = (s, path) => s.url.replace('http://', 'ws://') + path;

/** How a handshake ended: { ws } once open, else { status, headers, body } or { error }. */
function attempt(url, { origin, headers } = {}) {
  const ws = new WebSocket(url, { ...(origin ? { origin } : {}), headers });
  return new Promise((resolve) => {
    ws.on('open', () => resolve({ ws }));
    ws.on('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    ws.on('error', (e) => resolve({ error: e.message }));
  });
}

async function opened(url, opts) {
  const r = await attempt(url, opts);
  assert.ok(r.ws, `expected the upgrade to open: ${JSON.stringify(r)}`);
  return r.ws;
}
const echo = (ws, text) => new Promise((resolve) => { ws.once('message', (d) => resolve(d.toString())); ws.send(text); });
const closed = (ws) => new Promise((resolve) => { if (ws.readyState === WebSocket.CLOSED) resolve(); else ws.once('close', resolve); });

test("a foreign Origin gets the portal's 403, and the server sees no connection for it", async () => {
  const s = await portal.add({ url: fake.url });
  const r = await attempt(wsUrl(s, '/ws'), { origin: 'http://evil.example' });
  assert.equal(r.status, 403);
  assert.equal(fake.upgrades.length, 0);
});

test('a same-origin upgrade echoes through a server that itself checks Origin against Host', async () => {
  const s = await portal.add({ url: fake.url });
  const ws = await opened(wsUrl(s, '/ws?a=1'), { origin: portal.baseUrl });
  assert.equal(await echo(ws, 'hello'), 'hello');
  ws.close();
  const [{ url, headers }] = fake.upgrades;
  assert.equal(url, '/ws?a=1');
  assert.deepEqual([headers.origin, headers.host, headers['x-cc-forwarded-base']], [fake.url, new URL(fake.url).host, s.path]);
});

test('an upgrade with no Origin reaches the server with none', async () => {
  const s = await portal.add({ url: fake.url });
  (await opened(wsUrl(s, '/ws'))).close();
  assert.equal('origin' in fake.upgrades[0].headers, false);
});

test("a browser's upgrade to the server's /api/terminal is still refused there, since its Origin is rewritten and never removed", async () => {
  const s = await portal.add({ url: fake.url });
  const r = await attempt(wsUrl(s, '/api/terminal'), { origin: portal.baseUrl });
  assert.deepEqual([r.status, r.body], [403, 'terminal']);
});

test("a server's refusal is relayed with its status and body but no WWW-Authenticate", async () => {
  const s = await portal.add({ url: fake.url });
  fake.login = 'me:pw';
  const r = await attempt(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  assert.deepEqual([r.status, r.body, r.headers['www-authenticate']], [401, 'login needed', undefined]);
});

// Invariant: nothing a server answers an upgrade with can throw out of the relay, or reach the browser as a head no server may write.
test('an answer to an upgrade that cannot be passed on is a 503, its connection is ended, and the next upgrade opens', async () => {
  const s = await portal.add({ url: fake.url });
  for (const [name, bytes] of Object.entries(BAD_ANSWERS)) {
    const uncaught = await uncaughtDuring(async () => {
      fake.raw = bytes;
      const r = await settles(attempt(wsUrl(s, '/ws'), { origin: portal.baseUrl }), name);
      assert.deepEqual([r.status, r.headers?.['x-upstream']], [503, undefined], name);
      await waitFor(() => fake.rawOpen === 0, { label: `${name}: connection ended` });
      fake.raw = null;
      await portal.inState(s.id, 'ok');
      (await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl })).close();
    });
    assert.deepEqual(uncaught, [], name);
  }
});

// Invariant: a refusal is held back only for its status, never for a header, and its headers keep the bytes the server sent.
test("a server's refusal of an upgrade is relayed with its body and its header bytes unchanged", async () => {
  const s = await portal.add({ url: fake.url });
  const upgrade = ['Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=='];
  for (const answer of fileNameAnswers('403 Forbidden')) {
    fake.raw = answer.bytes;
    assertPassedOn(await settles(socketAnswer(`${s.url}/ws`, upgrade), answer.label), answer, 403);
  }
});

test("an upgrade carries the stored login and only the server's own cookies", async () => {
  fake.login = 'me:pw';
  const s = await portal.add({ url: fake.url, login: { user: 'me', password: 'pw' } });
  (await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl, headers: { cookie: `portal=1; ${s.id}.sid=2` } })).close();
  assert.equal(fake.upgrades[0].headers.cookie, 'sid=2');
});

test('an unknown server is 404, and one in any state but ok is 503 without being contacted', async () => {
  fake.health = { canBeServer: false };
  const s = await portal.add({ url: fake.url }, 'outdated');
  assert.equal((await attempt(wsUrl(s, '/ws'))).status, 503);
  assert.equal((await attempt(`${portal.baseUrl.replace('http', 'ws')}/servers/s_00000000/ws`)).status, 404);
  assert.equal(fake.upgrades.length, 0);
});

test("a server that hangs closes the browser's sockets, open and still opening, and a new one opens after recovery", async () => {
  const s = await portal.add({ url: fake.url });
  const ws = await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  fake.hang = true;
  const pending = attempt(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  await closed(ws);
  assert.equal((await pending).status, 503);
  fake.hang = false;
  await portal.inState(s.id, 'ok');
  const again = await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  assert.equal(await echo(again, 'back'), 'back');
  again.close();
});

test("a server that stops closes the browser's socket", async () => {
  const s = await portal.add({ url: fake.url });
  const ws = await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  await fake.close();
  await closed(ws);
});

// Invariant: as for a request (tests/servers-proxy.test.mjs), an upgrade that cannot connect has the server checked at once.
test('a forwarded upgrade that cannot connect makes the monitor check that server at once', async () => {
  const slow = await bootPortal({ serverTiming: NO_POLL });
  try {
    const s = await slow.add({ url: fake.url });
    await fake.close();
    await slow.inState(s.id, 'ok');
    assert.equal((await attempt(wsUrl(s, '/ws'))).status, 503);
    await slow.inState(s.id, 'unreachable');
  } finally { await slow.close(); }
});

test("the browser leaving closes the server's side", async () => {
  const s = await portal.add({ url: fake.url });
  const ws = await opened(wsUrl(s, '/ws'), { origin: portal.baseUrl });
  assert.equal(fake.wsClients(), 1);
  ws.terminate();
  await waitFor(() => fake.wsClients() === 0);
});
