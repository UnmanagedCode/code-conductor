// One reading of a worktree hook's report (`postWorktreeCreate` /
// `postWorktreeMerge` / `preWorktreeDelete`, src/worktrees.ts) for every
// surface that shows one. Whether it failed is `hookFailed` (@shared/worktreeHook).
import type { PostWorktreeHook } from '@/state/types';

/** How many trailing lines of a failed hook's output its warning quotes. */
export const HOOK_OUTPUT_TAIL_LINES = 6;

/** A one-line summary: how the hook ended, or why it did not run. */
export function hookResultLabel(h: PostWorktreeHook): string {
  if (!h.ran) {
    if (h.skipped === 'STORE_HOOK_LOCAL_ONLY') return 'not run — a store hook runs only on this machine';
    if (h.skipped === 'disabled') return 'disabled';
    if (h.skipped === 'NO_CHECKOUT') return 'not run — the worktree directory is already gone';
    return h.error ? 'failed' : 'none';
  }
  const status = h.error ? 'failed to start' : h.timedOut ? 'timed out' : `exit ${h.exitCode}`;
  return `${status}${h.durationMs != null ? ` (${h.durationMs}ms)` : ''}${h.truncated ? ' · output truncated' : ''}`
    + (h.descendantsMaySurvive ? ' · what it started may still be running' : '');
}

/** The last HOOK_OUTPUT_TAIL_LINES lines of the hook's output. */
export function hookOutputTail(h: PostWorktreeHook): string {
  return (h.output ?? '').trimEnd().split('\n').slice(-HOOK_OUTPUT_TAIL_LINES).join('\n');
}
