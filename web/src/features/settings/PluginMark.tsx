import { ArrowUpCircleIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleIcon, CirclePlayIcon, CircleSlashIcon, LoaderCircleIcon, RotateCwIcon, SparklesIcon, WrenchIcon, type LucideIcon } from 'lucide-react';
import { PluginIcon } from '@/features/views/PluginIcon';
import { cn } from '@/lib/utils';
import type { PluginItem, PluginStatus, StatusKind } from './pluginItems';

// A shape per kind: the colour only repeats what the shape and the label say.
const SHAPE: Record<StatusKind, LucideIcon> = {
  running: CirclePlayIcon, starting: LoaderCircleIcon, stopped: CircleIcon, on: CircleCheckIcon, disabled: CircleSlashIcon, new: SparklesIcon,
  absent: CircleDashedIcon, problem: CircleAlertIcon, setup: WrenchIcon, restart: RotateCwIcon, update: ArrowUpCircleIcon,
};
const TONE: Record<PluginStatus['tone'], string> = { success: 'text-success', info: 'text-info', muted: 'text-muted-foreground', warning: 'text-warning', destructive: 'text-destructive' };

export const StatusIcon = ({ status }: { status: PluginStatus }) => {
  const Icon = SHAPE[status.kind];
  return <Icon aria-hidden className={cn('size-3 shrink-0', TONE[status.tone])} />;
};

/** The plugin's icon on its tile, tinted while the plugin runs. */
export function PluginTile({ item, large = false }: { item: PluginItem; large?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn('grid shrink-0 place-content-center rounded-lg bg-muted text-muted-foreground', large ? 'size-12 [&_svg]:size-6' : 'size-8 [&_svg]:size-4', item.row?.state === 'ready' && 'bg-primary/10 text-primary')}
    >
      <PluginIcon icon={item.icon} />
    </span>
  );
}
