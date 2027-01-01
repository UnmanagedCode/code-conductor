// HTTP/2 inside one WebSocket (src/servers/linkSession.ts), both ends in this
// process: what a request over a link leaves behind, that bodies are whole both
// ways, and that streams nobody reads hold up neither the others nor the memory.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { waitFor } from './helpers.mjs';
import { startNetwork } from './linkRig.mjs';
import { diallerEnd, portalEnd, LINK_WINDOW_MAX, LINK_WINDOW_MIN, LINK_WS_OPTIONS } from '../src/servers/linkSession.ts';
import { openServerRequest } from '../src/servers/outbound.ts';

const BLOCK = randomBytes(1024 * 1024);
const sha = () => createHash('sha256');

// The other cc's own server.
let own, wss;
before(async () => {
  own = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/small') { res.end(`small ${url.search}`); return; }
    if (url.pathname === '/hash') {
      const h = sha();
      req.on('data', (c) => h.update(c)).on('end', () => res.end(h.digest('hex')));
      return;
    }
    if (url.pathname === '/hold') { res.write('started'); return; }
    // /blocks?n: that many of BLOCK, as fast as they are taken.
    let left = Number(url.searchParams.get('n'));
    const more = () => { while (left > 0) { left--; if (!res.write(BLOCK)) return; } res.end(); };
    res.on('drain', more);
    more();
  });
  const echo = new WebSocketServer({ noServer: true });
  own.on('upgrade', (req, socket, head) => echo.handleUpgrade(req, socket, head, (ws) => ws.on('message', (d) => ws.send(d.toString()))));
  own.listen(0, '127.0.0.1');
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...LINK_WS_OPTIONS });
  await Promise.all([once(own, 'listening'), once(wss, 'listening')]);
});
after(async () => { own.closeAllConnections(); own.close(); wss.close(); });

/** An open link to `port`; `names` is what the dialling end was told, `streams` every stream the portal end opened. */
let link;
async function connect(port) {
  const names = [];
  // In the event itself: a message can follow before a promise reaction runs.
  const arrived = new Promise((resolve) => { wss.once('connection', (ws) => resolve(portalEnd(ws))); });
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, LINK_WS_OPTIONS);
  const accept = (name) => { names.push(name); return name === 'nobody' ? null : { host: '127.0.0.1', port: own.address().port }; };
  const opened = new Promise((resolve) => { ws.once('open', () => resolve(diallerEnd(ws, accept))); });
  const [portal, dialler] = await Promise.all([arrived, opened]);
  const streams = [];
  const dial = (name = 'Workstation') => { const s = portal.connect(name); streams.push(s); return s; };
  link = { portal, dialler, names, streams, target: { url: 'http://localhost', login: null, dial } };
}
const disconnect = () => { link.portal.destroy(); link.dialler.destroy(); };
beforeEach(() => connect(wss.address().port));
afterEach(disconnect);

const open = (path, opts = {}) => openServerRequest(link.target, { path, connectTimeoutMs: 5000, ...opts });
/** Sends a request and answers its response, unread. */
async function response(req, body) {
  req.end(body);
  return (await once(req, 'response'))[0];
}
async function text(res) {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString();
}
const small = async (i = 0) => assert.equal(await text(await response(open(`/small?${i}`))), `small ?${i}`);
const ownConnections = () => new Promise((resolve) => { own.getConnections((_e, n) => resolve(n)); });
const allClosed = async () => {
  await waitFor(() => link.streams.every((s) => s.destroyed), { label: 'every stream of the portal is closed' });
  await waitFor(async () => (await ownConnections()) === 0, { label: "every connection to the other cc's port is closed" });
};

