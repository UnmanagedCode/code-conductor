// The dialing end of a link: keeps one WebSocket open to the cc the user named
// (src/servers/uplinkStore.ts), so that one can show this cc without being able
// to open a connection to it. Every stream it opens is joined to this cc's own
// port, and to nothing else. Contract: docs/protocol/servers-link.md.
//
// Whoever answers at the address gets full control of this cc and is sent the
// key, so nothing is written to a connection before `openChecked` accepted its
// certificate.

import type http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { WebSocket } from 'ws';
import { BOOT_ID } from '../bootId.ts';
import { isRecord } from '../../shared/basics.ts';
import type { UplinkRow, UplinkState, UplinkStatus } from '../../shared/wireRows.ts';
import { diallerEnd, LINK_BOOT_HEADER, LINK_KEY_HEADER, LINK_PATH, LINK_PROTOCOL, LINK_WS_OPTIONS, type LinkRefusal } from './linkSession.ts';
import { basicAuth, serverErrorDetail, serverTimeout } from './outbound.ts';
import { probeHealth } from './probe.ts';
import { SERVER_TIMING, UPLINK_LINGER_MS, UPLINK_SILENT_TICKS, type ServerTiming } from './timing.ts';
import { readUplink, type Uplink } from './uplinkStore.ts';

export interface ServerUplink {
  start(): void;
  /** Dials no more; an open link takes no new connection and ends UPLINK_LINGER_MS later. */
  stop(): void;
  /** Takes up what is stored now and dials it at once, also when nothing changed; an unchanged one whose link is open keeps it. */
  sync(): void;
  row(): UplinkRow | null;
  /** Calls `fn` after every change of the status. */
  onStatus(fn: () => void): void;
}

/** What one failed attempt says. */
interface Failure { state: Exclude<UplinkState, 'connecting' | 'connected'>; detail: string | null; fingerprint?: string }

/** Failures that stay until a user changes something, here or on the other cc. */
const REFUSED: ReadonlySet<UplinkState> = new Set(['login_refused', 'certificate', 'key_refused', 'self']);

const REFUSALS: Record<LinkRefusal, Failure> = {
  LINK_KEY_REFUSED: { state: 'key_refused', detail: null },
  LINK_IS_SELF: { state: 'self', detail: 'this address leads back here' },
  LINK_VERSION: { state: 'outdated', detail: 'it speaks another version of the link' },
  LINK_OFF: { state: 'unreachable', detail: 'it takes no connections now' },
};
const REFUSAL_MAX_BYTES = 4 * 1024;

class CertificateRefused extends Error {
  fingerprint: string;
  constructor(fingerprint: string, why: string) { super(why); this.fingerprint = fingerprint; }
}

const connectionFailure = (e: unknown): Failure => (e instanceof CertificateRefused
  ? { state: 'certificate', detail: e.message, fingerprint: e.fingerprint }
  : { state: 'unreachable', detail: serverErrorDetail(e) });

/**
 * Opens a connection to `address` and, over https, checks its certificate: one
 * the system trusts for that host passes, and so does the one the user accepted.
 * Every request of this module goes over a socket from here, so none of them
 * can send anything before that. Rejects with CertificateRefused or the
 * connection's error.
 */
function openChecked({ url, certificate }: Uplink, timeoutMs: number, signal: AbortSignal): Promise<net.Socket> {
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  const at = { host, port: Number(u.port) || (secure ? 443 : 80) };
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ ...at, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], ...(net.isIP(host) ? {} : { servername: host }) })
      : net.connect(at);
    const fail = (e: Error) => { settle(); socket.destroy(); reject(e); };
    const timer = setTimeout(() => fail(serverTimeout(timeoutMs)), timeoutMs);
    const aborted = () => fail(new Error('cancelled'));
    const settle = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); };
    signal.addEventListener('abort', aborted);
    socket.on('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      if (socket instanceof tls.TLSSocket && !socket.authorized) {
        const fingerprint = socket.getPeerX509Certificate()?.fingerprint256;
        if (!fingerprint) { fail(new Error('it sent no certificate')); return; }
        if (fingerprint !== certificate) { fail(new CertificateRefused(fingerprint, String(socket.authorizationError))); return; }
      }
      settle();
      resolve(socket);
    });
    if (signal.aborted) aborted();
  });
}

