// The one place that opens a request to another cc, for checks and for
// forwarding alike.

import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { errCode, errMsg } from '../../shared/basics.ts';
import { SERVER_IDLE_SOCKET_MS, SERVER_KEEPALIVE_MS } from './timing.ts';
import type { ServerAddress, ServerLogin } from './store.ts';

/** Where a request goes. With `dial` it goes over the connection that opens, which is ready and secured already; `url` then only names the host and the path. */
export interface ServerTarget extends ServerAddress { dial?: () => Duplex }

const isHttps = (url: URL): boolean => url.protocol === 'https:';

/** The address's own path with no trailing slash; '' at the root. */
export const addressPath = (url: URL): string => url.pathname.replace(/\/+$/, '');

/** The error of an answer or a connection that did not come in time. */
export function serverTimeout(ms: number): Error {
  return Object.assign(new Error(`no answer in ${ms / 1000} s`), { code: 'ETIMEDOUT' });
}

/** Whether `e` says only that nothing came back in time, by cc's clock or the OS's. A name with several addresses fails with one error per address. */
export function isServerTimeout(e: unknown): boolean {
  if (e instanceof AggregateError && e.errors.length > 0) return e.errors.some(isServerTimeout);
  return errCode(e) === 'ETIMEDOUT';
}

/** The short cause a failed request is shown with. An AggregateError's own message is empty. */
export function serverErrorDetail(e: unknown): string {
  if (e instanceof AggregateError && e.errors.length > 0) return serverErrorDetail(e.errors[0]);
  return errMsg(e) || errCode(e) || 'request failed';
}

export const basicAuth = ({ user, password }: ServerLogin): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

/** A keep-alive agent for one server. */
export function serverAgent({ url }: ServerAddress): http.Agent {
  return new (isHttps(new URL(url)) ? https : http).Agent({ keepAlive: true, timeout: SERVER_IDLE_SOCKET_MS });
}

/**
 * Opens a request to a server; `path` is the target below the address's own
 * path. `Host` is the address's, so a front that routes by it finds the server,
 * and a stored login replaces any `authorization` in `headers`. Without `agent`
 * the request gets a connection of its own.
 */
export function openServerRequest({ url, login, dial }: ServerTarget, { method = 'GET', path, headers = {}, agent, connectTimeoutMs }: {
  method?: string; path: string; headers?: http.OutgoingHttpHeaders; agent?: http.Agent; connectTimeoutMs: number;
}): http.ClientRequest {
  const u = new URL(url);
  const secure = isHttps(u);
  let dialled: Duplex | undefined;
  const req = (secure && !dial ? https : http).request({
    // An IPv6 literal is bracketed in a URL and bare for a connect.
    hostname: u.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: u.port || (secure ? 443 : 80),
    method,
    path: addressPath(u) + path,
    // `createConnection` is asked only without an agent, and `false` stands for a new one.
    ...(dial ? { createConnection: () => (dialled = dial()) } : { agent: agent ?? false }),
    headers: {
      ...headers,
      host: u.host,
      ...(login ? { authorization: basicAuth(login) } : {}),
    },
  });
  if (dial) {
    // For an upgrade that gets a plain answer: its `Connection` header makes Node
    // keep the connection for a next request, and without an agent none comes, so
    // the stream would stay open as long as the link. Node ends any other itself.
    req.once('response', (res) => { res.once('close', () => { dialled?.destroy(); }); });
    return req;
  }
  req.once('socket', (socket) => {
    // A reused keep-alive socket is connected already.
    if (!socket.connecting) return;
    const timer = setTimeout(() => req.destroy(serverTimeout(connectTimeoutMs)), connectTimeoutMs);
    const settled = () => clearTimeout(timer);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      settled();
      // A connection of its own can become a WebSocket, which may be silent for long.
      if (!agent) socket.setKeepAlive(true, SERVER_KEEPALIVE_MS);
    });
    socket.once('close', settled);
  });
  return req;
}
