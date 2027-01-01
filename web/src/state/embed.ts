// Embedding state (docs/embedding.md): whether this page is the sidebar page a host frames, the options its URL
// carries, and the link kinds its host opens. DOM-free reads only: framing is decided by the caller
// (app/hostChannel.ts readPageEmbed).
import { useSyncExternalStore } from 'react';
import { focusState, pageFocus, subscribeFocus } from '@shared/focus';
import { LINK_KINDS, type LinkKind } from '@shared/linkKinds';
import { parseProjectsScope, projectInScope, type ProjectsScope } from '@shared/projectsScope';
import type { Project } from '@/state/types';
import { createStore } from './createStore';

export type EmbedLens = 'conductors' | 'projects';

export interface SidebarOptions {
  /** The lenses the page offers, in tab order; never empty. */
  lenses: readonly EmbedLens[];
  /** Whether full-page destinations (Settings, Costs, commit history, plugin entries) show and are handed to the host. */
  hostViews: boolean;
  /** Whether cc's light/dark toggle shows. */
  themeToggle: boolean;
  /** The Projects lens's host scope from the URL; null when absent or invalid. */
  projectsScope: ProjectsScope | null;
}

export const EMBED_VIEW_PARAM = 'view';
export const SIDEBAR_VIEW = 'sidebar';
/** `?view=server`: this cc is one of the servers in the page framing it (features/servers). */
export const SERVER_VIEW = 'server';
export const PROJECTS_SCOPE_PARAM = 'projectsScope';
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
    projectsScope: scopeOfParam(q.get(PROJECTS_SCOPE_PARAM)),
  };
}

function scopeOfParam(raw: string | null): ProjectsScope | null {
  if (raw === null) return null;
  try { return parseProjectsScope(JSON.parse(raw)); } catch { return null; }
}

/** The link kinds a `location.search`'s `hostOpens` names (either embed page), in LINK_KINDS order; unknown tokens are ignored. */
export function parseHostOpens(search: string): readonly LinkKind[] {
  const named = new Set((new URLSearchParams(search).get('hostOpens') ?? '').split(',').map((t) => t.trim()));
  return (Object.keys(LINK_KINDS) as LinkKind[]).filter((k) => named.has(k));
}

const embedStore = createStore<{ options: SidebarOptions | null; framed: boolean; hostOpens: readonly LinkKind[]; projectsScope: ProjectsScope | null; server: boolean }>({ options: null, framed: false, hostOpens: [], projectsScope: null, server: false });

/** Records the page's embed options, whether it is framed, its `hostOpens` kinds and whether it asks to be a server page; main.tsx calls it (through readPageEmbed) before the first render. */
export function setPageEmbed(options: SidebarOptions | null, framed: boolean, hostOpens: readonly LinkKind[], server = false): void {
  embedStore.set({ options, framed, hostOpens, projectsScope: options?.projectsScope ?? null, server });
}

/** Replaces the Projects lens's host scope (null clears it); in memory only. */
export function setProjectsScope(scope: ProjectsScope | null): void {
  embedStore.set({ projectsScope: scope });
}

/** The Projects lens's host scope while this page is the sidebar page, else null. */
export function projectsScope(): ProjectsScope | null {
  return sidebarPage() ? embedStore.get().projectsScope : null;
}

/** Whether `p` is listed under `scope`; every project is when there is none. */
export function inProjectsScope(p: Project, scope: ProjectsScope | null): boolean {
  if (!scope) return true;
  const paths = Array.isArray(p.worktrees) ? p.worktrees.map((w) => w.worktreePath).filter((s): s is string => typeof s === 'string') : [];
  return projectInScope(p, paths, scope);
}

/** The options when this page is the sidebar page: framed, `?view=sidebar`, and no focus in effect (a focus wins). Null otherwise. */
export function sidebarPage(): SidebarOptions | null {
  const { options, framed } = embedStore.get();
  return framed && options && focusState() === null ? options : null;
}

/** Whether a `location.search` selects the server page. */
export const parseServerView = (search: string): boolean => new URLSearchParams(search).get(EMBED_VIEW_PARAM) === SERVER_VIEW;

/**
 * Whether this page is a server page: framed, `?view=server`, and no `?focus=` (which wins). Fixed at boot, as its host
 * wires itself to it once: a focus its own server names later changes what it shows, not what it is.
 */
export function serverPage(): boolean {
  const { framed, server } = embedStore.get();
  return framed && server && pageFocus() === null;
}

/** Whether this page may show other ccs beside itself: an ordinary page, so neither embed page nor a focus. A focus its server names ends it after boot. */
export const hostPage = (): boolean => sidebarPage() === null && !serverPage() && focusState() === null;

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

/** The link kinds the host opens itself: the page's `hostOpens` while it is framed and the sidebar page or a focus page, else none. */
export function hostOpensKinds(): readonly LinkKind[] {
  const { options, framed, hostOpens } = embedStore.get();
  return framed && (options !== null || focusState() !== null) ? hostOpens : [];
}

/** Calls `fn` on any change to the page's embed state or its focus. */
export function subscribeEmbed(fn: () => void): () => void {
  const a = embedStore.subscribe(fn);
  const b = subscribeFocus(fn);
  return () => { a(); b(); };
}

export const useSidebarPage = (): SidebarOptions | null => useSyncExternalStore(subscribeEmbed, sidebarPage, sidebarPage);
export const useServerPage = (): boolean => useSyncExternalStore(subscribeEmbed, serverPage, serverPage);
export const useHostPage = (): boolean => useSyncExternalStore(subscribeEmbed, hostPage, hostPage);
export const useHostViews = (): boolean => useSyncExternalStore(subscribeEmbed, hostViewsShown, hostViewsShown);
export const useThemeToggleShown = (): boolean => {
  const shown = () => sidebarPage()?.themeToggle ?? true;
  return useSyncExternalStore(subscribeEmbed, shown, shown);
};
export const useProjectsScope = (): ProjectsScope | null => useSyncExternalStore(subscribeEmbed, projectsScope, projectsScope);
