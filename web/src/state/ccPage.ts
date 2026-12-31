// What this page is among the ccs of its address: whether the user can see it, and
// the name its notifications carry. A page that is not part of a server list is
// always shown and has no name. Written by features/servers.
import { createStore } from './createStore';

export const ccPageStore = createStore<{ shown: boolean; name: string | null }>({ shown: true, name: null });

/** Whether the user can see this cc: the tab is visible and no other cc is shown in its place. */
export const isPageShown = (): boolean => document.visibilityState === 'visible' && ccPageStore.get().shown;

/** Calls `fn` whenever this page comes into the user's view: the tab becomes visible, or this cc the one shown. Returns the stop. */
export function onPageShown(fn: () => void): () => void {
  let was = isPageShown();
  const check = () => {
    const now = isPageShown();
    if (now && !was) fn();
    was = now;
  };
  document.addEventListener('visibilitychange', check);
  const off = ccPageStore.subscribe(check);
  return () => { document.removeEventListener('visibilitychange', check); off(); };
}
