// What this page is among the ccs of its address: whether the user can see it, and
// the name its notifications carry. A page that is not part of a server list is
// always shown and has no name. Written by features/servers.
import { createStore } from './createStore';

export const ccPageStore = createStore<{ shown: boolean; name: string | null }>({ shown: true, name: null });

/** Whether the user can see this cc: the tab is visible and no other cc is shown in its place. */
export const isPageShown = (): boolean => document.visibilityState === 'visible' && ccPageStore.get().shown;
