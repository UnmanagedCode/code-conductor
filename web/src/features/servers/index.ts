// Starts the servers feature: the list, this cc's name in notifications, the
// frames on a page that shows other ccs, and the server page's side of the
// messages. docs/components/servers-ui.md.
import { sessionHash } from '@shared/anchor';
import { on } from '@/app/events';
import { hostPage, serverPage, sidebarPage } from '@/state/embed';
import { ccPageStore } from '@/state/ccPage';
import { postToHost } from '@/app/hostChannel';
import { manageServers, selectFromMenu } from './actions';
import { startServerFrames } from './frames';
import { openServerAt, selectServer } from './places';
import { announceServerPage } from './serverPage';
import { serversStore, startServerList } from './store';
import { MAIN_NAME } from './texts';

/** Names this cc's own notifications while its list holds a server. A server page is named by its host instead. */
function followName(): () => void {
  const sync = () => {
    const name = serversStore.get().servers.length > 0 ? MAIN_NAME : null;
    if (ccPageStore.get().name !== name) ccPageStore.set({ name });
  };
  sync();
  return serversStore.subscribe(sync);
}

/** After the host channel started. Returns the stop. */
export function startServers(): () => void {
  if (sidebarPage()) return () => {};
  const offs = [startServerList()];
  if (serverPage()) {
    offs.push(on('showPage', () => postToHost('serverShow', {})));
    announceServerPage();
  } else {
    offs.push(followName());
  }
  if (hostPage()) {
    offs.push(startServerFrames({ select: selectFromMenu, manage: manageServers }));
    offs.push(on('showPage', ({ server, sessionId }) => {
      if (server === null) { selectServer(null); return; }
      if (!serversStore.get().servers.some((s) => s.id === server)) return;
      if (sessionId) openServerAt(server, sessionHash(sessionId));
      else selectServer(server);
    }));
  }
  return () => { for (const off of offs) off(); };
}