// The refusal in an answer other than 101, by its exact code; null when it is not a portal's.
function readRefusal(res: http.IncomingMessage): Promise<Failure | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (failure: Failure | null) => { resolve(failure); res.destroy(); };
    res.on('error', () => done(null));
    res.on('close', () => done(null));
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > REFUSAL_MAX_BYTES) done(null); else chunks.push(chunk);
    });
    res.on('end', () => {
      let body: unknown = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not ours */ }
      const code = isRecord(body) && typeof body.code === 'string' ? body.code : '';
      done(Object.hasOwn(REFUSALS, code) ? REFUSALS[code as LinkRefusal] : null);
    });
  });
}

/** Where this cc itself listens: `HOST` can bind it to one address, where loopback is refused; a wildcard bind is reached over loopback. */
export function ownAddress({ address, port }: net.AddressInfo): { host: string; port: number } {
  return { host: address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address, port };
}

// One stored uplink being kept connected. A change, and a save without a link,
// gets a new Dial, so an attempt still running for the old one reports nothing.
interface Dial {
  uplink: Uplink;
  status: UplinkStatus;
  abort: AbortController;
  retry: NodeJS.Timeout | null;
  /** Ends the open link, if there is one. */
  cut: (() => void) | null;
}

const sameUplink = (a: Uplink, b: Uplink): boolean => JSON.stringify(a) === JSON.stringify(b);

