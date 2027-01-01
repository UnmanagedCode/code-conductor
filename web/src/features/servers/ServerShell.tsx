// Tells this cc's own views what the bar of ccs takes and holds around them.
import * as React from 'react';
import { ShellContext, type Shell } from '@/app/shell';
import { barWaiting, useBarWidth, useMenuBar } from './bar';

export function ServerShell({ children }: { children: React.ReactNode }) {
  const leftInset = useBarWidth();
  const bar = useMenuBar();
  const waiting = bar && barWaiting(bar);
  const shell = React.useMemo<Shell>(() => ({ leftInset, menuBar: waiting === null ? null : { waiting } }), [leftInset, waiting]);
  return <ShellContext value={shell}>{children}</ShellContext>;
}
