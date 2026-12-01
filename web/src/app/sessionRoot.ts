// The top-level session of a session's spawn tree, as the client can tell it (docs/embedding.md → rootSessionId).
import { apiFetch } from '@shared/http';
import { rootSessionOf } from '@shared/conductors';
import type { SessionSpawner } from '@shared/wireRows';
import { appStore } from '@/state/app';

/**
 * `sessionId`'s root: a listed (or pristine) instance's own answer when it has one, else the server's recorded lineage.
 * A dead conducted instance reports no root, and a disk-only session has no instance, so both ask `/spawner`; a
 * lineage the server cannot climb (a removed ancestor) reports the session itself. A failed read throws.
 */
export async function resolveRootSessionId(sessionId: string): Promise<string> {
  const { instances, pristine } = appStore.get();
  const inst = instances.find((i) => i.sessionId === sessionId) ?? (pristine?.sessionId === sessionId ? pristine : null);
  const known = inst ? rootSessionOf(inst) : null;
  if (known !== null) return known;
  const spawner = await apiFetch<SessionSpawner | null>(`/api/sessions/${encodeURIComponent(sessionId)}/spawner`);
  return (spawner?.conducted ? spawner.rootSessionId : null) ?? sessionId;
}
