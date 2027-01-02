// The keys made in this page that the user has not put away yet. Only the answer that
// made a key holds it, so it lives here, in memory only, until then.
import { createStore } from '@/state/createStore';

/** `renewed`: it replaces a key this server had before. */
export type ShownKey = { key: string; renewed: boolean };

/** By server id. */
export const serverKeysStore = createStore<{ keys: Record<string, ShownKey> }>({ keys: {} });

export const showServerKey = (id: string, key: string, renewed: boolean): void => {
  serverKeysStore.set((s) => ({ keys: { ...s.keys, [id]: { key, renewed } } }));
};
export const dropServerKey = (id: string): void => {
  serverKeysStore.set(({ keys: { [id]: _gone, ...keys } }) => ({ keys }));
};
