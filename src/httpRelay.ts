import http from 'node:http';
import type { Duplex } from 'node:stream';

// The two halves every reverse proxy in cc shares (src/plugins/proxy.ts,
// src/servers/proxy.ts): an upstream answer streamed to the client, and two
// upgraded sockets joined. Bodies are never parsed or buffered.

/** Whether an upstream's status can end a request. Node's client also hands over ones below 100, and a 101 that names no protocol. */
export const isFinalStatus = (status: number | undefined): status is number => status !== undefined && status >= 200;

// The one way a head is written here. Node checks headers passed to its own
// writeHead by other rules when the response has none set yet, so they are
// always set first. Content-Length goes last: Node re-encodes a
// Content-Disposition written after it, which can put a line break in the head.
function writeHead(res: http.ServerResponse, status: number, { 'content-length': length, ...headers }: http.OutgoingHttpHeaders): void {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value!);
  if (length !== undefined) res.setHeader('content-length', length);
  res.writeHead(status);
}

/**
 * Streams the answer of `up` to `res`, its headers from `headersOf`. A body cut
 * short upstream destroys `res`, so it never reads as complete. `onError` gets
 * every error of `up`, and an answer that cannot be passed on as one; with
 * `started` true the answer is already on its way and the relay has dealt with
 * `res`, otherwise answering is the caller's.
 */
export function relayResponse(up: http.ClientRequest, res: http.ServerResponse, { headersOf, onError }: {
  headersOf: (upRes: http.IncomingMessage) => http.OutgoingHttpHeaders;
  onError: (e: Error, started: boolean) => void;
}): void {
  let streaming: http.IncomingMessage | null = null;
  let refused = false;
  const refuse = (why: string) => {
    refused = true;
    up.destroy();
    onError(new Error(`its answer cannot be passed on: ${why}`), false);
  };
  up.on('response', (upRes) => {
    // `headersOf` may take headers off `res`, which the caller's own answer needs.
    const own = Object.entries(res.getHeaders());
    try {
      const status = upRes.statusCode;
      if (!isFinalStatus(status)) throw new Error(`status ${status} is no final answer`);
      const headers = headersOf(upRes);
      // Tried on a stand-in with the same headers: a write that fails leaves a response unfit for another answer.
      writeHead(new http.ServerResponse(res.req), status, { ...res.getHeaders(), ...headers });
      writeHead(res, status, headers);
    } catch (e) {
      upRes.on('error', () => { /* destroyed below */ });
      if (!res.headersSent) for (const [name, value] of own) res.setHeader(name, value!);
      refuse((e as Error).message);
      return;
    }
    upRes.on('error', () => res.destroy());
    streaming = upRes;
    upRes.pipe(res);
  });
  // Unheard, a 101 to a plain request would close `up` with neither an answer nor an error.
  up.on('upgrade', (_upRes, upSocket) => {
    upSocket.destroy();
    refuse('it switched protocols unasked');
  });
  up.on('error', (e) => {
    if (refused) return;
    // Ending `res` here would race the pipe's remaining writes (an upstream
    // over-sending past its Content-Length): cut the pair instead, unless the
    // body already went out whole.
    if (streaming && !res.writableEnded) { streaming.unpipe(res); res.destroy(); }
    onError(e, streaming !== null);
  });
}

/** Pipes two sockets into each other and tears both down together, so neither side lingers. */
export function joinSockets(a: Duplex, b: Duplex): void {
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b);
  b.pipe(a);
}
