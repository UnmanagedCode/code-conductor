// What the link tests put between two ccs: a network that delays, limits,
// freezes and breaks, and the fronts a portal can stand behind.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';

/**
 * A TCP proxy to `target`, a port, which may be changed while it runs.
 * `delayMs` is one way. `inFlight` is how many bytes one connection may have
 * under way per direction, as TCP's congestion and send windows limit it;
 * without it a userspace proxy is faster than any real line with that delay.
 */
export async function startNetwork({ target, delayMs = 0, inFlight = Infinity }) {
  const pairs = new Set();
  let frozen = false;

  function carry(from, to, pair) {
    let open = 0;
    from.on('data', (chunk) => {
      if (pair.lost) return;
      open += chunk.length;
      if (open >= inFlight) from.pause();
      setTimeout(() => {
        if (pair.lost || to.destroyed) return;
        to.write(chunk, () => setTimeout(() => {
          open -= chunk.length;
          if (open < inFlight) from.resume();
        }, delayMs));
      }, delayMs);
    });
    from.on('end', () => setTimeout(() => { if (!pair.lost) to.end(); }, delayMs));
    from.on('close', () => setTimeout(() => { if (!pair.lost) to.destroy(); }, delayMs));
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
