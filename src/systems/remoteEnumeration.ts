// Remote enumeration: which remoteIds a registered System's provider says it is
// configured to route to (docs/systems-protocol.md §2.2). The one caller behind
// both front-ends — `GET /api/systems/:id/remotes` (src/routes/systems.ts) and the MCP
// tool `enumerate_remotes` (src/mcp/handlers.ts).
//
// THREE STATES, NEVER COLLAPSED. Only `listed` carries ids, possibly none. A
// System that was never asked, or whose answer cc could not get or would not
// believe, read as `[]` would tell the user its provider is configured for
// nothing.
//
// NEVER REJECTS: every per-System problem is that System's `failed` entry.
//
// NO CACHE, here or below. The capability gate lives in
// `ProviderSystem.listRemotes`, the only sender.
//
// `local` IS DECIDED BY ID, before any handle is touched: cc's own machine has no
// named remotes (`placementOf` forces `remoteId: null` for it), but under the
// systems gate the handle backing it is a ProviderSystem whose provider may well
// advertise remoteListing.

import { getSystem, getSystems } from '../appSettings.ts';
import { LOCAL_SYSTEM_ID, systemById } from './registry.ts';
import { canListRemotes } from './providerSystem.ts';
import { errMsg } from '../../shared/basics.ts';

export const LOCAL_NOT_ENUMERABLE = "cc's own machine has no named remotes";

export type RemoteEnumeration =
  | { system: string; label: string; state: 'listed'; remoteIds: string[] }
  | { system: string; label: string; state: 'not-enumerable'; reason: string }
  | { system: string; label: string; state: 'failed'; reason: string; code?: string };

function failed(system: string, label: string, e: unknown): RemoteEnumeration {
  const code = (e as { code?: unknown } | null)?.code;
  return { system, label, state: 'failed', reason: errMsg(e), ...(typeof code === 'string' ? { code } : {}) };
}

export async function enumerateSystemRemotes(id: string): Promise<RemoteEnumeration> {
  let label = id;
  try {
    label = getSystem(id)?.label ?? id;
    if (id === LOCAL_SYSTEM_ID) return { system: id, label, state: 'not-enumerable', reason: LOCAL_NOT_ENUMERABLE };
    let sys;
    try { sys = await systemById(id, null, `remote enumeration of system '${id}'`); }
    catch (e) { return failed(id, label, e); }
    if (!canListRemotes(sys)) {
      return { system: id, label, state: 'not-enumerable', reason: `system '${id}' is not reached through a provider` };
    }
    const remoteIds = await sys.listRemotes();
    if (remoteIds === null) {
      return {
        system: id, label, state: 'not-enumerable',
        reason: `system '${id}' does not advertise remoteListing — a remote is named by hand`,
      };
    }
    // The provider's order, unchanged: §2.2 defines none, so cc adds none.
    return { system: id, label, state: 'listed', remoteIds };
  } catch (e) {
    return failed(id, label, e);
  }
}

// Every registered System, in registry order (`local` first). Per-System
// isolation comes from `enumerateSystemRemotes` never rejecting.
export async function enumerateAllRemotes(): Promise<RemoteEnumeration[]> {
  return Promise.all(getSystems().map(s => enumerateSystemRemotes(s.id)));
}
