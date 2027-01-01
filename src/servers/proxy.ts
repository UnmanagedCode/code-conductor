// Forwards `<portal base>/servers/<id>/…` to another cc's `/…`. The prefix is
// stripped, so that cc sees plain root paths; it learns where it is mounted
// from one request header (FORWARDED_BASE_HEADER). Bodies stream through
// unparsed. What each hop sends, and why: docs/protocol/servers.md → Forwarding.
//
// `handler` is express-mounted at /servers, so its req.url has that part
// stripped already; `handleUpgrade` is dispatched raw from server.on('upgrade'),
// after the portal's own Origin check, and sees the full path.

import http from 'node:http';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import { FORWARDED_BASE_HEADER, requestBase } from '../basePath.ts';
import { isFinalStatus, joinSockets, relayResponse } from '../httpRelay.ts';
import { proxiedHeaders } from '../securityHeaders.ts';
import { upgradeOriginAllowed } from '../upgradeOrigin.ts';
import { isServerId, serverPath } from '../../shared/servers.ts';
import type { Admission, ServerMonitor } from './monitor.ts';
import { addressPath, serverErrorDetail } from './outbound.ts';
import { ccName, listServers } from './store.ts';
import { SERVER_KEEPALIVE_MS, SERVER_PAGE_REFRESH_S } from './timing.ts';

// One server as this request sees it.
interface Mount {
  id: string;
  /** What the browser has in front of the server's own paths. */
  prefix: string;
  /** The server's address. */
  address: URL;
}

type RefusedState = Extract<Admission, { refused: unknown }>['refused']['state'];

const REFUSALS: Record<RefusedState, { status: number; code: string; says: () => string }> = {
  unreachable: { status: 503, code: 'SERVER_UNREACHABLE', says: () => 'is not reachable' },
  outdated: { status: 502, code: 'SERVER_OUTDATED', says: () => 'cannot be shown here yet' },
  login_refused: { status: 502, code: 'SERVER_LOGIN_REFUSED', says: () => 'refused the login' },
  not_cc: { status: 502, code: 'SERVER_NOT_CC', says: () => 'is not a cc' },
  self: { status: 502, code: 'SERVER_IS_SELF', says: () => `leads back to ${ccName()}` },
};

// Transfer-Encoding is the caller's to decide: a request needs it to say it has a body.
const HOP_BY_HOP = /^(?:connection|keep-alive|proxy-.*|te|trailer|upgrade)$/;

const isUnder = (target: string, base: string): boolean => target.startsWith(base) && /^(?:$|[/?#])/.test(target.slice(base.length));

// A path on the server as the browser must ask the portal for it. One the server
// already built from FORWARDED_BASE_HEADER is left alone.
function outwardPath(target: string, { prefix, address }: Mount): string {
  if (isUnder(target, prefix)) return target;
  const base = addressPath(address);
  return prefix + (isUnder(target, base) ? target.slice(base.length) : target);
}

function outwardLocation(location: string, mount: Mount): string {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(location)) {
    let u: URL;
    try { u = new URL(location, mount.address); } catch { return location; }
    return u.host === mount.address.host ? outwardPath(u.pathname + u.search + u.hash, mount) : location;
  }
  return location.startsWith('/') ? outwardPath(location, mount) : location;
}

// All servers share the portal's origin, so each one's cookies carry its id: two
// behind the same kind of front would otherwise overwrite each other's login.
function outwardCookie(line: string, mount: Mount): string {
  const [pair, ...attrs] = line.split(';');
  const kept = attrs.filter(a => !/^\s*domain\s*(?:=|$)/i.test(a))
    .map(a => a.replace(/^(\s*path\s*=\s*)(\/.*)$/i, (_all, name: string, path: string) => name + outwardPath(path.trimEnd(), mount)));
  return [`${mount.id}.${pair.trim()}`, ...kept].join(';');
}

function inwardCookies(header: string | undefined, id: string): string | undefined {
  const own = (header ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(`${id}.`)).map(c => c.slice(id.length + 1));
  return own.length > 0 ? own.join('; ') : undefined;
}

function inwardHeaders(headers: http.IncomingHttpHeaders, { id, prefix, address }: Mount): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) if (!HOP_BY_HOP.test(name)) out[name] = value;
  // Rewritten with Host, so the server's own Origin check compares like with
  // like. A foreign one stays foreign, and none is never invented or removed:
  // `/api/terminal` tells a browser by its Origin alone.
  if (headers.origin !== undefined && upgradeOriginAllowed(headers)) out.origin = address.origin;
  // The browser's Basic login is for the portal's own front, never the server's.
  if (/^basic(?:\s|$)/i.test(headers.authorization ?? '')) delete out.authorization;
  const cookie = inwardCookies(headers.cookie, id);
  if (cookie === undefined) delete out.cookie; else out.cookie = cookie;
  out[FORWARDED_BASE_HEADER] = prefix;
  return out;
}

