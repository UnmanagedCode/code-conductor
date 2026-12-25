// THE ONLY READER of the CLI's `sessions/` directory: one `<pid>.json` per CLI
// process, whose `name` is that process's `SendMessage` address. A wrong name
// sends a message to the wrong session, so every doubt is "no entry".
//
// NEVER OPEN the `<pid>.<hash>.key` files beside them: they are secrets.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { claudeConfigDir } from './claudeConfigDir.ts';
import { procStatSync, type ProcStat } from './systems/fuse/driver.ts';
import type { InstanceLike } from './instanceTypes.ts';

const REGISTRY_FILE = /^([1-9]\d*)\.json$/;
const CONTROL_CHAR = /\p{Cc}/u;
// Bounds the walk up `ppid`: stats are read one at a time, so a reused pid could
// otherwise close a cycle.
const MAX_ANCESTOR_DEPTH = 32;

type Session = Pick<InstanceLike, 'id' | 'pid' | 'backingSessionId'>;

export async function readAgentNames(
  sessions: Session[],
  { dir = path.join(claudeConfigDir(), 'sessions'), procStat = procStatSync }: {
    dir?: string;
    procStat?: (pid: number) => ProcStat | null;
  } = {},
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const wanted = new Map<number, Session>();
  for (const s of sessions) if (s.pid && s.backingSessionId) wanted.set(s.pid, s);
  if (!wanted.size) return names;

  let files: string[];
  try { files = await fsp.readdir(dir); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`cliSessionRegistry: cannot list ${dir}: ${(e as Error).message}`);
    }
    return names;
  }

  const stats = new Map<number, ProcStat | null>();
  const statOf = (pid: number): ProcStat | null => {
    let stat = stats.get(pid);
    if (stat === undefined) stats.set(pid, stat = procStat(pid));
    return stat;
  };
  // The wanted process `pid` is, or descends from, and how many steps up it is.
  const ownerOf = (pid: number): { session: Session; depth: number } | null => {
    let current = pid;
    for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH && current > 0; depth++) {
      const session = wanted.get(current);
      if (session) return { session, depth };
      const stat = statOf(current);
      if (!stat) return null;
      current = stat.ppid;
    }
    return null;
  };

  // Nearest match per instance id; a null name is a tie at that depth.
  const best = new Map<string, { name: string | null; depth: number }>();
  for (const file of files) {
    const match = REGISTRY_FILE.exec(file);
    if (!match) continue;
    const pid = Number(match[1]);
    const stat = statOf(pid);
    // A zombie still has its stat line, and is not running.
    if (!stat || stat.state === 'Z') continue;
    const owner = ownerOf(pid);
    if (!owner) continue;
    let entry: Record<string, unknown> | null;
    try { entry = JSON.parse(await fsp.readFile(path.join(dir, file), 'utf8')); }
    catch { continue; }
    if (!entry || entry.pid !== pid || entry.procStart !== stat.starttime) continue;
    if (entry.sessionId !== owner.session.backingSessionId) continue;
    // No socket means nothing can reach the process.
    const { name, messagingSocketPath } = entry;
    if (typeof messagingSocketPath !== 'string' || !messagingSocketPath) continue;
    if (typeof name !== 'string' || !name || CONTROL_CHAR.test(name)) continue;
    const prev = best.get(owner.session.id);
    if (!prev || owner.depth < prev.depth) best.set(owner.session.id, { name, depth: owner.depth });
    else if (owner.depth === prev.depth) prev.name = null;
  }
  for (const [id, { name }] of best) if (name !== null) names.set(id, name);
  return names;
}
