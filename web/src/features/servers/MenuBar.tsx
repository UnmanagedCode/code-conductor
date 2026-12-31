// The bars a page mounts: the host's own column, the one inside the phone menu, and
// the button that opens that menu.
import { MenuIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { serverPage } from '@/state/embed';
import { useSidebarless } from '@/state/focus';
import { openSidebar } from '@/app/ui';
import { postToHost } from '@/app/hostChannel';
import { MAIN } from '@/app/serverMessages';
import { manageServers, selectFromMenu } from './actions';
import { barWaiting, useHostBar, useMenuBar } from './bar';
import { selectServer } from './places';
import { ServerBar } from './ServerBar';
import { WaitingBadge } from './WaitingBadge';
import { cn } from '@/lib/utils';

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

/** Opens the phone menu; nothing on a page without one: a focused page, unless the bar stands in it. With a bar in it, it also counts what waits across every cc. */
export function MenuButton({ className }: { className?: string }) {
  const bar = useMenuBar();
  const sidebarless = useSidebarless();
  if (sidebarless && !bar) return null;
  const waiting = bar ? barWaiting(bar) : 0;
  return (
    <Button variant="ghost" size="icon-sm" className={cn(waiting > 0 && 'relative', className)} aria-label={waiting > 0 ? `Open sidebar, ${waiting} waiting on you` : 'Open sidebar'} onClick={openSidebar}>
      <MenuIcon />
      {waiting > 0 && <WaitingBadge count={waiting} className="-top-1 -right-1" />}
    </Button>
  );
}
