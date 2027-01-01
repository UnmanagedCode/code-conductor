// Watches every server on the list: checks each on its own timer, holds what
// the last check found, and decides whether the portal forwards to it at all. It
// also holds each server's connections, so a server that goes down is cut and
// a hanging one cannot keep the browser's connections. When a result takes
// effect: docs/protocol/servers.md.

import type http from 'node:http';
import { SERVER_TIMEOUTS_TO_CUT, SERVER_TIMING, type ServerTiming } from './timing.ts';
import { ccName, listServers, onServersChanged } from './store.ts';
import type { DialInServer, ServerAddress, ServerRecord } from './store.ts';
import type { ServerLink, ServerLinks } from './links.ts';
import { openServerRequest, serverAgent, type ServerTarget } from './outbound.ts';
import { checkServer, probeServer, type CheckResult, type ProbeResult } from './probe.ts';
import type { ServerRow, ServerState, ServerStatus } from '../../shared/wireRows.ts';

/** A server the portal may forward to right now. */
export interface ServerRoute {
  name: string;
  address: ServerAddress;
  /** Opens a request to it. `upgrade` gives the request a connection of its own, since it will not come back to the pool. */
  open(req: { method?: string; path: string; headers: http.OutgoingHttpHeaders; upgrade?: boolean }): http.ClientRequest;
  /** Registers open traffic: `cut` is called once if the server goes down, changes address, loses its link or leaves the list. Returns the release. */
  track(cut: () => void): () => void;
  /** Says a forwarded request could not reach the server, so it is checked now rather than at the next poll. */
  failed(): void;
}
export type Admission =
  | { route: ServerRoute }
  | { refused: { name: string; state: Exclude<ServerState, 'checking' | 'ok'>; detail: string | null } };

export interface ServerMonitor {
  start(): void;
  stop(): void;
  row(server: ServerRecord): ServerRow;
  /** Whether to forward to `id`; null for an unknown id. Waits for the first check of a server that has had none. */
  admit(id: string): Promise<Admission | null>;
  /** What answers at an address, which need not be on the list, or from a server that dials in; changes nothing. */
  probe(server: ServerAddress | DialInServer): Promise<ProbeResult>;
  /** Calls `fn` after every change of a server's state, waiting count or detail that a check found. */
  onStatus(fn: () => void): void;
}

// One server at one address or over one link. An edited address or login, and
// another link, get a new Watch, so a check still running for the old one cannot
// report into it. A server that dials in and has no link has a Watch that
// checks nothing: it is NOT_CONNECTED.
interface Watch {
  server: ServerRecord;
  /** Null for a server without a link. */
  target: ServerTarget | null;
  /** Null for a server with an address, and for one without a link. */
  link: ServerLink | null;
  /** None over a link, where each request has a stream of its own. */
  agent: http.Agent | undefined;
  status: ServerStatus;
  /** Timed-out checks in a row. */
  timeouts: number;
  checking: boolean;
  timer: NodeJS.Timeout | null;
  open: Set<() => void>;
  /** Callers of admit() waiting for the first result. */
  waiters: Set<() => void>;
  ended: boolean;
}

const UNCHECKED: ServerStatus = { state: 'checking', waiting: null, detail: null };
/** A server that dials in, while it does not. */
const NOT_CONNECTED = { state: 'unreachable', waiting: null, detail: 'it is not connected' } as const;

const sameAddress = (a: ServerRecord, b: ServerRecord): boolean =>
  a.url === b.url && a.login?.user === b.login?.user && a.login?.password === b.login?.password;

