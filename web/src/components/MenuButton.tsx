import { MenuIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WaitingBadge } from '@/components/WaitingBadge';
import { useSidebarless } from '@/state/focus';
import { openSidebar } from '@/app/ui';
import { useShell } from '@/app/shell';
import { cn } from '@/lib/utils';

/** Opens the phone menu; nothing on a page without one: a focused page, unless the menu holds a bar. With a bar in it, it also counts what waits there. */
export function MenuButton({ className }: { className?: string }) {
  const { menuBar } = useShell();
  const sidebarless = useSidebarless();
  if (sidebarless && !menuBar) return null;
  const waiting = menuBar?.waiting ?? 0;
  return (
    <Button variant="ghost" size="icon-sm" className={cn(waiting > 0 && 'relative', className)} aria-label={waiting > 0 ? `Open sidebar, ${waiting} waiting on you` : 'Open sidebar'} onClick={openSidebar}>
      <MenuIcon />
      {waiting > 0 && <WaitingBadge count={waiting} className="-top-1 -right-1" />}
    </Button>
  );
}
