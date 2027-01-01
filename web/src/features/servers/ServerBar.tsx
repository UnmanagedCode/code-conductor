// The narrow bar of ccs: the portal, each server in display order, and the way to manage
// them. Beside the page on a wide host, beside the list in a phone menu.
import * as React from 'react';
import { PlusIcon } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { ServerBarModel } from '@shared/serverMessages';
import { cn } from '@/lib/utils';
import { SERVER_BAR_WIDTH } from './bar';
import { ServerTile } from './ServerTile';
import { iconLabel } from './texts';
import { WaitingBadge } from '@/components/WaitingBadge';

const BUTTON = 'relative shrink-0 rounded-[11px] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar';

function BarButton({ label, current = false, waiting = null, onClick, children }: { label: string; current?: boolean; waiting?: number | null; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} aria-current={current || undefined} onClick={onClick} className={BUTTON}>
          {current && <span aria-hidden data-current-mark className="absolute inset-y-1.5 -left-[9px] w-1 rounded-r bg-foreground" />}
          {children}
          {!!waiting && <WaitingBadge count={waiting} />}
        </button>
      </TooltipTrigger>
      {/* A name can be one long word. */}
      <TooltipContent side="right" className="max-w-[min(20rem,var(--radix-tooltip-content-available-width))] [overflow-wrap:anywhere]">{label}</TooltipContent>
    </Tooltip>
  );
}

export function ServerBar({ bar, portalName, onSelect, onManage, className }: { bar: ServerBarModel; portalName: string; onSelect: (id: string | null) => void; onManage: () => void; className?: string }) {
  return (
    <nav
      aria-label="Servers"
      data-server-bar
      style={{ width: `calc(${SERVER_BAR_WIDTH}px + env(safe-area-inset-left, 0px))` }}
      className={cn(
        'flex shrink-0 flex-col items-center gap-[9px] overflow-x-hidden overflow-y-auto border-r border-sidebar-border bg-sidebar [scrollbar-width:none]',
        'pt-[max(env(safe-area-inset-top,0px),0.875rem)] pb-[max(env(safe-area-inset-bottom,0px),0.625rem)] pl-[env(safe-area-inset-left,0px)]',
        className,
      )}
    >
      <BarButton label={iconLabel(portalName, { name: portalName, waiting: bar.portalWaiting })} waiting={bar.portalWaiting} current={bar.selected === null} onClick={() => onSelect(null)}>
        <ServerTile server={null} />
      </BarButton>
      <span aria-hidden className="h-px w-6 shrink-0 bg-border" />
      {bar.servers.map((s) => (
        <BarButton key={s.id} label={iconLabel(portalName, s)} waiting={s.waiting} current={bar.selected === s.id} onClick={() => onSelect(s.id)}>
          <ServerTile server={s} />
        </BarButton>
      ))}
      {bar.canManage && (
        <BarButton label="Manage servers" onClick={onManage}>
          <span className="grid size-9 place-items-center rounded-[11px] border border-dashed border-muted-foreground/70 text-muted-foreground hover:text-foreground"><PlusIcon className="size-4" /></span>
        </BarButton>
      )}
    </nav>
  );
}
