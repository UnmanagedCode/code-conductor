// The sidebar page opens nothing itself: activating a session hands it to the host as `openSession` (docs/embedding.md).
import { appStore, findInstance } from '@/state/app';
import { toast } from '@/ui/feedback';
import { postToHost } from './hostChannel';
import { resolveRootSessionId } from './sessionRoot';

/** Counts hand-offs, so one overtaken by a later activation (a slow root lookup) posts nothing. */
let latest = 0;

/** Hands session `sessionId` to the host with its tree's root. A failed root lookup toasts and sends nothing. */
export async function handOffSession(sessionId: string): Promise<void> {
  const mine = ++latest;
  try {
    const rootSessionId = await resolveRootSessionId(sessionId);
    if (mine === latest) postToHost('openSession', { sessionId, rootSessionId });
  } catch (e: any) {
    if (mine === latest) toast.error('Could not open the session', e?.message);
  }
}

/** Hands instance `id`'s session to the host; an instance with no session id yet (still starting) has nothing to open. */
export function handOffInstance(id: string | null): Promise<void> {
  const sessionId = id ? findInstance(appStore.get(), id)?.sessionId : null;
  if (!sessionId) {
    console.warn('embedding: the instance has no session id yet, nothing to open in the host:', id);
    return Promise.resolve();
  }
  return handOffSession(sessionId);
}