test('a finished, an aborted and an upgraded request each leave no stream and no connection open', async () => {
  for (let i = 0; i < 30; i++) await small(i);
  const held = open('/hold');
  held.on('error', () => {});
  await response(held);
  held.destroy();
  const unread = open('/blocks?n=20');
  unread.on('error', () => {});
  await response(unread);
  unread.destroy();
  const upgrade = open('/ws', { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==' } });
  upgrade.end();
  const [res, socket] = await once(upgrade, 'upgrade');
  assert.equal(res.statusCode, 101);
  await waitFor(async () => (await ownConnections()) === 1, { label: 'the upgraded one alone is open until its socket ends' });
  socket.destroy();
  await allClosed();
  assert.equal(link.streams.length, 33);
});

test('bodies arrive whole in both directions, sent at once', async () => {
  const down = async () => {
    const h = sha();
    for await (const c of await response(open('/blocks?n=20'))) h.update(c);
    return h.digest('hex');
  };
  const up = async () => {
    const req = open('/hash', { method: 'POST' });
    for (let i = 0; i < 20; i++) if (!req.write(BLOCK)) await once(req, 'drain');
    return text(await response(req));
  };
  const whole = sha();
  for (let i = 0; i < 20; i++) whole.update(BLOCK);
  const expected = whole.digest('hex');
  assert.deepEqual(await Promise.all([down(), up(), down(), up()]), Array(4).fill(expected));
  await allClosed();
});

// Invariant: a stream nobody reads holds up only itself, and all of them together stay within one budget.
test('40 downloads nobody reads hold up neither small requests, nor 100 at once, nor another download', async () => {
  const stalled = await Promise.all(Array.from({ length: 40 }, () => response(open('/blocks?n=20'))));
  for (const res of stalled) res.on('error', () => {});
  for (let i = 0; i < 10; i++) await small(i);
  await Promise.all(Array.from({ length: 100 }, (_, i) => small(i)));
  let bytes = 0;
  for await (const c of await response(open('/blocks?n=20'))) bytes += c.length;
  assert.equal(bytes, 20 * BLOCK.length);
  const unread = link.streams.reduce((n, s) => n + s.readableLength, 0);
  assert.ok(unread <= 80 * 1024 * 1024, `${unread} bytes are held unread`);
  for (const res of stalled) res.destroy();
  await allClosed();
});

test('the window per stream grows while data flows, shrinks while streams are left unread, and grows again after', async (t) => {
  // With a round trip of its own, so that a loaded machine does not look like a line that gets slower.
  const network = await startNetwork({ target: wss.address().port, delayMs: 20 });
  t.after(() => network.close());
  disconnect();
  await connect(network.port);
  // What the sending end was told it may send on one stream.
  const allowed = () => link.dialler.session.remoteSettings?.initialWindowSize;
  const flow = async () => { for await (const _ of await response(open('/blocks?n=8'))) { /* read */ } };
  assert.ok(allowed() <= LINK_WINDOW_MIN);
  const reaches = (test, label) => waitFor(async () => { await flow(); return test(allowed()); }, { label });
  await reaches((n) => n >= LINK_WINDOW_MAX / 2, 'it grew');
  const stalled = await Promise.all(Array.from({ length: 40 }, () => response(open('/blocks?n=20'))));
  for (const res of stalled) res.on('error', () => {});
  await reaches((n) => n <= 1024 * 1024, 'it shrank');
  for (const res of stalled) res.destroy();
  await reaches((n) => n >= LINK_WINDOW_MAX / 2, 'it grew again');
});

// tests/servers-link-window.test.mjs has the rule in full; this is that a real session follows it.
test('over a slow line the window stays the smallest beside a download, which goes on after each new measurement of the line', async (t) => {
  let skipped = 0;
  const real = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => real() + skipped);
  const network = await startNetwork({ target: wss.address().port, delayMs: 25, bytesPerSecond: 250_000 });
  t.after(() => network.close());
  disconnect();
  await connect(network.port);
  const res = await response(open('/blocks?n=100'));
  res.on('error', () => {});
  let bytes = 0;
  res.on('data', (c) => { bytes += c.length; });
  const sizes = [];
  const session = link.portal.session;
  t.mock.method(session, 'setLocalWindowSize', (size) => { sizes.push(size); Object.getPrototypeOf(session).setLocalWindowSize.call(session, size); });
  for (let round = 0; round < 3; round++) {
    const before = bytes, measured = sizes.length;
    await waitFor(() => bytes > before + 4 * LINK_WINDOW_MIN, { label: 'the download goes on' });
    await small(round);
    if (round > 0) assert.ok(sizes.length > measured, 'fixture check: the line was measured anew');
    skipped += 60_000;
  }
  assert.ok(Math.max(...sizes) <= LINK_WINDOW_MIN, `${sizes}`);
});

test('an idle link sends nothing by itself', async () => {
  await small();
  for await (const _ of await response(open('/blocks?n=4'))) { /* read */ }
  await allClosed();
  // Two measurements can follow the last data; after them, no message in either direction.
  let messages = 0;
  for (const ws of wss.clients) ws.on('message', () => { messages++; });
  await waitFor(async () => { const before = messages; await new Promise((r) => setTimeout(r, 50)); return messages === before; }, { label: 'the link falls silent' });
});

test('every stream is joined to where the dialling end says, whatever authority it names, and carries the portal\'s name', async () => {
  const stream = link.portal.session.request({ ':method': 'CONNECT', ':authority': '192.0.2.1:22', 'cc-name': encodeURIComponent('Büro 🦊') }, { endStream: false });
  stream.write('GET /small?x HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');
  assert.match(await text(stream), /small \?x$/);
  assert.deepEqual(link.names, ['Büro 🦊']);
  // Half a character, as a name cut to its greatest length can end in.
  link.target.dial('x\ud83e').destroy();
  await waitFor(() => link.names.length === 2);
  assert.equal(link.names[1], 'x\ufffd');
});

test('a stream the dialling end refuses, and one whose port nobody listens on, fail the request and not the link', async () => {
  const refused = openServerRequest({ ...link.target, dial: () => link.portal.connect('nobody') }, { path: '/small', connectTimeoutMs: 5000 });
  refused.end();
  await assert.rejects(once(refused, 'response'));
  const plain = link.portal.session.request({ ':method': 'GET', ':path': '/small' });
  await assert.rejects(once(plain, 'response'));
  await small(1);
});

test('a link that ends fails its open requests, and a request after that fails without throwing', async () => {
  const res = await response(open('/hold'));
  const cut = once(res, 'error');
  link.dialler.destroy();
  await cut;
  const late = open('/small');
  late.end();
  await assert.rejects(once(late, 'response'));
});
