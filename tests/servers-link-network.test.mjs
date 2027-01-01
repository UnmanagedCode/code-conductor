// A link between two real ccs over a network that fails without telling anyone,
// and over one with the delay and the limited in-flight bytes of a long line.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { api, waitFor } from './helpers.mjs';
import { bootPortal } from './serversRig.mjs';
import { startNetwork } from './linkRig.mjs';
import { otherDist, startOtherCc } from './realCcChecks.mjs';
import { diallerEnd, portalEnd, LINK_WS_OPTIONS } from '../src/servers/linkSession.ts';
import { openServerRequest } from '../src/servers/outbound.ts';
import { SERVER_TIMING, SERVER_TIMEOUTS_TO_CUT, UPLINK_SILENT_TICKS } from '../src/servers/timing.ts';

// docs/protocol/servers-link.md → Dead links and retries.
const recovery = (t) => Math.max(t.connectTimeoutMs, t.uplinkAnswerMs, t.probeTimeoutMs, UPLINK_SILENT_TICKS * t.uplinkTickMs) + t.retryMs + t.linkChallengeMs;
const offline = (t) => t.pollMs + t.retryMs + SERVER_TIMEOUTS_TO_CUT * t.probeTimeoutMs;

test('whatever hangs when the network returns, the next attempt connects within 15 s, round trips included', () => {
  assert.ok(recovery(SERVER_TIMING) <= 14_000, `${recovery(SERVER_TIMING)} ms before any round trip`);
});

// The retry after a refusal stays long: a hang taken for one would show.
const TIMING = { ...SERVER_TIMING, pollMs: 500, retryMs: 200, probeTimeoutMs: 1000, connectTimeoutMs: 1000, linkChallengeMs: 200, uplinkAnswerMs: 1000, uplinkTickMs: 300 };
const LOAD_MS = 6000;
let portal, laptop, network, id;
before(async () => {
  portal = await bootPortal({ serverTiming: TIMING });
  laptop = await startOtherCc({ dist: await otherDist(), serverTiming: TIMING });
  network = await startNetwork({ target: new URL(portal.baseUrl).port });
  const { body } = await api(portal.baseUrl, 'POST', '/api/servers', { dialsIn: true, name: 'Laptop', letters: 'LA', color: 'teal' });
  id = body.server.id;
  await api(laptop.url, 'PUT', '/api/servers/uplink', { url: network.url, key: body.key });
  await seen('ok', LOAD_MS);
});
after(async () => { await laptop?.stop(); await network?.close(); await portal?.close(); });

const state = async () => (await api(portal.baseUrl, 'GET', '/api/servers')).body.servers.find(s => s.id === id).status.state;
const uplink = async () => (await api(laptop.url, 'GET', '/api/servers/uplink')).body.uplink.status.state;
const seen = (want, ms) => waitFor(async () => await state() === want, { label: `the portal sees it ${want}`, timeout: ms });

test('a link that dies without closing is offline within the bound on both ends, and back within the bound once the network is', async () => {
  network.freeze();
  await Promise.all([
    seen('unreachable', offline(TIMING) + LOAD_MS),
    waitFor(async () => await uplink() !== 'connected', { label: 'the dialling cc notices', timeout: recovery(TIMING) + LOAD_MS }),
  ]);
  // Attempts made meanwhile connect and hear nothing.
  const tried = network.connections();
  await waitFor(() => network.connections() > tried, { label: 'an attempt hangs' });
  network.thaw();
  await seen('ok', recovery(TIMING) + LOAD_MS);
});

test('an open link that went silent is replaced, although the portal still holds it', async () => {
  const link = portal.serverLinks.get(id);
  network.freeze();
  network.thaw();
  await waitFor(() => portal.serverLinks.get(id) !== null && portal.serverLinks.get(id) !== link, { label: 'a new link', timeout: recovery(TIMING) + LOAD_MS });
  await seen('ok', LOAD_MS);
});

const MB = 1024 * 1024;
test('over a line with 50 ms round trips and 1 MB in flight, a 20 MB download is at least half as fast as without the link', async () => {
  const block = Buffer.alloc(MB, 7);
  const own = http.createServer((_req, res) => {
    let left = 20;
    const more = () => { while (left > 0) { left--; if (!res.write(block)) return; } res.end(); };
    res.on('drain', more);
    more();
  }).listen(0, '127.0.0.1');
  await once(own, 'listening');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...LINK_WS_OPTIONS });
  await once(wss, 'listening');
  const line = { delayMs: 25, inFlight: MB };
  const direct = await startNetwork({ target: own.address().port, ...line });
  const linked = await startNetwork({ target: wss.address().port, ...line });
  // Attached in the event itself: a moment later its first frames are gone.
  const attached = new Promise(resolve => { wss.once('connection', (c) => resolve(portalEnd(c))); });
  const ws = new WebSocket(linked.url.replace('http', 'ws'), LINK_WS_OPTIONS);
  ws.once('open', () => diallerEnd(ws, () => ({ host: '127.0.0.1', port: own.address().port })));
  try {
    const end = await attached;
    const agent = new http.Agent({ keepAlive: true });
    const seconds = async (target, opts) => {
      const started = performance.now();
      const req = openServerRequest({ login: null, ...target }, { connectTimeoutMs: 5000, path: '/', ...opts });
      req.end();
      const [res] = await once(req, 'response');
      let bytes = 0;
      for await (const chunk of res) bytes += chunk.length;
      assert.equal(bytes, 20 * MB);
      return (performance.now() - started) / 1000;
    };
    const plain = await seconds({ url: direct.url }, { agent });
    const over = await seconds({ url: 'http://localhost', dial: () => end.connect('Workstation') }, {});
    agent.destroy();
    assert.ok(over <= 2 * plain, `${over.toFixed(2)} s over the link, ${plain.toFixed(2)} s without`);
  } finally {
    ws.terminate();
    for (const c of wss.clients) c.terminate();
    wss.close();
    own.close();
    own.closeAllConnections();
    await direct.close();
    await linked.close();
  }
});
