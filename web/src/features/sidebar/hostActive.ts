// The session the host's focused tab shows (docs/embedding.md → activeSession): a highlight keyed by session id, apart
// from selection. Setting `appStore.activeId` would mark the session viewed and register the page as its viewer.
import { createStore, useStore } from '@/state/createStore';
import { onHostMessage } from '@/app/hostChannel';
import { revealSession } from './reveal';

export const hostActiveStore = createStore<{ sessionId: string | null }>({ sessionId: null });

/** The session id the host reports as shown, or null; always null outside the sidebar page. */
export const useHostActiveSid = (): string | null => useStore(hostActiveStore, (s) => s.sessionId);

/** Listens for the host's `activeSession`: highlights its rows, opens what holds them and scrolls them into view. Returns the stop. */
export function startSidebarHost(): () => void {
  return onHostMessage('activeSession', ({ sessionId }) => {
    hostActiveStore.set({ sessionId });
    revealSession(sessionId);
  });
}
