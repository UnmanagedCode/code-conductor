// The bars a page mounts: the host's own column, and the one inside the phone menu.
import { serverPage } from '@/state/embed';
import { postToHost } from '@/app/hostChannel';
import { MAIN } from '@shared/serverMessages';
import { manageServers, selectFromMenu } from './actions';
import { useHostBar, useMenuBar } from './bar';
import { selectServer } from './places';
import { ServerBar } from './ServerBar';

/** The host's column at the page's left edge, on a wide screen; nothing without a server. */
export function ServerColumn() {
  const bar = useHostBar();
  return bar && <ServerBar bar={bar} onSelect={selectServer} onManage={manageServers} className="hidden md:flex" />;
}

/** The bar beside the list in the phone menu; nothing where the menu holds none. A server page asks its host. */
export function MenuBar({ className }: { className?: string }) {
  const bar = useMenuBar();
  if (!bar) return null;
  const framed = serverPage();
  return (
    <ServerBar
      bar={bar}
      onSelect={framed ? (server) => { if ((server ?? MAIN) !== bar.selected) postToHost('serverSelect', { server }); } : selectFromMenu}
      onManage={framed ? () => postToHost('serverManage', {}) : manageServers}
      className={className}
    />
  );
}
