import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { proxiedHeaders } from '../securityHeaders.ts';
import { FORWARDED_BASE_HEADER, requestBase } from '../basePath.ts';
import { joinSockets, relayResponse } from '../httpRelay.ts';

// Same-origin reverse proxy for plugin backends — `/plugins/<id>/*` → the
// child's `/*`. Hand-rolled on node:http/node:net: bodies are never parsed,
// requests stream straight through (SSE included), and WebSocket upgrades are
// piped as raw sockets.
//
// buildPluginProxy's `handler` is express-mounted at /plugins, so its req.url
// has the prefix already stripped ('/<id>/…'); `handleUpgrade` is dispatched
// raw from server.on('upgrade') and sees the full URL ('/plugins/<id>/…').

// The plugin-host subset this proxy consumes. Defined locally because proxy
// converts before src/plugins/registry.ts (which returns the real host);
// registry's host type must satisfy it at the composition root (server.ts).
export interface PluginHostProxyLike {
  ensureStarted(id: string): Promise<void>;
  // `port` is null only when no child record exists yet — every call site here
  // runs after ensureStarted() resolved, so the null branch is defensive.
  runtimeInfo(id: string): { status: string; port: number | null };
  reportUpstreamFailure(id: string): void;
}

const ID_PART_RE = /^\/([a-z][a-z0-9-]*)(\/.*)?$/;

// Reconstruct the raw header block from req.rawHeaders (name/value pairs),
// preserving order and casing (matters for Sec-WebSocket-* on upgrades).
// FORWARDED_BASE_HEADER, when present, is sent once and says `prefix`, as on a request.
function rawHeaderLines(rawHeaders: string[], prefix: string): string {
  let out = '';
  let baseSent = false;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const isBase = rawHeaders[i].toLowerCase() === FORWARDED_BASE_HEADER;
    if (isBase && baseSent) continue;
    baseSent ||= isBase;
    out += `${rawHeaders[i]}: ${isBase ? prefix : rawHeaders[i + 1]}\r\n`;
  }
  return out;
}

function jsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function buildPluginProxy({ pluginHost, basePath = '' }: { pluginHost: PluginHostProxyLike | null; basePath?: string }) {
  const prefixOf = (req: http.IncomingMessage, id: string): string => `${requestBase(req.headers, basePath)}/plugins/${id}`;

  async function handler(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!pluginHost) return jsonResponse(res, 404, { error: 'plugins are not available' });
    const u = new URL(req.url ?? '', 'http://placeholder');
    const m = ID_PART_RE.exec(u.pathname);
    if (!m) return jsonResponse(res, 404, { error: 'no plugin id in path' });
    const [, id, subpath] = m;
    const prefix = prefixOf(req, id);

    // Bare /plugins/<id> → /plugins/<id>/ so the child's relative asset
    // URLs resolve under its prefix.
    if (subpath === undefined) {
      res.writeHead(301, { location: `${prefix}/${u.search}` });
      res.end();
      return;
    }

    try {
      await pluginHost.ensureStarted(id);
    } catch (e) {
      const err = e as { statusCode?: unknown; status?: unknown; tail?: unknown; retryAfter?: unknown; message?: unknown };
      return jsonResponse(res, typeof err.statusCode === 'number' ? err.statusCode : 500, {
        error: String(err.message ?? ''),
        ...(err.status !== undefined ? { status: err.status } : {}),
        ...(err.tail !== undefined ? { tail: err.tail } : {}),
        ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
      });
    }
    const { port } = pluginHost.runtimeInfo(id);
    // Post-ensureStarted the child has a port; null means it vanished in the
    // gap — fail closed rather than forward to a default/null port.
    if (port == null) return jsonResponse(res, 503, { error: `plugin '${id}' has no running backend` });

    const up = http.request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: subpath + u.search,
      headers: {
        ...req.headers,
        'x-forwarded-prefix': prefix,
        // A plugin that is itself a cc sits below this prefix, not at the one received.
        ...(FORWARDED_BASE_HEADER in req.headers ? { [FORWARDED_BASE_HEADER]: prefix } : {}),
        'x-forwarded-host': req.headers.host ?? '',
        'x-forwarded-proto': 'http',
        'x-forwarded-for': req.socket.remoteAddress ?? '',
      },
    });
    relayResponse(up, res, {
      headersOf: (upRes) => {
        // cc's own security headers are dropped and a framing default added
        // (proxiedHeaders); the plugin's CSP and MIME types stay its own.
        const headers = proxiedHeaders(res, upRes.headers);
        // Root-relative redirects from the child point back into its prefix.
        if (typeof headers.location === 'string' && headers.location.startsWith('/')) {
          headers.location = `${prefix}${headers.location}`;
        }
        return headers;
      },
      onError: (e, started) => {
        pluginHost.reportUpstreamFailure(id);
        if (!started) jsonResponse(res, 502, { error: `plugin upstream error: ${e.message}` });
      },
    });
    req.pipe(up);
  }

  async function handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const fail = (status: number, text: string) => {
      try { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`); } catch { /* gone */ }
      socket.destroy();
    };
    if (!pluginHost) return fail(404, 'Not Found');
    const u = new URL(req.url ?? '', 'http://placeholder');
    const m = /^\/plugins\/([a-z][a-z0-9-]*)(\/.*)$/.exec(u.pathname);
    if (!m) return fail(404, 'Not Found');
    const [, id, subpath] = m;

    try {
      await pluginHost.ensureStarted(id);
    } catch {
      return fail(503, 'Service Unavailable');
    }
    const { port } = pluginHost.runtimeInfo(id);
    if (port == null) return fail(503, 'Service Unavailable');

    const up = net.connect(port, '127.0.0.1');
    up.on('error', () => pluginHost.reportUpstreamFailure(id));
    // Replay the handshake with a rewritten request line; rawHeaders keeps the
    // original order/casing (Sec-WebSocket-* et al). Written while connecting,
    // so it is queued ahead of anything the join pipes.
    up.write(`${req.method} ${subpath + u.search} HTTP/1.1\r\n${rawHeaderLines(req.rawHeaders, prefixOf(req, id))}\r\n`);
    if (head && head.length) up.write(head);
    joinSockets(up, socket);
  }

  return { handler, handleUpgrade };
}
