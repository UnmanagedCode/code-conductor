// A host that embeds cc across origins, for the embedding specs (docs/embedding.md). One server answers on every loopback
// name: the host page at `http://localhost:<P>/__embed/host` frames `http://127.0.0.1:<P>/…`, which this server proxies to
// cc with the framing policy widened to admit the host's origin — so the embedding is cross-origin with one server, as a
// real host behind its own proxy is. The host page logs every message it receives and can post to cc's frame, and a
// same-origin sibling frame posts to cc's frame as a stranger would. A host opened with `linkAnswer` answers every
// `linkOpen` the moment it arrives, from its own window or from the sibling's.
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { FrameLocator, Page } from '@playwright/test';
import type { Cc } from './fixtures.ts';

export type HostMessage = { origin: string; data: any; fromCc: boolean };

/** How the host page answers cc's `linkOpen`: its `result`, posted by the host itself or by the stranger sibling frame. */
export type LinkAnswer = { result: 'handled' | 'declined'; from: 'host' | 'sibling' };

export type EmbedHost = {
  /** The origin cc's frame has (what `event.origin` of cc's posts must be). */
  frameOrigin: string;
  /** The host page's own origin. */
  hostOrigin: string;
  /** Opens the host page framing cc at `ccSearch` (a query string, `?view=sidebar&…`, and an optional hash), the frame `width` px wide. */
  open(page: Page, ccSearch: string, width?: number, linkAnswer?: LinkAnswer): Promise<void>;
  /** The frame's document. */
  frame(page: Page): FrameLocator;
  /** Everything the host page received, in order, optionally of one `type`. */
  messages(page: Page, type?: string): Promise<HostMessage[]>;
  /** The host posts `data` to cc's frame with cc's origin as the target. */
  post(page: Page, data: unknown): Promise<void>;
  /** A same-origin sibling frame of the host posts `data` to cc's frame, with the host's own origin: the right origin from the wrong window. */
  postFromSibling(page: Page, data: unknown): Promise<void>;
  close(): Promise<void>;
};

const HOST_PAGE = (src: string, width: number, linkAnswer: LinkAnswer | null) => `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<body style="margin:0">
<script>
  window.__msgs = [];
  const linkAnswer = ${JSON.stringify(linkAnswer)};
  addEventListener('message', (e) => {
    const fromCc = e.source === document.getElementById('cc').contentWindow;
    window.__msgs.push({ origin: e.origin, data: e.data, fromCc });
    if (linkAnswer && fromCc && e.data && e.data.type === 'linkOpen') {
      const reply = { cc: 1, type: 'linkOpenResult', reqId: e.data.reqId, result: linkAnswer.result };
      if (linkAnswer.from === 'sibling') document.getElementById('sibling').contentWindow.__send(reply);
      else e.source.postMessage(reply, e.origin);
    }
  });
  window.__post = (data, origin) => document.getElementById('cc').contentWindow.postMessage(data, origin);
</script>
<iframe id="cc" src="${src}" style="width:${width}px;height:800px;border:0;display:block"></iframe>
<iframe id="sibling" src="/__embed/sibling" style="width:10px;height:10px;border:0"></iframe>
</body>`;

const SIBLING_PAGE = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><script>window.__send = (data) => parent.frames[0].postMessage(data, "*");</script>';

export async function startEmbedHost(cc: Cc): Promise<EmbedHost> {
  const upgraded = new Set<Duplex>();
  let port = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://h');
    if (url.pathname === '/__embed/host') {
      res.setHeader('content-type', 'text/html');
      const answer = url.searchParams.get('answer');
      res.end(HOST_PAGE(url.searchParams.get('src') ?? '/', Number(url.searchParams.get('w') ?? 600), answer ? JSON.parse(answer) as LinkAnswer : null));
      return;
    }
    if (url.pathname === '/__embed/sibling') {
      res.setHeader('content-type', 'text/html');
      res.end(SIBLING_PAGE);
      return;
    }
    const up = http.request({ host: '127.0.0.1', port: cc.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${cc.port}` } }, (upRes) => {
      const headers = { ...upRes.headers };
      // The host's own origin may frame cc's page; nothing else changes.
      headers['content-security-policy'] = `frame-ancestors 'self' http://localhost:${port}`;
      delete headers['x-frame-options'];
      res.writeHead(upRes.statusCode ?? 502, headers);
      upRes.pipe(res);
    });
    up.on('error', () => { res.statusCode = 502; res.end(); });
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    const up = net.connect(cc.port, '127.0.0.1', () => {
      let raw = '';
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]!;
        raw += `${k}: ${k.toLowerCase() === 'origin' ? `http://127.0.0.1:${cc.port}` : k.toLowerCase() === 'host' ? `127.0.0.1:${cc.port}` : req.rawHeaders[i + 1]}\r\n`;
      }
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
  // No host name: listens on every interface, so `localhost` and `127.0.0.1` both reach it.
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
  const frameOrigin = `http://127.0.0.1:${port}`;
  const hostOrigin = `http://localhost:${port}`;
  const msgs = (page: Page) => page.evaluate(() => (window as any).__msgs as { origin: string; data: any; fromCc: boolean }[]);
  return {
    frameOrigin,
    hostOrigin,
    async open(page, ccSearch, width = 600, linkAnswer) {
      const src = `${frameOrigin}/${ccSearch}`;
      const answer = linkAnswer ? `&answer=${encodeURIComponent(JSON.stringify(linkAnswer))}` : '';
      await page.goto(`${hostOrigin}/__embed/host?src=${encodeURIComponent(src)}&w=${width}${answer}`);
    },
    frame: (page) => page.frameLocator('#cc'),
    async messages(page, type) {
      const all = await msgs(page);
      return type ? all.filter((m) => m.data?.type === type) : all;
    },
    post: (page, data) => page.evaluate(([d, o]) => (window as any).__post(d, o), [data, frameOrigin] as const),
    async postFromSibling(page, data) {
      const sibling = page.frames().find((f) => f.url().endsWith('/__embed/sibling'))!;
      await sibling.evaluate((d) => (window as any).__send(d), data);
    },
    close: () => new Promise<void>((resolve) => { for (const s of upgraded) s.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