export function createServerUplink({ own, timing = SERVER_TIMING, log = console }: {
  /** Where this cc listens, asked per connection. */
  own: () => net.AddressInfo;
  timing?: ServerTiming;
  log?: Pick<Console, 'log'>;
}): ServerUplink {
  const listeners: (() => void)[] = [];
  let running = false;
  let dial: Dial | null = null;

  function report(d: Dial, next: Partial<UplinkStatus> & Pick<UplinkStatus, 'state'>): void {
    const prev = d.status;
    // The name outlives a lost link: it is still the same cc.
    d.status = { name: prev.name, detail: null, fingerprint: null, ...next };
    const { state, name, detail, fingerprint } = d.status;
    if (state !== prev.state) log.log(`server uplink: ${state}${name ? ` ${JSON.stringify(name)}` : ''}${detail ? ` (${detail})` : ''}`);
    if (state !== prev.state || name !== prev.name || detail !== prev.detail || fingerprint !== prev.fingerprint) for (const fn of listeners) fn();
  }

  function begin(uplink: Uplink, status: UplinkStatus = { state: 'connecting', name: null, detail: null, fingerprint: null }): void {
    dial = { uplink, status, abort: new AbortController(), retry: null, cut: null };
    void attempt(dial);
  }

  function end(d: Dial): void {
    d.abort.abort();
    if (d.retry) clearTimeout(d.retry);
    d.cut?.();
  }

  function failed(d: Dial, failure: Failure): void {
    if (d.abort.signal.aborted) return;
    report(d, failure);
    d.retry = setTimeout(() => { d.retry = null; void attempt(d); }, REFUSED.has(failure.state) ? timing.uplinkRefusedRetryMs : timing.retryMs);
    d.retry.unref();
  }

  // One attempt. No step may outlast the limit docs/protocol/servers-link.md →
  // Dead links and retries counts it with: connect, upgrade and its answer, and
  // the health read, which runs only after an upgrade that did not time out.
  async function attempt(d: Dial): Promise<void> {
    const { uplink, abort: { signal } } = d;
    let socket: net.Socket;
    try { socket = await openChecked(uplink, timing.connectTimeoutMs, signal); }
    catch (e) { failed(d, connectionFailure(e)); return; }
    const answer = await upgrade(d, socket);
    if (answer === 'open' || signal.aborted) return;
    failed(d, answer ?? await askHealth(uplink, signal));
  }

  // Asks for the link on `socket`. Answers 'open' once it is open, why not when the answer says it, null when it does not.
  function upgrade(d: Dial, socket: net.Socket): Promise<'open' | Failure | null> {
    const { uplink, abort: { signal } } = d;
    return new Promise((resolve) => {
      const ws = new WebSocket(uplink.url.replace(/^http/, 'ws') + LINK_PATH, [LINK_PROTOCOL], {
        ...LINK_WS_OPTIONS,
        createConnection: () => socket,
        followRedirects: false,
        headers: {
          [LINK_KEY_HEADER]: uplink.key,
          [LINK_BOOT_HEADER]: BOOT_ID,
          ...(uplink.login ? { authorization: basicAuth(uplink.login) } : {}),
        },
      });
      const settle = (result: 'open' | Failure | null) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        if (result !== 'open') socket.destroy();
        resolve(result);
      };
      const aborted = () => settle(null);
      const timer = setTimeout(() => settle({ state: 'unreachable', detail: serverErrorDetail(serverTimeout(timing.uplinkAnswerMs)) }), timing.uplinkAnswerMs);
      signal.addEventListener('abort', aborted);
      ws.on('error', () => settle(null));
      ws.on('unexpected-response', (_req, res) => {
        const status = res.statusCode;
        void readRefusal(res).then((refusal) => {
          settle(refusal ?? (status === 401 || status === 403 ? { state: 'login_refused', detail: `HTTP ${status}` } : null));
        });
      });
      ws.on('open', () => { settle('open'); hold(d, ws); });
      if (signal.aborted) aborted();
    });
  }

  // What answers at the address when it opened no link and did not say why. Without the key: whatever this is, it is no portal that knows it.
  async function askHealth(uplink: Uplink, signal: AbortSignal): Promise<Failure> {
    const deadline = performance.now() + timing.probeTimeoutMs;
    let socket: net.Socket;
    try { socket = await openChecked(uplink, Math.min(timing.connectTimeoutMs, timing.probeTimeoutMs), signal); }
    catch (e) { return connectionFailure(e); }
    const aborted = () => { socket.destroy(); };
    signal.addEventListener('abort', aborted);
    const { state, detail, health } = await probeHealth({ url: uplink.url, login: uplink.login, dial: () => socket }, { timing, deadline });
    signal.removeEventListener('abort', aborted);
    socket.destroy();
    if (state !== 'ok' && state !== 'outdated') return { state, detail };
    return health?.acceptsLinks === true
      ? { state: 'unreachable', detail: 'the address answers but passes no WebSocket on' }
      : { state: 'outdated', detail: 'it takes no connections from other ccs yet' };
  }

  // Keeps an open link until it closes or falls silent.
  function hold(d: Dial, ws: WebSocket): void {
    let silent = 0;
    const heard = () => { silent = 0; };
    const link = diallerEnd(ws, (name) => {
      if (!running || dial !== d) return null;
      report(d, { state: 'connected', name: name || null });
      return ownAddress(own());
    });
    for (const event of ['message', 'ping', 'pong'] as const) ws.on(event, heard);
    // Its pings also keep a front from closing an idle link.
    const ticks = setInterval(() => {
      if (++silent >= UPLINK_SILENT_TICKS) link.destroy();
      else ws.ping();
    }, timing.uplinkTickMs);
    ticks.unref();
    d.cut = link.destroy;
    ws.on('close', () => {
      clearInterval(ticks);
      d.cut = null;
      failed(d, { state: 'unreachable', detail: 'the connection was lost' });
    });
  }

  function sync(): void {
    if (!running) return;
    const uplink = readUplink();
    if (dial && uplink && sameUplink(dial.uplink, uplink)) {
      if (dial.cut) return;
      // An attempt under way may end in what the user has just put right, so it starts over. What the last one
      // found goes: a failure that stayed the same would otherwise tell the user nothing of this attempt.
      end(dial);
      begin(uplink, { state: 'connecting', name: dial.status.name, detail: null, fingerprint: null });
      for (const fn of listeners) fn();
      return;
    }
    if (dial) end(dial);
    dial = null;
    if (uplink) begin(uplink);
    for (const fn of listeners) fn();
  }

  return {
    start() {
      running = true;
      sync();
    },
    stop() {
      if (!running) return;
      running = false;
      const d = dial;
      dial = null;
      if (!d) return;
      const { cut } = d;
      d.cut = null;
      end(d);
      // After an immediate: what follows a stop can hold the event loop longer
      // than the whole wait, and the last line must be read before the timer runs.
      if (cut) setImmediate(() => { setTimeout(cut, UPLINK_LINGER_MS); });
    },
    sync,
    row() {
      const uplink = readUplink();
      if (!uplink) return null;
      const status = dial?.status ?? { state: 'connecting', name: null, detail: null, fingerprint: null };
      return { url: uplink.url, hasLogin: uplink.login !== null, certificate: uplink.certificate, status: { ...status } };
    },
    onStatus(fn) { listeners.push(fn); },
  };
}
