// The Apps menu's pins and recently opened apps, one list each per browser (localStorage,
// best effort). Ids of plugins missing from the catalog stay stored, so re-enabling one restores its pin.
import { createStore } from '@/state/createStore';
import { localStore } from '@shared/pageScope';
import { RECENT_APPS_SHOWN } from './appMenu';

export const APP_PINS_STORAGE_KEY = 'code-conductor:app-pins';
export const APP_RECENTS_STORAGE_KEY = 'code-conductor:app-recents';

type AppPrefs = { pins: string[]; recents: string[] };

function readList(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStore()?.getItem(key) ?? 'null');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id !== '') : [];
  } catch { return []; }
}

export function readAppPrefs(): AppPrefs {
  return { pins: readList(APP_PINS_STORAGE_KEY), recents: readList(APP_RECENTS_STORAGE_KEY) };
}

export const appPrefsStore = createStore<AppPrefs>(readAppPrefs());

function writeList(key: string, list: string[]) {
  try {
    if (list.length === 0) localStore()?.removeItem(key);
    else localStore()?.setItem(key, JSON.stringify(list));
  } catch { /* storage unavailable */ }
}

appPrefsStore.subscribe(() => {
  const { pins, recents } = appPrefsStore.get();
  writeList(APP_PINS_STORAGE_KEY, pins);
  writeList(APP_RECENTS_STORAGE_KEY, recents);
});

/** Pins the app, or unpins it when pinned; a newly pinned app leaves Recent. */
export function togglePin(id: string) {
  const { pins, recents } = appPrefsStore.get();
  if (pins.includes(id)) appPrefsStore.set({ pins: pins.filter((p) => p !== id) });
  else appPrefsStore.set({ pins: [...pins, id], recents: recents.filter((r) => r !== id) });
}

/** Notes that the app was opened from the menu: newest first, capped; a pinned app is never listed. */
export function recordRecentApp(id: string) {
  const { pins, recents } = appPrefsStore.get();
  if (pins.includes(id)) return;
  appPrefsStore.set({ recents: [id, ...recents.filter((r) => r !== id)].slice(0, RECENT_APPS_SHOWN) });
}
