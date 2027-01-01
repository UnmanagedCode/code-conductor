import * as React from 'react';
import { DownloadIcon, LoaderCircleIcon, PlayIcon, PowerIcon, RefreshCwIcon, RotateCwIcon, SquareIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useStore } from '@/state/createStore';
import type { PluginAction, PluginItem } from './pluginItems';
import { PENDING_LABEL, pluginsStore, runAction, type RunningAction } from './pluginsStore';

/** `short`: what a row shows, so that the button, which appears on hover, never lies over the middle of the name. */
const ACTIONS: Record<PluginAction, { label: string; short?: string; icon: React.ReactNode }> = {
  install: { label: 'Install', icon: <DownloadIcon /> },
  update: { label: 'Update', icon: <RefreshCwIcon /> },
  setup: { label: 'Run setup again', short: 'Run setup', icon: <RotateCwIcon /> },
  enable: { label: 'Enable', icon: <PowerIcon /> },
  start: { label: 'Start', icon: <PlayIcon /> },
  stop: { label: 'Stop', icon: <SquareIcon /> },
  restart: { label: 'Restart', icon: <RotateCwIcon /> },
  disable: { label: 'Disable', icon: null },
};

/** The action in progress on this plugin, or null. */
export function useRunningOn(item: PluginItem): RunningAction | null {
  return useStore(pluginsStore, (s) => (s.running?.key != null && item.keys.includes(s.running.key) ? s.running.action : null));
}

/**
 * One of a plugin's action buttons. While its own action runs it says so and ignores a click but stays focusable, so the
 * focus is not lost to the page; while another runs it is disabled. `named`, for a row, puts the plugin in its accessible
 * name and shows the short label.
 */
export function ActionButton({ item, action, named = false, onRun, className, ...props }: {
  item: PluginItem; action: PluginAction; named?: boolean;
  /** Called before the action starts. */
  onRun?: () => void;
} & Omit<React.ComponentProps<typeof Button>, 'onClick' | 'disabled' | 'children'>) {
  const busy = useStore(pluginsStore, (s) => s.busy);
  const running = useRunningOn(item) === action;
  const { label: idle, short = idle, icon } = ACTIONS[action];
  const label = running ? PENDING_LABEL[action] : idle;
  return (
    <Button
      size="sm"
      {...props}
      // "Running setup…" is wider than the narrowest pane.
      className={cn('h-auto min-h-8 max-w-full whitespace-normal aria-disabled:cursor-default aria-disabled:opacity-60', className)}
      disabled={busy && !running}
      aria-disabled={running || undefined}
      aria-label={named ? `${label} ${item.name}` : undefined}
      onClick={() => { if (running) return; onRun?.(); runAction(item, action); }}
    >
      {running ? <LoaderCircleIcon className="animate-spin" /> : icon} {named && !running ? short : label}
    </Button>
  );
}
