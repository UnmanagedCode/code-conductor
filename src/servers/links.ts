// The portal's end of every link: other ccs dial LINK_PATH with the key of
// their entry on the list, and the portal then reaches them over that one
// connection. One link per entry; the first keeps it while it lives. Contract:
// docs/protocol/servers-link.md → The endpoint.

import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { BOOT_ID } from '../bootId.ts';
import { LINK_BOOT_HEADER, LINK_KEY_HEADER, LINK_PROTOCOL, LINK_WS_OPTIONS, portalEnd, type LinkRefusal } from './linkSession.ts';
import type { ServerTarget } from './outbound.ts';
import { ccName, listServers, onServersChanged, serverByKey } from './store.ts';
import { SERVER_TIMING, type ServerTiming } from './timing.ts';

/** The open link of one server. A new connection is a new object. */
export interface ServerLink {
  /** What to send its requests to. */
  target: ServerTarget;
  /** Ends it at once, and everything open over it. */
  terminate(): void;
}

export interface ServerLinks {
  start(): void;
  /** Ends every link and takes no more. */
  stop(): void;
  get(serverId: string): ServerLink | null;
  /** Calls `fn` after a link opened or ended. */
  onChange(fn: () => void): void;
  /** Answers one upgrade at LINK_PATH. */
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
}

const REFUSALS: Record<LinkRefusal, { status: string; error: string }> = {
  LINK_KEY_REFUSED: { status: '403 Forbidden', error: 'no server has this key' },
  LINK_IS_SELF: { status: '409 Conflict', error: 'this address leads back here' },
  LINK_VERSION: { status: '400 Bad Request', error: 'another version of the link protocol' },
  LINK_IN_USE: { status: '409 Conflict', error: 'another cc is connected with this key' },
  LINK_OFF: { status: '503 Service Unavailable', error: 'links are not taken now' },
};

function refuse(socket: Duplex, code: LinkRefusal): void {
  const { status, error } = REFUSALS[code];
  const body = JSON.stringify({ error, code });
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
}

interface OpenLink extends ServerLink { keyHash: string; ws: WebSocket }

export function createServerLinks({ timing = SERVER_TIMING }: { timing?: ServerTiming } = {}): ServerLinks {
  const links = new Map<string, OpenLink>();
  const listeners: (() => void)[] = [];
  // Arrivals per server, one after another: two at once would both find the entry free.
  const arrivals = new Map<string, Promise<void>>();
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, handleProtocols: () => LINK_PROTOCOL, ...LINK_WS_OPTIONS });
  let unsubscribe: (() => void) | null = null;

  const changed = () => { for (const fn of listeners) fn(); };

  function open(id: string, keyHash: string, ws: WebSocket): void {
    const end = portalEnd(ws);
    const gone = () => {
      if (links.get(id) !== link) return;
      links.delete(id);
      changed();
    };
    const link: OpenLink = {
      keyHash, ws,
      target: { url: 'http://localhost', login: null, dial: () => end.connect(ccName()) },
      terminate: () => { end.destroy(); gone(); },
    };
    ws.on('close', gone);
    links.set(id, link);
    changed();
  }

  // Whether `link` lives: anything received from it in time says so. Ends early when the newcomer leaves, which the caller sees on its socket.
  function lives({ ws }: OpenLink, newcomer: Duplex): Promise<boolean> {
    return new Promise((resolve) => {
      const events = ['message', 'ping', 'pong'] as const;
      const settle = (alive: boolean) => {
        clearTimeout(timer);
        for (const e of events) ws.off(e, heard);
        ws.off('close', dead);
        newcomer.off('close', heard);
        resolve(alive);
      };
      const heard = () => settle(true);
      const dead = () => settle(false);
      const timer = setTimeout(dead, timing.linkChallengeMs);
      for (const e of events) ws.on(e, heard);
      ws.on('close', dead);
      newcomer.on('close', heard);
      ws.ping();
    });
  }

  // Whom an upgrade is for, or why it is refused.
  function admitted(req: http.IncomingMessage): { refused: LinkRefusal } | { id: string; keyHash: string } {
    const server = serverByKey(req.headers[LINK_KEY_HEADER]);
    if (!server) return { refused: 'LINK_KEY_REFUSED' };
    if (req.headers[LINK_BOOT_HEADER] === BOOT_ID) return { refused: 'LINK_IS_SELF' };
    const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
    if (!offered.includes(LINK_PROTOCOL)) return { refused: 'LINK_VERSION' };
    return { id: server.id, keyHash: server.keyHash };
  }

  async function arrive(req: http.IncomingMessage, socket: Duplex, head: Buffer, release: () => void): Promise<void> {
    if (socket.destroyed) return;
    const first = admitted(req);
    if ('refused' in first) { refuse(socket, first.refused); return; }
    const current = links.get(first.id);
    if (current) {
      const alive = await lives(current, socket);
      if (socket.destroyed) return;
      if (alive && links.get(first.id) === current) { refuse(socket, 'LINK_IN_USE'); return; }
      current.terminate();
    }
    // Asked again: the key may have changed, or this cc begun to stop, during the wait.
    const now = admitted(req);
    if ('refused' in now) { refuse(socket, now.refused); return; }
    if (!unsubscribe) { refuse(socket, 'LINK_OFF'); return; }
    release();
    wss.handleUpgrade(req, socket, head, (ws) => open(now.id, now.keyHash, ws));
  }

  // A link whose entry left the list or got another key. That cc then dials again and is told.
  function sync(): void {
    const hashes = new Map(listServers().flatMap(s => (s.url === null ? [[s.id, s.keyHash] as const] : [])));
    for (const [id, link] of [...links]) if (hashes.get(id) !== link.keyHash) link.terminate();
  }

  return {
    start() { unsubscribe ??= onServersChanged(sync); },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      for (const link of [...links.values()]) link.terminate();
    },
    get: (id) => links.get(id) ?? null,
    onChange(fn) { listeners.push(fn); },
    async handleUpgrade(req, socket, head) {
      const leave = () => { socket.destroy(); };
      socket.on('error', leave);
      // Read from here on: nothing may come before the answer, and an unread socket never tells that the other side left.
      socket.on('end', leave);
      socket.resume();
      const id = serverByKey(req.headers[LINK_KEY_HEADER])?.id ?? '';
      const turn = (arrivals.get(id) ?? Promise.resolve()).then(() => arrive(req, socket, head, () => { socket.off('end', leave); }));
      arrivals.set(id, turn);
      await turn;
      if (arrivals.get(id) === turn) arrivals.delete(id);
    },
  };
}
