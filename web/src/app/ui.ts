// UI-only state that is not part of the server's data: the mobile drawer,
// the sidebar lens, and per-session view toggles.
import { createStore } from '@/state/createStore';
import { localStore } from '@shared/pageScope';
import { lensAllowed, sidebarPage } from '@/state/embed';

const LENS_KEY = 'code-conductor:sidebar-lens';

function readLens(): 'conductors' | 'projects' {
  try {
    return localStore()?.getItem(LENS_KEY) === 'projects' ? 'projects' : 'conductors';
  } catch {
    return 'conductors';
  }
}

export const uiStore = createStore({
  /** The phone-width sidebar drawer. */
  sidebarOpen: false,
  /** The drawer opens and closes without its slide: a switch between ccs swaps one cc's drawer for another's. */
  sidebarInstant: false,
  lens: readLens() as 'conductors' | 'projects',
  /** Sessions with "Show mid-turn statistics" on (per-call usage lines). */
  callUsageShown: {} as Record<string, true>,
});

export const isCallUsageShown = (sid: string | null | undefined) => !!sid && !!uiStore.get().callUsageShown[sid];

export function setCallUsageShown(sid: string | null | undefined, on: boolean) {
  if (!sid) return;
  const next = { ...uiStore.get().callUsageShown };
  if (on) next[sid] = true;
  else delete next[sid];
  uiStore.set({ callUsageShown: next });
}

/** Switches the sidebar lens; the stored choice is written outside the sidebar page only, which offers fewer lenses and keeps the choice in memory. */
export function setLens(lens: 'conductors' | 'projects') {
  if (!lensAllowed(lens)) return;
  uiStore.set({ lens });
  if (sidebarPage()) return;
  try { localStore()?.setItem(LENS_KEY, lens); } catch { /* storage unavailable */ }
}

export function openSidebar() {
  uiStore.set({ sidebarOpen: true, sidebarInstant: false });
}

/** Opens the drawer in place, as the one another cc just closed. */
export function openAtOnce() {
  uiStore.set({ sidebarOpen: true, sidebarInstant: true });
}

/** Closes the drawer in place: another cc's takes over. */
export function closeForSwitch() {
  if (uiStore.get().sidebarOpen) uiStore.set({ sidebarOpen: false, sidebarInstant: true });
}

export function closeSidebarOnMobile() {
  if (uiStore.get().sidebarOpen) uiStore.set({ sidebarOpen: false, sidebarInstant: false });
}

/** For a session that opened by itself: a menu a switch between ccs opened stays, as the user is still in it. */
export function closeSidebarOnRestore() {
  if (!uiStore.get().sidebarInstant) closeSidebarOnMobile();
}
