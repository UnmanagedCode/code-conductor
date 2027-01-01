// A stand-in for another cc, for the src/servers/ tests: an http server whose
// health and instances answers, login, hanging and dropping a test switches
// while it runs, with routes that echo what reached it. It records every
// request and upgrade it receives. (The real thing: fixtures/otherCc.mjs.)
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { upgradeOriginAllowed } from '../src/upgradeOrigin.ts';

/** A minimal live row of GET /api/instances. */
export const instanceRow = (over = {}) => ({ id: randomUUID(), sessionId: randomUUID(), project: 'demo', status: 'idle', conducted: false, ...over });

export async function startFakeOtherCc({ port = 0 } = {}) {
  const fake = {
    /** Merged over the health answer; an undefined value drops the key. */
    health: {},
    /** Answers health with this instead: (req, res) => void. */
    onHealth: null,
    /** GET /api/instances' body, or (req, res) => void. */
    instances: [],
    /** `user:password` every request must carry, else 401. */
    login: null,
    /** Accept and never answer. */
    hang: false,
    /** Answers every request but the checks', and every upgrade, with these bytes (latin1) and leaves the connection open. */
    raw: null,
    /** Connections answered with `raw` that are still open. */
    rawOpen: 0,
    requests: [],
    upgrades: [],
    connections: 0,
    /** Requests to /hold whose client went away. */
    aborted: 0,
  };
  const bootId = randomUUID();
  const sockets = new Set();
  const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const answerRaw = (socket) => {
    fake.rawOpen++;
    socket.on('close', () => { fake.rawOpen--; });
    // An upgraded socket has no reader, and an unread one never notices that the other side closed.
    socket.on('end', () => socket.destroy());
    socket.resume();
    socket.write(Buffer.from(fake.raw, 'latin1'));
  };
  const loggedIn = (req) => !fake.login || req.headers.authorization === `Basic ${Buffer.from(fake.login).toString('base64')}`;

  const server = http.createServer((req, res) => {
    fake.requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (fake.hang) return;
    if (!loggedIn(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="front"', 'content-type': 'text/plain' });
      res.end('login needed');
      return;
    }
    const url = new URL(req.url, 'http://x');
    // The routes work below any address path, so a test may put the cc under one.
    const route = `/${url.pathname.split('/').at(-1)}`;
    if (url.pathname.endsWith('/api/health')) {
      if (fake.onHealth) { fake.onHealth(req, res); return; }
      json(res, { ok: true, app: 'code-conductor', bootId, canBeServer: true, ...fake.health });
    } else if (url.pathname.endsWith('/api/instances')) {
      if (typeof fake.instances === 'function') fake.instances(req, res);
      else json(res, fake.instances);
    } else if (fake.raw !== null) {
      answerRaw(req.socket);
    } else if (route === '/echo') {
      json(res, { method: req.method, url: req.url, headers: req.headers });
    } else if (route === '/stream') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      req.pipe(res);
    } else if (route === '/endless') {
      const block = Buffer.alloc(64 * 1024);
      const more = () => { while (!res.destroyed && res.write(block)) { /* until it is full */ } };
      res.on('drain', more);
      more();
    } else if (route === '/answer') {
      // Each ?h=name:value is a response header, repeatable; ?status sets the status.
      const headers = {};
      for (const h of url.searchParams.getAll('h')) {
        const i = h.indexOf(':');
        (headers[h.slice(0, i)] ??= []).push(h.slice(i + 1));
      }
      res.writeHead(Number(url.searchParams.get('status') ?? 200), headers);
      res.end('answered');
    } else if (route === '/drop') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1000' });
      res.write('partial');
      setTimeout(() => res.socket.destroy(), 20);
    } else if (route === '/hold') {
      res.on('close', () => { fake.aborted++; });
      if (url.searchParams.has('start')) res.write('started');
    } else {
      json(res, { error: 'no such route' }, 404);
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    fake.upgrades.push({ url: req.url, headers: req.headers });
    const refuse = (status, body, headers = '') => socket.end(`HTTP/1.1 ${status}\r\n${headers}content-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    if (fake.hang) return;
    if (fake.raw !== null) { answerRaw(socket); return; }
    if (!loggedIn(req)) return refuse('401 Unauthorized', 'login needed', 'www-authenticate: Basic realm="front"\r\n');
    // What a cc does with every upgrade, and then with /api/terminal's.
    if (!upgradeOriginAllowed(req.headers)) return refuse('403 Forbidden', 'origin');
    if (req.url === '/api/terminal' && req.headers.origin !== undefined) return refuse('403 Forbidden', 'terminal');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
  server.on('connection', (socket) => {
    fake.connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  fake.port = server.address().port;
  fake.url = `http://127.0.0.1:${fake.port}`;
  /** Its open WebSockets. */
  fake.wsClients = () => [...wss.clients].filter((c) => c.readyState === c.OPEN).length;
  /** Every request but the checks'. */
  fake.forwarded = () => fake.requests.filter((r) => !/\/api\/(health|instances)$/.test(r.url));
  /** Drops every connection and stops listening; `startFakeOtherCc({port})` brings it back. */
  fake.close = () => new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    server.close(() => resolve());
  });
  return fake;
}
