// ENUMERATING A SESSION'S PROCESSES BY SOMETHING THEY CARRY.
//
// THE PRINCIPLE THIS MODULE EXISTS TO SERVE: a teardown's "clean" verdict must
// be established from NAMESPACE MEMBERSHIP, not from the recorded pid set. The
// recorded set is what the bootstrap happened to write down; the namespace is
// what is actually there. Three separate defects on this ticket were the same
// flaw wearing different clothes — a leaked anchor whose record had been
// deleted, an intent-only teardown that signalled nobody, and a live worker
// child holding mounts open that no recorded pid named. Anything cc cannot
// enumerate is a WEDGE, not a pass.
//
// TWO IDENTITIES, BOTH CARRIED BY THE PROCESS, NEITHER A NAME OR A PATTERN:
//   * `/proc/<pid>/ns/mnt` — the mount namespace itself, compared against the
//     `nsMntId` the bootstrap recorded. This is membership by definition, and
//     it sees processes no record names (a Bash forwarder's children, say).
//   * `CC_FUSE_INSTANCE_ID` / `CC_FUSE_RUNDIR` in `/proc/<pid>/environ`, put
//     there by `execve` before the bootstrap forked anything, so they are in
//     the exec image of everything it starts. This is the only handle left
//     when a record is gone or was never written.
// There is no match on comm, on cmdline, or on any name or pattern anywhere:
// a generic needle like `sleep infinity` is exactly what a pattern kill reaches
// beyond this run directory — up to the host's own init — which is why there
// is none.
//
// WHY TWO UID PASSES. `/proc/<pid>/ns/*` and `/proc/<pid>/environ` are both
// governed by `ptrace_may_access`, which on a host without `CAP_SYS_PTRACE`
// (this container: not even in the bounding set) grants access only when the
// caller's uid equals the target's. So cc as itself sees the worker and its
// children (uid 1000), and cc through `sudo` sees the bootstrap and the anchor
// (uid 0) — and neither sees the other's. Both passes run and their results are
// unioned by pid. The union daemon is invisible to both, because `setfsuid`
// makes it non-dumpable; the record is the only handle on it, which is why the
// record's ordering guarantee is the primary mechanism and this is the check.
//
// IT FAILS CLOSED, and the failure is REPORTED rather than swallowed: a scan
// that could not run yields `ok: false`, and a caller that cannot enumerate
// must treat the namespace as non-empty.

import { execFile } from 'node:child_process';
import { parseProcStat } from './driver.ts';

export interface ProcRow {
  pid: number;
  // /proc/<pid>/stat field 22 — the only identity that cannot collide across
  // incarnations of a pid.
  starttime: string;
  // `mnt:[…]`, or '' where it could not be read.
  nsMnt: string;
  instanceId: string;
  rundir: string;
}

export interface ScanResult {
  // false ⇒ NOTHING was enumerated, and a caller must not read an empty
  // `rows` as "nothing is there".
  ok: boolean;
  rows: ProcRow[];
}

// One pass over `proc`. Runs in its own process AS SOURCE, so it may use only its
// parameters and globals. A field that cannot be read is empty; one holding a tab
// or newline would break the row, so it is dropped too.
function scanPass(parseStat: typeof parseProcStat, proc: string): void {
  const fs = process.getBuiltinModule('node:fs');
  const read = (get: () => string): string => { try { return get(); } catch { return ''; } };
  const out: string[] = [];
  for (const pid of fs.readdirSync(proc).filter(n => /^\d+$/.test(n))) {
    const start = parseStat(read(() => fs.readFileSync(`${proc}/${pid}/stat`, 'latin1')))?.starttime;
    if (!start) continue;
    const env = read(() => fs.readFileSync(`${proc}/${pid}/environ`, 'utf8')).split('\0');
    const value = (key: string): string => env.find(e => e.startsWith(`${key}=`))?.slice(key.length + 1) ?? '';
    out.push([pid, start, read(() => fs.readlinkSync(`${proc}/${pid}/ns/mnt`)), value('CC_FUSE_INSTANCE_ID'), value('CC_FUSE_RUNDIR')]
      .map(f => /[\t\n]/.test(f) ? '' : f).join('\t'));
  }
  console.log([...out, `canary\t${process.pid}`].join('\n'));
}

