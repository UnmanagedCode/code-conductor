// The one "did this worktree hook fail?" predicate, shared by the server (the
// delete hook's refusal) and the web UI (its hook warnings).
import type { WorktreeHookResult } from './wireRows.ts';

/** The hook did not do its job: a non-zero exit, a timeout, an error, or a hook found and refused. */
export function hookFailed(h: WorktreeHookResult): boolean {
  if (h.error || h.skipped === 'STORE_HOOK_LOCAL_ONLY') return true;
  return h.ran && (!!h.timedOut || h.exitCode !== 0);
}
