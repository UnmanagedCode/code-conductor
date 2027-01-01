import { HouseIcon } from 'lucide-react';
import { topicColor } from '@shared/topics';
import type { ServerState } from '@shared/wireRows';
import { cn } from '@/lib/utils';

/** Whether a server in `state` reads as out of reach. */
export const isAway = (state: ServerState): boolean => state !== 'ok' && state !== 'checking';

/** A cc's square: the house for the portal, a server's letters on its colour, greyed while out of reach. */
export function ServerTile({ server, className }: { server: { letters: string; color: string; state: ServerState } | null; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('grid size-9 shrink-0 place-items-center rounded-[11px] text-xs font-semibold', server ? 'text-white' : 'bg-primary text-primary-foreground', server && isAway(server.state) && 'opacity-50 grayscale', className)}
      style={server ? { backgroundColor: topicColor(server.color) } : undefined}
    >
      {server ? server.letters : <HouseIcon className="size-[18px]" />}
    </span>
  );
}
