// The dock's back stack: the plugin pages a link from the docked page replaced, newest last.
// In memory only. dock.ts pushes on a frame link, pops on Back, and clears the stack whenever
// the docked plugin changes any other way.
import { createStore } from '@/state/createStore';

export type DockOrigin = { id: string; subpath: string };

/** The stack's bound; the oldest entry is dropped past it. */
export const DOCK_BACK_LIMIT = 10;

export const dockBackStore = createStore<{ stack: DockOrigin[] }>({ stack: [] });

export function pushDockBack(o: DockOrigin) {
  dockBackStore.set({ stack: [...dockBackStore.get().stack, o].slice(-DOCK_BACK_LIMIT) });
}

export function clearDockBack() {
  if (dockBackStore.get().stack.length > 0) dockBackStore.set({ stack: [] });
}

/** Removes and returns the newest entry `listed` accepts, dropping every unlisted entry above it; null (stack untouched) when none is listed. */
export function popDockBack(listed: (id: string) => boolean): DockOrigin | null {
  const { stack } = dockBackStore.get();
  for (let i = stack.length - 1; i >= 0; i--) {
    if (listed(stack[i].id)) {
      dockBackStore.set({ stack: stack.slice(0, i) });
      return stack[i];
    }
  }
  return null;
}

/** The plugin id Back names: in the full view the entry's origin (when listed and not the shown plugin), beside the session the newest listed stack entry; null when none. */
export function backTarget(a: { full: boolean; viewId: string | null; from: string | null; stack: readonly DockOrigin[]; listed: readonly string[] }): string | null {
  if (a.full) return a.from !== null && a.from !== a.viewId && a.listed.includes(a.from) ? a.from : null;
  for (let i = a.stack.length - 1; i >= 0; i--) if (a.listed.includes(a.stack[i].id)) return a.stack[i].id;
  return null;
}