export function createServerMonitor({ timing = SERVER_TIMING, log = console, check = checkServer, links = null }: {
  timing?: ServerTiming;
  /** The links servers dialled in with; without it none ever does. */
  links?: Pick<ServerLinks, 'get' | 'onChange'> | null;
  log?: Pick<Console, 'log'>;
  // A test seam: one check, without the network.
  check?: (target: ServerTarget, opts: { agent?: http.Agent; timing: ServerTiming }) => Promise<CheckResult>;
} = {}): ServerMonitor {
  const watches = new Map<string, Watch>();
  const listeners: (() => void)[] = [];
  let unsubscribe: (() => void) | null = null;

  function arm(w: Watch, ms: number): void {
    w.timer = setTimeout(() => { void run(w); }, ms);
    w.timer.unref();
  }

  async function run(w: Watch): Promise<void> {
    if (!w.target) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    w.checking = true;
    const result = await check(w.target, { agent: w.agent, timing });
    if (w.ended) return;
    w.checking = false;
    w.timeouts = result.timedOut ? w.timeouts + 1 : 0;
    // A busy cc can miss one check: that alone changes nothing.
    if (result.timedOut && w.timeouts < SERVER_TIMEOUTS_TO_CUT) { arm(w, timing.retryMs); return; }
    arm(w, result.state === 'ok' ? timing.pollMs : timing.retryMs);
    apply(w, { state: result.state, waiting: result.waiting, detail: result.detail });
    // A link that carries no answers: the other cc dials again once it notices.
    if (result.timedOut) w.link?.terminate();
  }

  function apply(w: Watch, next: ServerStatus): void {
    const prev = w.status;
    w.status = next;
    if (next.state !== 'ok') cut(w);
    release(w);
    announce(w, prev);
  }

  function announce({ server: { id, name }, status: next }: Watch, prev: ServerStatus): void {
    if (next.state !== prev.state) log.log(`server ${id} ${JSON.stringify(name)}: ${next.state}${next.detail ? ` (${next.detail})` : ''}`);
    if (next.state !== prev.state || next.waiting !== prev.waiting || next.detail !== prev.detail) for (const fn of listeners) fn();
  }

  function cut(w: Watch): void {
    const open = [...w.open];
    w.open.clear();
    for (const fn of open) fn();
  }

  function release(w: Watch): void {
    const waiting = [...w.waiters];
    w.waiters.clear();
    for (const fn of waiting) fn();
  }

  function end(w: Watch): void {
    w.ended = true;
    if (w.timer) clearTimeout(w.timer);
    watches.delete(w.server.id);
    cut(w);
    w.agent?.destroy();
    release(w);
  }

  // The watches follow the list and the links: a new or re-addressed server, and a new link, is checked at once.
  function sync(): void {
    const servers = listServers();
    const listed = new Set(servers.map(s => s.id));
    for (const w of [...watches.values()]) if (!listed.has(w.server.id)) end(w);
    for (const server of servers) {
      const known = watches.get(server.id);
      const link = server.url === null ? links?.get(server.id) ?? null : null;
      if (known && known.link === link && sameAddress(known.server, server)) { known.server = server; continue; }
      if (known) end(known);
      const target = server.url === null ? link?.target ?? null : server;
      const w: Watch = {
        server, target, link, agent: server.url === null ? undefined : serverAgent(server), status: target ? UNCHECKED : NOT_CONNECTED, timeouts: 0,
        checking: false, timer: null, open: new Set(), waiters: new Set(), ended: false,
      };
      watches.set(server.id, w);
      void run(w);
      // A changed address shows by the change of the list; a link that came or went, only by this.
      if (known && server.url === null) announce(w, known.status);
    }
  }

  function routeOf(w: Watch, target: ServerTarget): ServerRoute {
    return {
      name: w.server.name,
      address: target,
      open: ({ upgrade, ...req }) => openServerRequest(target, { ...req, agent: upgrade ? undefined : w.agent, connectTimeoutMs: timing.connectTimeoutMs }),
      track: (fn) => { w.open.add(fn); return () => { w.open.delete(fn); }; },
      failed: () => {
        // After a first timeout the next check keeps its full wait: brought
        // forward, it could cut a cc that is only busy.
        if (w.ended || w.checking || w.timeouts > 0) return;
        void run(w);
      },
    };
  }

  links?.onChange(() => { if (unsubscribe) sync(); });

  return {
    start() {
      if (unsubscribe) return;
      unsubscribe = onServersChanged(sync);
      sync();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      for (const w of [...watches.values()]) end(w);
    },
    row({ id, name, letters, color, url, login }) {
      return { id, name, letters, color, url, hasLogin: login !== null, status: { ...(watches.get(id)?.status ?? (url === null ? NOT_CONNECTED : UNCHECKED)) } };
    },
    async admit(id) {
      for (;;) {
        const w = watches.get(id);
        if (!w) {
          // Listed but not watched: this monitor is not running (a headless run), so nothing would bound a hang.
          const server = unsubscribe ? undefined : listServers().find(s => s.id === id);
          return server ? { refused: { name: server.name, state: 'unreachable', detail: `${ccName()} is not forwarding to servers` } } : null;
        }
        const { state, detail } = w.status;
        if (state === 'ok' && w.target) return { route: routeOf(w, w.target) };
        if (state !== 'checking' && state !== 'ok') return { refused: { name: w.server.name, state, detail } };
        await new Promise<void>((resolve) => { w.waiters.add(resolve); });
      }
    },
    async probe(server) {
      const target = server.url === null ? links?.get(server.id)?.target : server;
      return target ? probeServer(target, { timing }) : { state: NOT_CONNECTED.state, detail: NOT_CONNECTED.detail, timedOut: false };
    },
    onStatus(fn) { listeners.push(fn); },
  };
}
