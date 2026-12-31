import type http from 'node:http';
import type { Duplex } from 'node:stream';

// The two halves every reverse proxy in cc shares (src/plugins/proxy.ts,
// src/servers/proxy.ts): an upstream answer streamed to the client, and two
// upgraded sockets joined. Bodies are never parsed or buffered.

/**
 * Streams the answer of `up` to `res`, its headers from `headersOf`. A body cut
 * short upstream destroys `res`, so it never reads as complete. `onError` gets
 * every error of `up`; with `started` true the answer is already on its way and
 * the relay has dealt with `res`, otherwise answering is the caller's.
 */
export function relayResponse(up: http.ClientRequest, res: http.ServerResponse, { headersOf, onError }: {
  headersOf: (upRes: http.IncomingMessage) => http.OutgoingHttpHeaders;
  onError: (e: Error, started: boolean) => void;
}): void {
  let streaming: http.IncomingMessage | null = null;
  up.on('response', (upRes) => {
    const headers = headersOf(upRes);
    upRes.on('error', () => res.destroy());
    streaming = upRes;
    res.writeHead(upRes.statusCode || 502, headers);
    upRes.pipe(res);
  });
  up.on('error', (e) => {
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
