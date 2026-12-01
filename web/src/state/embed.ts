// Embedding state (docs/embedding.md): whether this page is the sidebar page a host frames, and the options its URL
// carries. DOM-free reads only: framing is decided by the caller (app/hostChannel.ts readPageEmbed).
import { useSyncExternalStore } from 'react';
import { focusState, subscribeFocus } from '@shared/focus';
import { createStore } from './createStore';

export type EmbedLens = 'conductors' | 'projects';

export interface SidebarOptions {
  /** The lenses the page offers, in tab order; never empty. */
  lenses: readonly EmbedLens[];
  /** Whether full-page destinations (Settings, Costs, commit history, plugin entries) show and are handed to the host. */
  hostViews: boolean;
  /** Whether cc's light/dark toggle shows. */
  themeToggle: boolean;
}

export const EMBED_VIEW_PARAM = 'view';
export const SIDEBAR_VIEW = 'sidebar';
const ALL_LENSES: readonly EmbedLens[] = ['conductors', 'projects'];

/** The sidebar options of a `location.search`, or null when it does not select the sidebar page. Unknown values fall back to their default. */
export function parseEmbedOptions(search: string): SidebarOptions | null {
  const q = new URLSearchParams(search);
  if (q.get(EMBED_VIEW_PARAM) !== SIDEBAR_VIEW) return null;
  const named = new Set((q.get('lenses') ?? '').split(',').map((t) => t.trim()));
  const picked = ALL_LENSES.filter((l) => named.has(l));
  return {
    lenses: picked.length > 0 ? picked : ALL_LENSES,
    hostViews: q.get('hostViews') === '1',
    themeToggle: q.get('themeToggle') !== '0',
  };
}

const embedStore = createStore<{ options: SidebarOptions | null; framed: boolean }>({ options: null, framed: false });

/** Records the page's embed options and whether it is framed; main.tsx calls it (through readPageEmbed) before the first render. */
export function setPageEmbed(options: SidebarOptions | null, framed: boolean): void {
  embedStore.set({ options, framed });
}

/** The options when this page is the sidebar page: framed, `?view=sidebar`, and no focus in effect (a focus wins). Null otherwise. */
export function sidebarPage(): SidebarOptions | null {
  const { options, framed } = embedStore.get();
  return framed && options && focusState() === null ? options : null;
}

/** Whether the sidebar page offers `lens`; every lens is allowed elsewhere. */
export function lensAllowed(lens: EmbedLens): boolean {
  const o = sidebarPage();
  return !o || o.lenses.includes(lens);
}

/** Whether full-page destinations show: always outside the sidebar page, and with `hostViews=1` inside it. */
export function hostViewsShown(): boolean {
  const o = sidebarPage();
  return !o || o.hostViews;
}

function subscribe(fn: () => void): () => void {
  const a = embedStore.subscribe(fn);
  const b = subscribeFocus(fn);
  return () => { a(); b(); };
}

export const useSidebarPage = (): SidebarOptions | null => useSyncExternalStore(subscribe, sidebarPage, sidebarPage);
export const useHostViews = (): boolean => useSyncExternalStore(subscribe, hostViewsShown, hostViewsShown);
export const useThemeToggleShown = (): boolean => {
  const shown = () => sidebarPage()?.themeToggle ?? true;
  return useSyncExternalStore(subscribe, shown, shown);
};
