// The list of other ccs this one forwards to, and this cc's own name (GET /api/servers), read again on
// every WebSocket (re)open and every `servers` hint.
import { bus } from '@shared/ws';
import type { ServerRow } from '@shared/wireRows';
import { createStore } from '@/state/createStore';
import { fetchServers } from './api';

export const serversStore = createStore<{ name: string; servers: ServerRow[]; loaded: boolean }>({ name: '', servers: [], loaded: false });

let asked = 0;
/** The newest request whose answer still counts as old: an answer up to it is dropped. */
let settled = 0;

export async function refreshServers(): Promise<void> {
  const mine = ++asked;
  let answer: Awaited<ReturnType<typeof fetchServers>>;
  try { answer = await fetchServers(); }
  catch { return; /* the next open or hint reads again */ }
  if (mine <= settled) return;
  settled = mine;
  serversStore.set({ name: answer.name, servers: answer.servers, loaded: true });
}

/** Takes a removed server out of the list; an answer asked for before now, which may still name it, is dropped. */
export function dropServer(id: string): void {
  settled = asked;
  serversStore.set((s) => ({ servers: s.servers.filter((r) => r.id !== id) }));
}

export function startServerList(): () => void {
  const ac = new AbortController();
  const refetch = () => { void refreshServers(); };
  bus.addEventListener('open', refetch, { signal: ac.signal });
  bus.addEventListener('servers', refetch, { signal: ac.signal });
  refetch();
  return () => ac.abort();
}
