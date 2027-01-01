// What the link tests put between two ccs: a network that delays, limits,
// freezes and breaks, and the fronts a portal can stand behind. And a stand-in
// for either end of a link.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import {
  diallerEnd, portalEnd, LINK_BOOT_HEADER, LINK_KEY_HEADER, LINK_PATH, LINK_PROTOCOL, LINK_WS_OPTIONS,
} from '../src/servers/linkSession.ts';

/** The line's own clock, which a test that mocks performance.now leaves alone. */
const clock = performance.now.bind(performance);

/**
 * A TCP proxy to `target`, a port, which may be changed while it runs.
 * `delayMs` is one way. `inFlight` is how many bytes one connection may have
 * under way per direction, as TCP's congestion and send windows limit it;
 * without it a userspace proxy is faster than any real line with that delay.
 * `bytesPerSecond` is per connection and direction, and what comes faster queues.
 */
export async function startNetwork({ target, delayMs = 0, inFlight = Infinity, bytesPerSecond = Infinity }) {
  const pairs = new Set();
  let frozen = false;

  function carry(from, to, pair) {
    let open = 0;
    // When the line has sent all it was given.
    let free = 0;
    // Each timer takes the oldest, since timers of different lengths can fire out of order.
    const due = [];
    const arrive = (bytes, fn) => {
      free = Math.max(free, clock()) + 1000 * bytes / bytesPerSecond;
      due.push(fn);
      setTimeout(() => { const next = due.shift(); if (!pair.lost) next(); }, free - clock() + delayMs);
    };
    const send = (chunk) => {
      open += chunk.length;
      if (open >= inFlight) from.pause();
      arrive(chunk.length, () => {
        if (to.destroyed) return;
        to.write(chunk, () => setTimeout(() => {
          open -= chunk.length;
          if (open < inFlight) from.resume();
        }, delayMs));
      });
    };
    const piece = bytesPerSecond === Infinity ? Infinity : 1400;
    from.on('data', (chunk) => {
      if (pair.lost) return;
      if (chunk.length <= piece) { send(chunk); return; }
      for (let at = 0; at < chunk.length; at += piece) send(chunk.subarray(at, at + piece));
    });
    from.on('end', () => arrive(0, () => to.end()));
    from.on('close', () => arrive(0, () => to.destroy()));
    from.on('error', () => {});
  }

  const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (near) => {
    const far = net.connect({ port: network.target, host: '127.0.0.1', allowHalfOpen: true, noDelay: true });
    const pair = { near, far, lost: frozen };
    pairs.add(pair);
    carry(near, far, pair);
    carry(far, near, pair);
    near.on('close', () => { if (!pair.lost) pairs.delete(pair); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const network = {
    target,
    port,
    url: `http://127.0.0.1:${port}`,
    /** From now on nothing passes and nobody is told: what is open stays open and silent for good, and so does what connects before `thaw`. */
    freeze() { frozen = true; for (const p of pairs) p.lost = true; },
    /** New connections work again. */
    thaw() { frozen = false; },
    /** Ends every open connection. */
    cut() { for (const { near, far } of pairs) { near.destroy(); far.destroy(); } pairs.clear(); },
    connections: () => pairs.size,
    async close() { network.cut(); server.close(); await once(server, 'close'); },
  };
  return network;
}

/**
 * A reverse proxy as people put in front of a cc. `login` (`user:password`) is
 * asked for with Basic and not passed on; `tls` ({key, cert}, replaceable while
 * it runs through `setCertificate`) makes it https; without `webSockets` it
 * answers an upgrade as a plain request it cannot pass on. `seen` holds every
 * request that reached it, as [method, url, headers].
 */
export async function startFront({ target, login = null, tls = null, webSockets = true }) {
  const seen = [];
  const front = { target, login, seen };
  const admitted = (req) => !front.login || req.headers.authorization === `Basic ${Buffer.from(front.login).toString('base64')}`;
  const pass = (req) => {
    const { authorization, ...headers } = req.headers;
    return http.request({ host: '127.0.0.1', port: front.target, method: req.method, path: req.url, headers: front.login ? headers : req.headers, agent: false });
  };
  const refusal = { status: 401, headers: { 'www-authenticate': 'Basic realm="front"', 'content-type': 'text/plain' }, body: 'login needed' };
  const handler = (req, res) => {
    seen.push([req.method, req.url, req.headers]);
    if (!admitted(req)) { res.writeHead(refusal.status, refusal.headers); res.end(refusal.body); return; }
    const up = pass(req);
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('bad gateway'); } else res.destroy(); });
    up.on('response', (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  server.on('tlsClientError', () => {});
  server.on('upgrade', (req, socket, head) => {
    seen.push([req.method, req.url, req.headers]);
    socket.on('error', () => {});
    const answer = (status, headers, body) => socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    if (!admitted(req)) { answer(refusal.status, refusal.headers, refusal.body); return; }
    if (!webSockets) { answer(400, { 'content-type': 'text/plain' }, 'upgrades are not supported'); return; }
    const up = pass(req);
    up.on('error', () => answer(502, { 'content-type': 'text/plain' }, 'bad gateway'));
    up.on('response', (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => answer(r.statusCode, { 'content-type': r.headers['content-type'] ?? 'text/plain' }, Buffer.concat(chunks).toString()));
    });
    up.on('upgrade', (r, upSocket, upHead) => {
      upSocket.on('error', () => {});
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      socket.pipe(upSocket).pipe(socket);
      socket.on('close', () => upSocket.destroy());
      upSocket.on('close', () => socket.destroy());
    });
    up.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  Object.assign(front, {
    port,
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    setCertificate: (next) => server.setSecureContext(next),
    cut() { for (const s of sockets) s.destroy(); },
    async close() { front.cut(); server.close(); await once(server, 'close'); },
  });
  return front;
}

/** A cc's end of a link, dialled by hand: a key and a boot id of the test's choosing, joined to the cc at `port`. Answers {ws} once open, else {status, body}. */
export function dialLink(baseUrl, { key, bootId = randomUUID(), protocol = LINK_PROTOCOL, headers = {}, port = null, onName = () => {}, autoPong = true } = {}) {
  const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}${LINK_PATH}`, [protocol], {
    ...LINK_WS_OPTIONS, autoPong, headers: { ...(key === undefined ? {} : { [LINK_KEY_HEADER]: key }), [LINK_BOOT_HEADER]: bootId, ...headers },
  });
  return new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('open', () => {
      const end = diallerEnd(ws, (name) => { onName(name); return port === null ? null : { host: '127.0.0.1', port }; });
      const closed = once(ws, 'close');
      resolve({ ws, end, closed, isOpen: () => ws.readyState === WebSocket.OPEN });
    });
    ws.on('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
  });
}

/**
 * A stand-in for the cc an uplink dials. `upgrade` decides what the link's
 * upgrade gets: 'accept', 'hang', 'drop' (closed unanswered, as a cc that knows
 * no links does), or {status, headers, body}. Every request it sees is in
 * `seen` as [method, url, headers], `accepted` counts its connections, and
 * `links` holds the portal end of each link.
 */
export async function startFakePortal({ tls = null, port = 0, autoPong = true } = {}) {
  const wss = new WebSocketServer({ noServer: true, autoPong, ...LINK_WS_OPTIONS });
  const sockets = new Set();
  const portal = { upgrade: 'accept', health: { acceptsLinks: true }, onHealth: null, seen: [], accepted: 0, links: [], name: 'Workstation' };
  const bootId = randomUUID();
  const server = (tls ? https : http).createServer(tls ?? {}, (req, res) => {
    portal.seen.push([req.method, req.url, req.headers]);
    if (portal.onHealth) { portal.onHealth(req, res); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'code-conductor', bootId, canBeServer: true, ...portal.health }));
  });
  server.on('connection', (s) => { portal.accepted++; sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  server.on('tlsClientError', () => {});
  server.on('upgrade', (req, socket, head) => {
    portal.seen.push([req.method, req.url, req.headers]);
    socket.on('error', () => {});
    // An unread socket never tells that the other side left.
    const wait = () => { socket.on('end', () => socket.destroy()); socket.resume(); };
    const how = portal.upgrade;
    if (how === 'hang') { wait(); return; }
    if (how === 'drop') { socket.destroy(); return; }
    if (how !== 'accept') {
      const { status, headers = {}, body = '', open = false } = how;
      socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${Object.entries({ 'content-length': Buffer.byteLength(body), ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`);
      if (open) wait(); else socket.end();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const end = portalEnd(ws);
      const link = { ws, end, connect: (name = portal.name) => end.connect(name) };
      portal.links.push(link);
      // As a portal's first check does.
      link.first = link.connect();
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return Object.assign(portal, {
    port: server.address().port,
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    upgrades: () => portal.seen.filter(([, url]) => url.endsWith(LINK_PATH)),
    connections: () => sockets.size,
    setCertificate: (next) => server.setSecureContext(next),
    async close() { for (const s of sockets) s.destroy(); server.close(); await once(server, 'close'); },
  });
}