function outwardHeaders(headers: http.IncomingHttpHeaders, mount: Mount): http.IncomingHttpHeaders {
  const out: http.IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) if (!HOP_BY_HOP.test(name) && name !== 'transfer-encoding') out[name] = value;
  // The browser would ask for a password for the portal's address.
  delete out['www-authenticate'];
  if (out['set-cookie']) out['set-cookie'] = out['set-cookie'].map(line => outwardCookie(line, mount));
  if (out.location !== undefined) out.location = outwardLocation(out.location, mount);
  return out;
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// The refusal page loads itself again, so a frame or tab that holds it opens the server alone once it is back, at the
// same address. By script: a meta refresh of an address with a `#…` fetches nothing. It asks the portal first, because a
// reload while the portal cannot be reached would put the browser's own error page here, which never tries again.
const LOAD_AGAIN = `(function again() {
  setTimeout(() => { fetch(location.href, { method: 'HEAD' }).then(() => location.reload(), again); }, ${SERVER_PAGE_REFRESH_S * 1000});
})();`;

const refusalPage = (title: string, detail: string | null): string => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<body style="font:16px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#1c1917;color:#f5f5f4">
<main style="max-width:32rem;padding:1rem;text-align:center"><p>${escapeHtml(title)}</p>${detail ? `<p style="opacity:.7">${escapeHtml(detail)}</p>` : ''}</main><script>${LOAD_AGAIN}</script></body>`;

function refuse(req: http.IncomingMessage, res: http.ServerResponse, { name, state, detail }: { name: string; state: RefusedState; detail: string | null }): void {
  const { status, code, says } = REFUSALS[state];
  const title = `${name} ${says()}`;
  // A body still arriving is drained, or the browser's connection stalls behind it.
  req.unpipe();
  req.resume();
  res.setHeader('cache-control', 'no-store');
  if (/\btext\/html\b/.test(req.headers.accept ?? '')) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(refusalPage(title, detail));
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: detail ? `${title}: ${detail}` : title, code }));
}

// Written as latin1, the encoding Node reads header bytes in, so they leave as they came.
function rawHead(status: number, headers: http.OutgoingHttpHeaders): string {
  const lines = Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map(v => `${name}: ${v}\r\n`));
  return `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Unknown'}\r\n${lines.join('')}\r\n`;
}

// `/<id>`, `/<id>/…` with its query: the id and what is left for the server
// (null: the bare id, with no slash). The URL parser resolves dot segments, so
// none reaches past the server's own address path.
function splitTarget(url: string): { id: string; rest: string | null; search: string } | null {
  let u: URL;
  try { u = new URL(`http://placeholder${url}`); } catch { return null; }
  const m = /^\/([^/]+)(\/.*)?$/.exec(u.pathname);
  return m && isServerId(m[1]) ? { id: m[1], rest: m[2] ?? null, search: u.search } : null;
}