export const scanPassArgs = (proc = '/proc'): string[] =>
  ['-e', `(${scanPass})(${parseProcStat}, process.argv[1])`, proc];

// THE CANARY. `ok` must mean "this pass enumerated", not "the command exited
// 0": a pass that died, was cut off or could not see /proc must never read as an
// empty namespace with everything in it still alive. The scanning process is
// itself in /proc and prints its own pid last, so a pass without that line, or
// without a row for that pid, saw nothing it can vouch for.
export function passEnumerated(raw: string): boolean {
  let canary: number | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('canary\t')) canary = Number(line.slice(7).trim());
  }
  if (canary === null || !Number.isInteger(canary)) return false;
  return parseScan(raw).some(r => r.pid === canary);
}

// Without NODE_OPTIONS: a preload meant for cc could fail the pass or print into
// its rows.
function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const env = { ...process.env, NODE_OPTIONS: undefined };
    const child = execFile(cmd, args, { env, timeout: 60_000, maxBuffer: 16 << 20 },
      (err, stdout) => resolve(err ? null : String(stdout)));
    child.on('error', () => resolve(null));
  });
}

export type RawScan = () => Promise<{ ok: boolean; raw: string }>;

export type ScanRunner = (cmd: string, args: string[]) => Promise<string | null>;

// Both uid passes, unioned by pid. `ok` is true only if BOTH ran: a missing
// half is a blind spot, and a blind spot is not an empty result.
//
// The runner is a parameter because this conjunction is what makes the whole
// verdict fail closed, and every injected `RawScan` double replaces it wholesale
// — leaving the one line that implements the requirement unobservable.
export function makeProcScan(runner: ScanRunner): RawScan {
  return async () => {
    const [own, root] = await Promise.all([
      runner(process.execPath, scanPassArgs()),
      runner('sudo', ['-n', process.execPath, ...scanPassArgs()]),
    ]);
    // BOTH passes must have enumerated. Exiting 0 is not enough (the canary),
    // and a missing half is a blind spot rather than an empty result.
    const ok = own !== null && root !== null && passEnumerated(own) && passEnumerated(root);
    return { ok, raw: `${own ?? ''}\n${root ?? ''}` };
  };
}

export const realProcScan: RawScan = makeProcScan(run);

export function parseScan(raw: string): ProcRow[] {
  const byPid = new Map<number, ProcRow>();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [pidStr, starttime, nsMnt = '', instanceId = '', rundir = ''] = line.split('\t');
    const pid = Number(pidStr);
    // Fail closed on the two fields every consumer needs.
    if (!Number.isInteger(pid) || pid <= 1 || !starttime) continue;
    const prev = byPid.get(pid);
    // Union: the pass that could read a field wins over the one that could not.
    byPid.set(pid, {
      pid, starttime,
      nsMnt: nsMnt || prev?.nsMnt || '',
      instanceId: instanceId || prev?.instanceId || '',
      rundir: rundir || prev?.rundir || '',
    });
  }
  return [...byPid.values()].sort((a, b) => a.pid - b.pid);
}

export async function scanProcesses(scan: RawScan = realProcScan): Promise<ScanResult> {
  const { ok, raw } = await scan();
  return { ok, rows: parseScan(raw) };
}

function underPath(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith('/') ? outer : outer + '/');
}

// Every process in the given mount namespace, or carrying the given run
// directory in its environment. Either identity qualifies: the namespace id is
// the definitional one, and the run directory covers the case where there is no
// recorded namespace id yet.
export function membersOf(rows: readonly ProcRow[], opts: { nsMntId?: string; rundir?: string }): ProcRow[] {
  return rows.filter(r =>
    (!!opts.nsMntId && r.nsMnt === opts.nsMntId)
    || (!!opts.rundir && !!r.rundir && r.rundir === opts.rundir));
}

// Every process attributable to ANY session under this store's run root.
export function orphansUnder(rows: readonly ProcRow[], runRoot: string): ProcRow[] {
  return rows.filter(r => r.instanceId && r.rundir && underPath(r.rundir, runRoot));
}
