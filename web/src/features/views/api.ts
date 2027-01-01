// Full-page views (Settings, review, commit history, costs, plugin frames) are
// opened through here. Each pushes its hash (state/route.ts); the parameters a
// hash can't carry ride in `viewStore`.
import { createStore } from '@/state/createStore';
import { tabStore } from '@shared/pageScope';
import { place } from '@shared/place';
import { openView, replaceHash, replaceView } from '@/state/route';
import { hostViewsShown, sidebarPage } from '@/state/embed';
import { postToHost } from '@/app/hostChannel';

export type ReviewParams = { title: string; url: string };
export type CommitsParams = { project: string; worktree: string | null };

// The params also persist per tab (sessionStorage), so a reload on #review or
// #commits reopens the same view.
const PARAMS_KEY = 'code-conductor:view-params';

function readParams(): { review: ReviewParams | null; commits: CommitsParams | null } {
  try {
    const v = JSON.parse(tabStore()?.getItem(PARAMS_KEY) ?? 'null');
    return { review: v?.review ?? null, commits: v?.commits ?? null };
  } catch {
    return { review: null, commits: null };
  }
}

export const viewStore = createStore<{ review: ReviewParams | null; commits: CommitsParams | null }>(readParams());

viewStore.subscribe(() => {
  try { tabStore()?.setItem(PARAMS_KEY, JSON.stringify(viewStore.get())); } catch { /* storage unavailable */ }
});

/** In the sidebar page a full-page destination is the host's to show: it is handed over as an `openView` route (when the page offers them) and never opened here. True when handled so. */
function handedToHost(route: string): boolean {
  if (!sidebarPage()) return false;
  if (hostViewsShown()) postToHost('openView', { route });
  return true;
}

export function openReview(params: ReviewParams) {
  viewStore.set({ review: params });
  openView('#review');
}

export function openCommits(project: string, worktree: string | null = null) {
  const enc = encodeURIComponent;
  if (handedToHost(`#commits/${enc(project)}${worktree === null ? '' : `/${enc(worktree)}`}`)) return;
  viewStore.set({ commits: { project, worktree } });
  openView('#commits');
}

export function openCosts() {
  if (handedToHost('#costs')) return;
  openView('#costs');
}

export function openSettings(section?: string) {
  const hash = section ? `#settings/${section}` : '#settings';
  if (handedToHost(hash)) return;
  if (place.hash().startsWith('#settings')) replaceView(hash);
  else openView(hash);
}

export function openPlugin(id: string, subpath = '') {
  const hash = `#plugin/${encodeURIComponent(id)}/${subpath}`;
  if (handedToHost(hash)) return;
  // A switch between plugins replaces the entry, so a plugin visit costs one entry and Back lands on the session (the plugin as the rail where Collapse shows, else Conductor).
  if (place.hash().startsWith('#plugin/')) replaceHash(hash);
  else openView(hash);
}
