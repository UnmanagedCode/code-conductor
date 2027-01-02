// The portal's end of every link: other ccs dial LINK_PATH with the key of
// their entry on the list, and the portal then reaches them over that one
// connection. One link per entry; the newest one holds it. Contract:
// docs/protocol/servers-link.md → The endpoint.

import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { BOOT_ID } from '../bootId.ts';
import { LINK_BOOT_HEADER, LINK_KEY_HEADER, LINK_PROTOCOL, LINK_WS_OPTIONS, portalEnd, type LinkRefusal } from './linkSession.ts';
import type { ServerTarget } from './outbound.ts';
import { ccName, listServers, onServersChanged, serverByKey } from './store.ts';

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
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}

const REFUSALS: Record<LinkRefusal, { status: string; error: string }> = {
  LINK_KEY_REFUSED: { status: '403 Forbidden', error: 'no server has this key' },
  LINK_IS_SELF: { status: '409 Conflict', error: 'this address leads back here' },
  LINK_VERSION: { status: '400 Bad Request', error: 'another version of the link protocol' },
  LINK_OFF: { status: '503 Service Unavailable', error: 'links are not taken now' },
};

function refuse(socket: Duplex, code: LinkRefusal): void {
  const { status, error } = REFUSALS[code];
  const body = JSON.stringify({ error, code });
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
}

interface OpenLink extends ServerLink { keyHash: string }

export function createServerLinks(): ServerLinks {
  const links = new Map<string, OpenLink>();
  const listeners: (() => void)[] = [];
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
      keyHash,
      target: { url: 'http://localhost', login: null, dial: () => end.connect(ccName()) },
      terminate: () => { end.destroy(); gone(); },
    };
    ws.on('close', gone);
    const replaced = links.get(id);
    // Before the old one ends, which then finds that the entry is no longer its own.
    links.set(id, link);
    replaced?.terminate();
    changed();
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
    handleUpgrade(req, socket, head) {
      socket.on('error', () => { socket.destroy(); });
      const server = serverByKey(req.headers[LINK_KEY_HEADER]);
      if (!server) { refuse(socket, 'LINK_KEY_REFUSED'); return; }
      if (req.headers[LINK_BOOT_HEADER] === BOOT_ID) { refuse(socket, 'LINK_IS_SELF'); return; }
      const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
      if (!offered.includes(LINK_PROTOCOL)) { refuse(socket, 'LINK_VERSION'); return; }
      if (!unsubscribe) { refuse(socket, 'LINK_OFF'); return; }
      wss.handleUpgrade(req, socket, head, (ws) => open(server.id, server.keyHash, ws));
    },
  };
}
