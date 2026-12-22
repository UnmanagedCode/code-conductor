import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { orchStoreRoot } from '../projects.ts';

// Where one redirected session's CLAUDE_CODE_TMPDIR lives. Named once because
// three sites depend on it agreeing: spawn() creates it,
// InstanceManager._removeSessionDirs reclaims it, and it is one of the two store
// paths a worker's file tools may reach — a second spelling would silently grant or refuse the wrong directory.
export function sessionTmpDir(instanceId: string): string {
  return path.join(orchStoreRoot(), 'session-tmp', instanceId);
}

// Reclaim every session-tmp directory no live session owns.
//
// THE TEARDOWN PATHS ARE NOT ENOUGH ON THEIR OWN. A session leaving the registry
// (InstanceManager._forget) and shutdown() reclaim what they tear down, but a
// KILLED orchestrator runs neither and the directories hold command output — so
// without a boot sweep they accumulate real data for the life of the install. An instance id is a
// fresh uuid per process, so anything under session-tmp that no live session
// claims is by construction dead.
//
// Best-effort: a directory cc cannot remove must never stop a boot.
export async function sweepSessionTmpDirs(liveIds: Iterable<string>): Promise<void> {
  const keep = new Set(liveIds);
  const root = path.join(orchStoreRoot(), 'session-tmp');
  let entries: string[];
  try { entries = await fsp.readdir(root); }
  catch { return; } // never created on an install with no remote projects
  for (const name of entries) {
    if (keep.has(name)) continue;
    try { await fsp.rm(path.join(root, name), { recursive: true, force: true }); }
    catch (e) { console.warn(`instances: could not reclaim ${path.join(root, name)}: ${(e as Error).message}`); }
  }
}
