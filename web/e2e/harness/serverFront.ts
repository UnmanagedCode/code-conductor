// An address in front of a cc that a test can take down, or make answer as a server the portal cannot show: the states of
// docs/protocol/servers.md. While `up` every request and WebSocket goes to the cc behind it.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Cc } from './boot.ts';

/**
 * `down`: nothing listens on the port. `login`: every request is refused with 401 unless it carries `user:password`.
 * `other`: something that is no cc answers. `outdated`: a cc whose health lacks `canBeServer`.
 */
export type FrontMode = 'up' | 'down' | 'login' | 'other' | 'outdated';
export type ServerFront = { url: string; set(mode: FrontMode): Promise<void>; close(): Promise<void> };

export const FRONT_LOGIN = { user: 'tester', password: 'front-pw' };

export async function startServerFront(cc: Pick<Cc, 'port'>, first: FrontMode = 'up'): Promise<ServerFront> {
  let mode = first;
  const upgraded = new Set<Duplex>();
  const authorized = (req: http.IncomingMessage) =>
    req.headers.authorization === `Basic ${Buffer.from(`${FRONT_LOGIN.user}:${FRONT_LOGIN.password}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    if (mode === 'login' && !authorized(req)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="front"' }); res.end(); return; }
    if (mode === 'other') { res.writeHead(404); res.end('not a cc'); return; }
    const up = http.request({ host: '127.0.0.1', port: cc.port, method: req.method, path: req.url, headers: req.headers }, (upRes) => {
      if (mode === 'outdated' && req.url === '/api/health') {
        let text = '';
        upRes.setEncoding('utf8').on('data', (c: string) => { text += c; }).on('end', () => {
          const { canBeServer: _, ...health } = JSON.parse(text) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(health));
        });
        return;
      }
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.statusCode = 502; res.end(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    if (mode === 'other' || (mode === 'login' && !authorized(req))) { socket.destroy(); return; }
    const up = net.connect(cc.port, '127.0.0.1', () => {
      let raw = '';
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${raw}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    upgraded.add(socket);
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    socket.on('close', () => { upgraded.delete(socket); up.destroy(); });
  });
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const shut = () => new Promise<void>((resolve) => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
    for (const s of upgraded) s.destroy();
    server.closeAllConnections();
  });
  await listen(0);
  const { port } = server.address() as AddressInfo;
  if (mode === 'down') await shut();
  return {
    url: `http://127.0.0.1:${port}`,
    async set(next) {
      mode = next;
      // The portal keeps connections open; a changed answer must not wait for one to end.
      await shut();
      if (next !== 'down') await listen(port);
    },
    close: shut,
  };
}
