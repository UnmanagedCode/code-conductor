// One address in front of one or more ccs, as a reverse proxy gives it: each cc is mounted at a path prefix, and the
// server itself answers a few HTML pages (a host page that frames a cc, say). `Host` is forwarded unchanged and an
// `Upgrade` is piped over a raw socket. A request no mount and no page covers is answered 404 and recorded.
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { Cc } from './boot.ts';

export type Mount = {
  /** `/p/q`, or '' for the root. The longest matching prefix wins. */
  prefix: string;
  cc: Pick<Cc, 'port'>;
  /** `strip` hands cc the path without the prefix, `pass` as it came. */
  mode: 'strip' | 'pass';
};

export type PrefixProxy = { url: string; escaped: string[]; close(): Promise<void> };

export async function startPrefixProxy(mounts: Mount[], pages: Record<string, string> = {}): Promise<PrefixProxy> {
  const escaped: string[] = [];
  // Upgraded sockets leave the server's own connection tracking, so closing waits on them unless destroyed here.
  const upgraded = new Set<Duplex>();
  const longestFirst = [...mounts].sort((a, b) => b.prefix.length - a.prefix.length);
  const mountOf = (url: string) => longestFirst.find(({ prefix: p }) => p === '' || url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));
  const target = (m: Mount, url: string) => (m.mode === 'strip' ? url.slice(m.prefix.length) || '/' : url);
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (Object.hasOwn(pages, url)) {
      res.setHeader('content-type', 'text/html');
      res.end(pages[url]);
      return;
    }
    const m = mountOf(url);
    if (!m) { escaped.push(url); res.statusCode = 404; res.end(); return; }
    if (m.mode === 'strip' && m.prefix !== '' && url === m.prefix) { res.writeHead(301, { location: `${m.prefix}/` }); res.end(); return; }
    const up = http.request({ host: '127.0.0.1', port: m.cc.port, method: req.method, path: target(m, url), headers: req.headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => { res.statusCode = 502; res.end(); });
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '/';
    const m = mountOf(url);
    if (!m) { escaped.push(`upgrade ${url}`); socket.destroy(); return; }
    const up = net.connect(m.cc.port, '127.0.0.1', () => {
      let raw = '';
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(`${req.method} ${target(m, url)} HTTP/1.1\r\n${raw}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    upgraded.add(socket);
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    socket.on('close', () => { upgraded.delete(socket); up.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, escaped, close: () => new Promise<void>((resolve) => { for (const s of upgraded) s.destroy(); server.closeAllConnections(); server.close(() => resolve()); }) };
}
