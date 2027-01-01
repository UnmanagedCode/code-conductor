// What the server bar draws, and where: beside the page on a wide host, inside the
// phone menu of whichever cc is shown on a narrow one.
import * as React from 'react';
import { waitingCount } from '@shared/needsYou';
import { isViewOnly } from '@shared/viewOnly';
import { appStore } from '@/state/app';
import { useStore } from '@/state/createStore';
import { useHostPage, useServerPage } from '@/state/embed';
import type { Instance } from '@/state/types';
import { useViewOnly } from '@/state/viewOnly';
import type { ServerRow } from '@shared/wireRows';
import { useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import type { ServerBarModel } from '@shared/serverMessages';
import { selectedStore } from './places';
import { serverPageStore } from './serverPage';
import { serversStore } from './store';

/** The bar's width, its border included and a notch's inset not. */
export const SERVER_BAR_WIDTH = 54;

let counted: { instances: readonly Instance[]; waiting: number } | null = null;
/** This cc's own waiting count, computed once per instance list. */
function ownWaiting(instances: readonly Instance[]): number {
  if (counted?.instances !== instances) counted = { instances, waiting: waitingCount(instances) };
  return counted.waiting;
}

const barOf = (servers: readonly ServerRow[], selected: string | null, instances: readonly Instance[], viewOnly: boolean): ServerBarModel | null =>
  (servers.length === 0 ? null : {
    selected,
    // The read-only UI modes have no Settings.
    canManage: !viewOnly,
    portalWaiting: ownWaiting(instances),
    servers: servers.map(({ id, name, letters, color, status }) => ({ id, name, letters, color, state: status.state, waiting: status.waiting })),
  });

/** The host's bar, or null while its list is empty. */
export const hostBar = (): ServerBarModel | null => barOf(serversStore.get().servers, selectedStore.get().id, appStore.get().instances, isViewOnly());

/** `hostBar` as a hook; null on a page that shows no other cc. */
export function useHostBar(): ServerBarModel | null {
  const host = useHostPage();
  const servers = useStore(serversStore, (s) => s.servers);
  const selected = useStore(selectedStore, (s) => s.id);
  const instances = useStore(appStore, (s) => s.instances);
  const viewOnly = useViewOnly();
  return React.useMemo(() => (host ? barOf(servers, selected, instances, viewOnly) : null), [host, servers, selected, instances, viewOnly]);
}

/** What the bar beside a wide page takes from the row it shares with the sidebar. */
export function useBarWidth(): number {
  const host = useHostPage();
  const listed = useStore(serversStore, (s) => s.servers.length > 0);
  return host && listed ? SERVER_BAR_WIDTH : 0;
}

/** The bar this page's phone menu holds, or null when the menu holds none. A server page draws the one its host sends. */
export function useMenuBar(): ServerBarModel | null {
  const own = useHostBar();
  const wide = useMediaQuery(WIDE_QUERY);
  const sent = useStore(serverPageStore, (s) => s.bar);
  return sent ?? (wide ? null : own);
}

/** The name of the cc that shows the others: this one's own, or on a server page the one its host sent. A host of a version that sends none goes by its address. */
export function usePortalName(): string {
  const own = useStore(serversStore, (s) => s.name);
  const sent = useStore(serverPageStore, (s) => s.portal);
  return useServerPage() ? sent ?? location.host : own;
}

/** What waits on the user across every cc on the bar. */
export const barWaiting = (bar: ServerBarModel): number => bar.servers.reduce((n, s) => n + (s.waiting ?? 0), bar.portalWaiting);
