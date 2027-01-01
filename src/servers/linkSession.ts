// What both ends of a link share: HTTP/2 inside one WebSocket. The portal is
// the HTTP/2 client and opens one CONNECT stream per connection it wants to the
// other cc (src/servers/links.ts); that cc is the HTTP/2 server and joins each
// stream to its own port (src/servers/uplink.ts). Contract:
// docs/protocol/servers-link.md.

import http2 from 'node:http2';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { createWebSocketStream, type WebSocket } from 'ws';

/** Where a portal takes links, below its address. An upgrade only. */
export const LINK_PATH = '/api/servers/link';
export const LINK_PROTOCOL = 'cc-link.1';
export const LINK_KEY_HEADER = 'x-cc-link-key';
/** The dialing cc's boot id, so that one that dials itself is told. */
export const LINK_BOOT_HEADER = 'x-cc-link-boot';
/** On every CONNECT: the portal's name, URI-encoded. */
export const LINK_NAME_HEADER = 'cc-name';

/** Why a portal refuses a link: the `code` of its JSON answer. */
export type LinkRefusal = 'LINK_KEY_REFUSED' | 'LINK_IS_SELF' | 'LINK_VERSION' | 'LINK_IN_USE' | 'LINK_OFF';

/** One WebSocket message. HTTP/2 writes one frame at a time, far below this. */
const LINK_MAX_PAYLOAD = 1024 * 1024;
/** What both ends pass to `ws`. HTTP/2 frames mostly carry bodies that are compressed already. */
export const LINK_WS_OPTIONS = { maxPayload: LINK_MAX_PAYLOAD, perMessageDeflate: false } as const;

/** The smallest receive window: little enough that a slow line does not queue seconds of it. */
export const LINK_WINDOW_MIN = 64 * 1024;
/** The largest one: a fast line with a long round trip needs this much under way. */
export const LINK_WINDOW_MAX = 8 * 1024 * 1024;
/** Unread data all stalled streams of a link may hold together. */
const LINK_BUFFER_BUDGET = 64 * 1024 * 1024;
const LINK_MAX_STREAMS = 1000;
/** In MB. Node refuses new streams above its own default of 10. */
const LINK_SESSION_MEMORY_MB = 128;
// A message below this is no bulk data. Measured on those too, the two ends'
// pings would answer each other for ever on an idle link.
const MEASURED_MESSAGE_MIN = 1024;
// What the window is while the bare line is measured: a queue of nothing, and a
// frame that fills it is no bulk message. Never 0: nghttp2 announces a window it
// gives back only when more data arrives, and a sender with no window sends none.
const BARE_WINDOW = 512;
/** How long a measurement of the bare line stands while bulk data flows. */
const BASE_PERIOD_MS = 30_000;

export interface LinkEnd {
  session: http2.Http2Session;
  /** Ends the link at once, every open stream with it. */
  destroy(): void;
}

/** The part of a session `tuneWindows` drives. */
export type TunedSession = Pick<http2.Http2Session, 'destroyed' | 'ping' | 'setLocalWindowSize' | 'settings'>;

// The window has to follow the line: Node's default of 64 KB carries about
// 1 MB/s at 50 ms, and a fixed large one queues seconds of data on a slow line,
// which every small answer then waits behind. So it doubles while a round trip
// brings at least a third of it in about the bare line's time, and halves once
// round trips say that a queue builds up. Node gives the session window back on
// receipt, so an unread stream holds up only itself; the per-stream window
// shrinks with the number of those, which bounds the memory they hold.
//
// The bare line's round trip cannot be read off a busy one: on a slow line even
// the smallest window is a queue, so every sample of a download contains it.
// So when bulk data flows and the last bare measurement is missing or old, this
// end grants next to nothing until what is under way has arrived, and measures then.
export function tuneWindows(
  ws: Pick<WebSocket, 'on'>, session: TunedSession, streams: ReadonlySet<Pick<http2.Http2Stream, 'readableLength'>>, now: () => number = () => performance.now(),
): void {
  let window = LINK_WINDOW_MIN;
  /** Bulk bytes since the ping under way was sent. */
  let received = 0;
  let pinging = false;
  let base = Infinity;
  let baseAt = -Infinity;
  let appliedPerStream = 0;
  let settling = false;

  function perStream(): number {
    const stalled = [...streams].filter(s => s.readableLength >= LINK_WINDOW_MIN).length;
    const share = 2 ** Math.floor(Math.log2(LINK_BUFFER_BUDGET / (1 + stalled)));
    return Math.max(LINK_WINDOW_MIN, Math.min(window, share));
  }

  function applyPerStream(): void {
    const size = perStream();
    // One SETTINGS frame at a time; the next measurement applies what changed meanwhile.
    if (size === appliedPerStream || settling || session.destroyed) return;
    settling = true;
    appliedPerStream = size;
    session.settings({ initialWindowSize: size }, () => { settling = false; });
  }

  function roundTrip(done: (rtt: number) => void): void {
    received = 0;
    pinging = session.ping((err, rtt) => {
      pinging = false;
      if (!err && !session.destroyed) done(rtt);
    });
  }

  function measureBase(): void {
    roundTrip((rtt) => {
      // The sender still had some of the window to use.
      if (received > 0) { measureBase(); return; }
      base = rtt;
      baseAt = now();
      session.setLocalWindowSize(window);
    });
  }

  function measured(rtt: number): void {
    base = Math.min(base, rtt);
    const before = window;
    if (rtt > 2 * base + 100) window = Math.max(LINK_WINDOW_MIN, window / 2);
    else if (received >= window / 3 && rtt <= 1.25 * base + 10) window = Math.min(LINK_WINDOW_MAX, window * 2);
    if (window !== before) session.setLocalWindowSize(window);
    applyPerStream();
  }

  ws.on('message', (data: Buffer) => {
    if (data.length < MEASURED_MESSAGE_MIN) return;
    received += data.length;
    if (pinging || session.destroyed) return;
    if (now() - baseAt < BASE_PERIOD_MS) { roundTrip(measured); return; }
    session.setLocalWindowSize(BARE_WINDOW);
    measureBase();
  });
}