export function buildServerProxy({ monitor, basePath = '' }: { monitor: ServerMonitor; basePath?: string }) {
  const prefixOf = (req: http.IncomingMessage, id: string): string => requestBase(req.headers, basePath) + serverPath(id);

  async function handler(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const notFound = () => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no such server', code: 'SERVER_NOT_FOUND' }));
    };
    const target = splitTarget(req.url ?? '');
    if (!target) return notFound();
    const { id, rest, search } = target;
    const prefix = prefixOf(req, id);
    if (rest === null) {
      if (!listServers().some(s => s.id === id)) return notFound();
      res.writeHead(301, { location: `${prefix}/${search}` });
      res.end();
      return;
    }
    const admission = await monitor.admit(id);
    if (res.destroyed) return;
    if (!admission) return notFound();
    if ('refused' in admission) return refuse(req, res, admission.refused);

    const { route } = admission;
    const mount: Mount = { id, prefix, address: new URL(route.address.url) };
    const unreachable = (detail: string) => refuse(req, res, { name: route.name, state: 'unreachable', detail });
    const up = route.open({ method: req.method, path: rest + search, headers: inwardHeaders(req.headers, mount) });
    relayResponse(up, res, {
      headersOf: (upRes) => proxiedHeaders(res, outwardHeaders(upRes.headers, mount)),
      onError: (e, started) => {
        if (started || res.headersSent || res.destroyed) return;
        route.failed();
        unreachable(serverErrorDetail(e));
      },
    });
    const release = route.track(() => {
      if (res.headersSent) res.destroy();
      else unreachable('it stopped answering');
      up.destroy();
    });
    res.on('close', () => {
      release();
      // The browser left: whatever the server is still producing stops there too.
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  }

  async function handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // Node leaves an upgraded socket with no listener, and an unheard error is fatal.
    socket.on('error', () => socket.destroy());
    const fail = (status: number) => {
      if (socket.destroyed) return;
      socket.end(rawHead(status, { connection: 'close' }), () => socket.destroy());
    };
    const target = splitTarget((req.url ?? '').slice('/servers'.length));
    if (!target || target.rest === null) return fail(404);
    const { id, rest, search } = target;
    const admission = await monitor.admit(id);
    if (socket.destroyed) return;
    if (!admission) return fail(404);
    if ('refused' in admission) return fail(503);

    const { route } = admission;
    const mount: Mount = { id, prefix: prefixOf(req, id), address: new URL(route.address.url) };
    const up = route.open({
      method: req.method,
      path: rest + search,
      headers: { ...inwardHeaders(req.headers, mount), connection: 'Upgrade', upgrade: req.headers.upgrade },
      upgrade: true,
    });
    let answered = false;
    const release = route.track(() => {
      if (answered) socket.destroy(); else fail(503);
      up.destroy();
    });
    socket.on('close', () => { release(); up.destroy(); });
    const noAnswer = () => {
      if (answered) { socket.destroy(); return; }
      if (socket.destroyed || socket.writableEnded) return;
      route.failed();
      fail(503);
    };
    up.on('error', noAnswer);
    up.on('upgrade', (upRes, upSocket: net.Socket, upHead: Buffer) => {
      answered = true;
      if (socket.destroyed) { upSocket.destroy(); return; }
      socket.write(rawHead(101, { ...outwardHeaders(upRes.headers, mount), connection: 'Upgrade', upgrade: upRes.headers.upgrade }), 'latin1');
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.setKeepAlive(true, SERVER_KEEPALIVE_MS);
      joinSockets(upSocket, socket);
    });
    // Anything but a 101 is the server's refusal, relayed as it is.
    up.on('response', (upRes) => {
      if (!isFinalStatus(upRes.statusCode)) {
        upRes.on('error', () => { /* destroyed below */ });
        up.destroy();
        noAnswer();
        return;
      }
      answered = true;
      upRes.on('error', () => socket.destroy());
      socket.write(rawHead(upRes.statusCode, { ...outwardHeaders(upRes.headers, mount), connection: 'close' }), 'latin1');
      upRes.pipe(socket);
    });
    up.end();
  }

  return { handler, handleUpgrade };
}
