// The keys made in this page that the user has not put away yet. Only the answer that
// made a key holds it, so it lives here, in memory only, until then.
import { createStore } from '@/state/createStore';

/** By server id. */
export const serverKeysStore = createStore<{ keys: Record<string, string> }>({ keys: {} });

export const showServerKey = (id: string, key: string): void => {
  serverKeysStore.set((s) => ({ keys: { ...s.keys, [id]: key } }));
};
export const dropServerKey = (id: string): void => {
  serverKeysStore.set(({ keys: { [id]: _gone, ...keys } }) => ({ keys }));
};