// An unheard error on any of these would end the process; what it means for the
// link always shows as a close.
const ignoreErrors = (e: { on(event: 'error', fn: () => void): unknown }): void => { e.on('error', () => {}); };

function linkEnd<S extends http2.Http2Session>(ws: WebSocket, open: (duplex: Duplex) => S): { end: LinkEnd; session: S; track(stream: http2.Http2Stream): void } {
  const duplex = createWebSocketStream(ws);
  ignoreErrors(ws);
  ignoreErrors(duplex);
  const session = open(duplex);
  ignoreErrors(session);
  const streams = new Set<http2.Http2Stream>();
  tuneWindows(ws, session, streams);
  const destroy = () => { session.destroy(); ws.terminate(); };
  ws.on('close', destroy);
  session.on('close', destroy);
  return {
    end: { session, destroy },
    session,
    track(stream) {
      ignoreErrors(stream);
      streams.add(stream);
      stream.on('close', () => { streams.delete(stream); });
    },
  };
}

const settings = { initialWindowSize: LINK_WINDOW_MIN };

/** The portal's end. `connect` opens a connection to the other cc's own port and throws once the link is gone. Call it as soon as `ws` is open. */
export function portalEnd(ws: WebSocket): LinkEnd & { connect(name: string): Duplex } {
  const { end, session, track } = linkEnd(ws, (duplex) => http2.connect('http://localhost', {
    createConnection: () => duplex, settings: { ...settings, enablePush: false }, maxSessionMemory: LINK_SESSION_MEMORY_MB,
  }));
  return {
    ...end,
    connect(name) {
      const stream = session.request(
        { ':method': 'CONNECT', ':authority': 'localhost', [LINK_NAME_HEADER]: encodeURIComponent(name.toWellFormed()) },
        { endStream: false },
      );
      track(stream);
      // Destroyed without an error, Node resets a stream with "no error", and
      // the other end then keeps one it still has data for, connection included.
      const destroy = stream.destroy;
      stream.destroy = (error) => {
        if (!stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL);
        return destroy.call(stream, error);
      };
      return stream;
    },
  };
}

/** The dialing cc's end. `accept` answers where to join a stream to, or null to refuse it; the authority a stream names is ignored, so a portal reaches nothing else. Call it as soon as `ws` is open. */
export function diallerEnd(ws: WebSocket, accept: (name: string) => net.TcpNetConnectOpts | null): LinkEnd {
  const { end, session, track } = linkEnd(ws, (duplex) => http2.performServerHandshake(duplex, {
    settings: { ...settings, maxConcurrentStreams: LINK_MAX_STREAMS }, maxSessionMemory: LINK_SESSION_MEMORY_MB,
  }));
  session.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
    track(stream);
    const to = headers[':method'] === 'CONNECT' ? accept(decodedName(headers[LINK_NAME_HEADER])) : null;
    if (!to) { stream.close(http2.constants.NGHTTP2_REFUSED_STREAM); return; }
    stream.respond({ ':status': 200 });
    joinTcp(stream, net.connect(to));
  });
  return end;
}

function decodedName(raw: string | string[] | undefined): string {
  try { return decodeURIComponent(String(raw ?? '')); } catch { return ''; }
}

// Not joinSockets (src/httpRelay.ts): that destroys one side as soon as the
// other closes, and a response whose connection is done can still wait here for
// window.
function joinTcp(stream: http2.ServerHttp2Stream, socket: net.Socket): void {
  socket.setNoDelay(true);
  let ended = false;
  socket.on('end', () => { ended = true; });
  socket.on('error', () => { /* closes, without an end */ });
  socket.on('close', () => { if (!ended) stream.close(http2.constants.NGHTTP2_CONNECT_ERROR); });
  stream.on('close', () => { socket.destroy(); });
  stream.pipe(socket);
  socket.pipe(stream);
}
