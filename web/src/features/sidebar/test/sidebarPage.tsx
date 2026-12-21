// Mounts the real App as a framed sidebar page: a stand-in parent (test/embedHost.ts), the seeded fleet, the network
// answered at `fetch`. Each test file keeps its own vi.mock block (`@shared/ws`, NotifyToggle, ConversationView): hoisting
// is per file.
import { cleanup, render } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '@/App';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { syncRoute } from '@/state/route';
import { frameAs, unframe, type HostStub } from '@/test/embedHost';
import { routeFetch, type Route, type RoutedCall } from '@/test/routeFetch';
import { fleet, seedFleet, type Fleet } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { sidebarStore, invalidateSessions } from '../state';
import { hostActiveStore, startSidebarHost } from '../hostActive';
import { startProjectsScopeHost } from '../hostScope';
import { revealSession } from '../reveal';
import { resetTextFilter } from '../textFilterState';
import { startPristineWatch } from '@/app/pristine';
import { startViewedMarker } from '@/app/viewedMarker';

let stopHost: (() => void) | null = null;
let stopScopeHost: (() => void) | null = null;
let watch: AbortController | null = null;
let viewedStarted = false;

export interface Page { host: HostStub; calls: RoutedCall[] }

/** Frames the page at `search`, seeds the fleet and mounts the App. `routes` add to the default network. */
export async function mountPage(search: string, { f = fleet(), activeId = null, routes = {}, framed = true, over = {}, lens = 'conductors', ui = {} }: {
  f?: Fleet; activeId?: string | null; routes?: Record<string, Route>; framed?: boolean; over?: Partial<ReturnType<typeof appStore.get>>; lens?: 'conductors' | 'projects'; ui?: Partial<ReturnType<typeof sidebarStore.get>>;
} = {}): Promise<Page> {
  localStorage.clear();
  invalidateSessions();
  sidebarStore.set({ collapsedProjects: [], openedProjects: [], collapsedTreeRows: [], expandedWorktrees: [], expandedWorkspaces: [], otherProjectsCollapsed: false, expandedConductors: [], openInactive: [], filter: '', ...ui });
  uiStore.set({ lens, sidebarOpen: false });
  const calls = routeFetch({
    'GET /api/plugins': () => ({ json: { rows: [] } }),
    'GET /api/health': () => ({ json: { capabilities: {}, uiMode: 'full' } }),
    ...routes,
  });
  seedFleet(f, { activeId, ...over });
  let host: HostStub;
  if (framed) host = frameAs(search);
  else { history.replaceState(null, '', `/${search}`); host = { posted: [], of: () => [], deliver() {}, stop() {} }; }
  syncRoute();
  hostActiveStore.set({ sessionId: null });
  resetTextFilter();
  revealSession(null); // a reveal still pending from the last test is dropped
  stopHost = startSidebarHost();
  stopScopeHost = startProjectsScopeHost();
  // The two observers that would tell the server a session is shown: started, so "nothing was sent" can actually fail.
  watch = new AbortController();
  startPristineWatch(watch.signal);
  if (!viewedStarted) { viewedStarted = true; startViewedMarker(); }
  render(<App />);
  await settle();
  return { host, calls };
}

/** After each test: unmount before clearing the embed state, then drop the stubs. */
export function endPage(): void {
  cleanup();
  stopHost?.();
  stopHost = null;
  stopScopeHost?.();
  stopScopeHost = null;
  revealSession(null);
  watch?.abort();
  watch = null;
  unframe();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}
