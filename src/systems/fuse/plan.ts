// The immutable per-session geometry of one FUSE-union chroot: where the mount
// lives, what the daemon is told, what the bootstrap is handed, and the two
// on-disk records teardown and the boot sweep read.
//
// Everything a session needs sits in ONE directory, `fuseRunDir(instanceId)`,
// so a crashed orchestrator's residue is enumerable by name rather than by
// search — an instance id is a fresh uuid per process, so any directory left
// under `run/` at boot is dead by construction (the same argument that licenses
// sweepSessionTmpDirs).

import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { orchStoreRoot } from '../../projects.ts';
import { withinPosix } from '../mirror.ts';
import { httpError } from '../../httpError.ts';
import { renderPinsFile, type TierEntry } from './tierTable.ts';

// Zero kernel caching. `attr_timeout`/`entry_timeout`/`negative_timeout` are
// libfuse HIGH-LEVEL mount options, so the frozen daemon passes them through
// `fuse_main` untouched and needs no source change to honour them (its
// `pt_init` sets only `use_ino` and `kernel_cache`).
//
// The reason: FUSE's attribute cache is per-inode, not per-caller, so
// one path measurably answered 15 bytes to `stat` and 33 to `cat` across the
// routing boundary. `allow_other` + `default_permissions` are mandatory from
// the first mount — the daemon runs as root and serves callers of another uid.
export const MOUNT_OPTS = 'allow_other,default_permissions,attr_timeout=0,entry_timeout=0,negative_timeout=0';

export const RECORD_SCHEMA = 1;

export function fuseRunRoot(): string {
  return path.join(orchStoreRoot(), 'systems', 'fuse', 'run');
}

// THE RUN DIRECTORY IS NAMED WITH THE WHOLE INSTANCE ID, which is what licenses
// the sweep (top of this file): a truncated name would make "dead at boot" only
// probable. It needs no length limit, because the control socket under it is
// addressed through a directory fd (`sunPathAddress`, control.ts).
//
// A FUNCTION THOUGH IT IS THE IDENTITY: the id→name mapping is spelled only
// here, and the sweep derives its live-directory filter through it.
export function fuseRunDirName(instanceId: string): string {
  return instanceId;
}

export function fuseRunDir(instanceId: string): string {
  return path.join(fuseRunRoot(), fuseRunDirName(instanceId));
}

// THE PER-SESSION EVENT LOG'S FILENAME, in one place because three layers name
// it: `buildFusePlan` (the daemon's `CC_UNION_EVENTS`), `runTeardown`'s harvest,
// and the boot sweep reading a crashed session's copy.
export const EVENT_LOG_NAME = 'events.log';

// THE PER-SESSION DIVERGED-PATH RECORD (`diverged.ts` owns its format): the
// paths whose push failed, written by the control server so a teardown that
// never saw the server can still copy their bytes out of the mirror.
export const DIVERGED_RECORD_NAME = 'diverged.json';

// WHERE A TEARDOWN COPIES DIVERGED BYTES BEFORE IT RECLAIMS THE MIRROR. A
// sibling of `run/`, so it outlives every run directory; under the same
// host-pinned store root, so the worker cannot read it. Only the operator
// deletes from here.
export function fuseRecoveredRoot(): string {
  return path.join(orchStoreRoot(), 'systems', 'fuse', 'recovered');
}

export function fuseRecoveredDir(runDirName: string): string {
  return path.join(fuseRecoveredRoot(), runDirName);
}

// Deliberately does NOT create the parent directory: the wedge write must not
// be able to RESURRECT a run directory a concurrent clean pass has just
// reclaimed — that would leave an orphan record for a session that no longer
// exists. The other callers (prepare(), the diverged record) write into a
// directory that already exists; absence is an ENOENT the caller decides
// about, not a silent mkdir.
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2));
  await fsp.rename(tmp, file);
}

// THE STORE-WIDE EVENT LOG — where a session's rows are appended before its run
// directory is reclaimed. A SIBLING of `run/`, deliberately: `run/<id>` is
// destroyed with the session and this is the only record that outlives it, which
// is what makes a pin derivable after the fact rather than only while the
// session is up.
export function fuseEventStore(): string {
  return path.join(orchStoreRoot(), 'systems', 'fuse', EVENT_LOG_NAME);
}

// The store's cap, checked before each harvest appends; over it, the store rotates to
// fuseEventStoreRotated(). Tunable with CC_FUSE_EVENTS_MAX_BYTES; read per call, like the store path.
export const FUSE_EVENT_STORE_MAX_BYTES = 8 * 1024 * 1024;

// A bad value never costs a harvest its rows: it falls back to the default, and `refused`
// carries the sentence the teardown notes, so the misconfiguration stays loud.
export function fuseEventStoreMaxBytes(): { maxBytes: number; refused: string | null } {
  const raw = process.env.CC_FUSE_EVENTS_MAX_BYTES;
  if (raw === undefined || raw === '') return { maxBytes: FUSE_EVENT_STORE_MAX_BYTES, refused: null };
  const n = Number(raw);
  if (Number.isSafeInteger(n) && n > 0) return { maxBytes: n, refused: null };
  return {
    maxBytes: FUSE_EVENT_STORE_MAX_BYTES,
    refused: `CC_FUSE_EVENTS_MAX_BYTES='${raw}' is not a positive whole number of bytes; the event store used the default cap FUSE_EVENT_STORE_MAX_BYTES (${FUSE_EVENT_STORE_MAX_BYTES})`,
  };
}

// The one rotated generation, overwritten by the next rotation.
export function fuseEventStoreRotated(): string {
  return path.join(orchStoreRoot(), 'systems', 'fuse', `${EVENT_LOG_NAME}.1`);
}

export function fuseBinDir(): string {
  return path.join(orchStoreRoot(), 'systems', 'fuse', 'bin');
}

// EVERY DIRECTORY CC CREATES ON THE WAY TO A RUN DIRECTORY, outermost first,
// and ONE list because two creators reach these levels: `ensureUnionBinary`
// makes `<store>/systems/fuse/bin` and `FuseSession.prepare` makes `run/<id>`.
// A mode set by only one of them leaves the other's levels at 0777 & ~umask —
// group-writable on a host with umask 002 and a shared primary group — and
// write access at ANY level above the run directory is write access to the
// NAME of the environment files' directory. Derived from `fuseRunRoot()` so the
// layout is spelled once.
export function fuseStoreChain(): string[] {
  const run = fuseRunRoot();
  const fuse = path.dirname(run);
  return [path.dirname(fuse), fuse, run];
}

// cc's pre-record, written BEFORE spawn. Its whole job is to make a crash
// between spawn and the bootstrap's handshake recoverable by name: the run
// directory exists and says whose it is, even though no mount happened yet.
export interface FuseIntent {
  schema: number;
  instanceId: string;
  ccBootId: string;
  rundir: string;
  root: string;
  mirror: string;
  fusectl: string;
  spawnedAt: number;
}

// The bootstrap's handshake, written at step 7 while the mount exists. `minor`
// is captured from /proc/self/mountinfo AT MOUNT TIME and never re-resolved:
// teardown's abort is a CHECK that the union root is still attached on this
// recorded minor, and a minor re-resolved from the root would make that check
// pass for whatever is mounted there.
export interface FuseMountRecord extends FuseIntent {
  // `starting` — the bootstrap has started processes but the mount is not up
  // yet; `mounted` — the handshake is complete. cc's awaitHandshake waits for
  // `mounted`; TEARDOWN acts on either, which is the whole point of writing the
  // record three times (bootstrap.sh step 2a).
  stage?: 'starting' | 'mounted';
  nsMntId: string;
  bootstrapPid: number;
  bootstrapStart: string;
  // The namespace anchor — a credential-stable process whose
  // /proc/<pid>/ns/mnt stays openable. See bootstrap.sh step 2b for why the
  // daemon's and the worker's do not.
  anchorPid: number;
  anchorStart: string;
  daemonPid: number;
  daemonStart: string;
  minor: string;
  mountedAt: number;
  // Filled in by teardown when it could not finish. The record is then KEPT so
  // the next boot sweep re-reports the wedge rather than silently rediscovering
  // it.
  wedged?: boolean;
  terminalState?: string;
  residualMounts?: string[];
  survivingPids?: string[];
  at?: number;
}

export interface FusePlan {
  instanceId: string;
  rundir: string;
  root: string;
  mirror: string;
  fusectl: string;
  pinsPath: string;
  intentPath: string;
  recordPath: string;
  daemonLog: string;
  // THE TWO ENVIRONMENT FILES cc writes into the run directory before the
  // spawn, because nothing cc means the bootstrap or the CLI to have travels
  // through sudo (`wrap.ts`). `bootstrap.sh` takes the PLAN file's path
  // positionally and reads the WORKER file's out of it.
  planEnvPath: string;
  workerEnvPath: string;
  // THE POLICY EVENT LOG the daemon writes (`CC_UNION_EVENTS`) — a `#` header
  // line, then `<kind>\t<op>\t<path>\t<reason>\t<pid>\t<tgid>\t<comm>\t<cmdline>`
  // per distinct (path, reason, tgid). It is the
  // instrument the pin list is derived from, and the channel whose `deny` rows
  // must be empty by the end; the real gate reads it (R4). Harvested into
  // `fuseEventStore()` by `runTeardown` immediately before the run directory is
  // reclaimed, because the reclaim would otherwise destroy the evidence.
  eventLog: string;
  // The diverged-path record, and where its bytes are copied at teardown.
  divergedRecordPath: string;
  recoveredDir: string;
  // The cwd the bootstrap `cd`s to INSIDE the chroot. A host-pinned path keeps
  // its exact spelling, which is why this is simply the CLI's cwd.
  cwdInside: string;
  mountOpts: string;
  // cc's control socket, which the daemon connects to and refuses to mount
  // without. It is under `rundir` — a SIBLING of `root`, tiered `hide` — so
  // nothing inside the chroot can name it THROUGH THE UNION. That is the whole
  // of the property and it is not structural containment: the bind-mounted
  // /proc reaches the same socket at `/proc/<ccpid>/root/<rundir>/` today.
  // See `control.ts`'s header.
  controlSock: string;
  // cc's EPOCH PAGE: a 4-byte counter the control server bumps whenever its
  // knowledge of the remote goes stale, and the daemon maps read-only so its
  // own cache misses across the bump (policy.h's cache header). Created 0600
  // by `FuseSession.prepare()`; the daemon refuses to mount without it.
  epochPath: string;
  // THE LAUNCHER BINARY'S ABSOLUTE PATH, whose resolution marks a thread group as
  // the CLI. The daemon refuses to mount without it: with no marking event the
  // project tier is unreachable, which looks exactly like a containment success.
  //
  // THE COMMAND SPELLING, NEVER THE REALPATH. Symlinks are resolved in the VFS,
  // so the daemon is asked about the LINK first and marks there, and the target's
  // ancestor chain is then walked already marked. Real gate `R16`.
  markPath: string;
  tiers: TierEntry[];
  pinsText: string;
  uid: number;
  gid: number;
  // THE SOURCE OVERRIDE'S ROOT, or '' in production. See
  // `FusePlanInput.sourceOverrideRoot`; the only thing this field does here is
  // feed the containment refusal below.
  sourceOverrideRoot: string;
  // WHERE THE DAEMON WRITES ITS PER-OP TRACE, or '' when tracing is off — and
  // off is the default, because the daemon's `tr()` resolves ids per op and
  // reads /proc, which production must not pay for. `CC_FUSE_TRACE=1` turns it
  // on (and nothing else does — see resolveTraceEnabled); it is the instrument
  // the two-handle premise and the per-op accounting are measured with.
  tracePath: string;
}

// THE DAEMON'S PER-OP TRACE, off by default. `union.c` has honoured
// `CC_UNION_TRACE` since the fork and cc has never set it; `tr()` calls
// `resolve_ids` per op and reads /proc, so it is opt-in rather than always-on.
//
// EXACTLY `'1'`, AND THE WORKER-SIDE VARIABLE HAS A DIFFERENT NAME. This is the
// operator's switch and cc is its only reader; the PATH the bootstrap hands the
// daemon is `CC_FUSE_TRACE_LOG` (wrap.ts). One name for both would put an
// operator's `CC_FUSE_TRACE=0` — the natural way to turn something OFF — into
// the worker's path slot, where a non-emptiness test reads it as on.
export function resolveTraceEnabled(): boolean {
  return process.env.CC_FUSE_TRACE === '1';
}

export interface FusePlanInput {
  instanceId: string;
  cwdInside: string;
  // WHERE THE SOURCE'S BYTES COME FROM WHEN THEY DO NOT COME FROM THE SYSTEM —
  // a local directory standing in for the remote, or null in production. It is
  // the LIFECYCLE GATE'S INSTRUMENT, not a production knob: that gate must see
  // which side answered, so the remote's bytes must DIFFER from the host's at
  // the same path, and it must not need a container. `attachRemote`
  // (src/instances/remoteAttach.ts) is the one reader of the environment
  // variable behind it, `CC_FUSE_SOURCE_OVERRIDE_ROOT`.
  sourceOverrideRoot: string | null;
  markPath: string;
  // THE TIER TABLE, BUILT BY THE CALLER AND CARRIED BY REFERENCE: `attachRemote`
  // (src/instances/remoteAttach.ts) hands one array to `SessionRedirect` and to
  // this function, so the daemon's pins and the hook's table come from the same
  // object. Do not call `buildTierTable` here, nor take its inputs (`localRoots`,
  // `claudeCommand`, `mirrorRoot`): an equal table could later stop being equal.
  tiers: TierEntry[];
}

export function buildFusePlan(input: FusePlanInput): FusePlan {
  const rundir = fuseRunDir(input.instanceId);
  const root = path.join(rundir, 'root');
  const mirror = path.join(rundir, 'mirror');

  // CONFIGURATION-TIME REFUSAL: THE CWD MUST BE A NORMALISED ABSOLUTE PATH. cc
  // owns this value (`plan.cwdInside`), so any other spelling is a cc defect and
  // the repair belongs at the caller. That ground covers the whole refused class.
  // No one consequence does, so the message names it per shape: what each shape
  // does to `policy_cwd_component` (policy.h), which compares this value to a
  // candidate path byte for byte, at a component boundary.
  //
  // REFUSED HERE AND IN THE DAEMON, NORMALISED IN NEITHER: resolving `..` needs
  // the filesystem, because a component may be a symlink. This is the layer where
  // the failure is legible; the daemon's refusal arrives inside the bootstrap's
  // mount-wait loop.
  //
  // `endsWith('/')` IS LOAD-BEARING HERE although the same clause is redundant in
  // the daemon's `policy_cwd_normalised` (policy.h): `split('/')` gives
  // `/srv/app/` an empty last component, neither `.` nor `..`, and it holds no
  // `//`, so without the clause cc would accept it.
  const cwd = input.cwdInside;
  if (!cwd.startsWith('/') || (cwd !== '/' && (cwd.endsWith('/') || cwd.includes('//')
      || cwd.split('/').some(c => c === '.' || c === '..')))) {
    const rel = !cwd.startsWith('/');
    const trailing = !rel && cwd !== '/' && cwd.endsWith('/');
    const why = rel
      // Not absolute: `strncmp(cwd_path, path, len)` fails for every candidate
      // except `/`, which the predicate answers before comparing anything.
      ? `Not being absolute, it would match NO component of any path except '/' itself, so an unmarked spawn's chdir would die at the first real component.`
      : trailing
        // The boundary test reads the trailing '/' as the separator it wants.
        ? `This spelling still matches every component, so nothing downstream would fail visibly — which is exactly why it is refused here rather than tolerated: a value cc did not mean to produce is a defect wherever it happens to be harmless.`
        // '//', '.' and '..' all diverge from the candidate mid-string.
        : `It would also match the INTERMEDIATE components and then fail on the cwd ITSELF, so an unmarked spawn's chdir would walk the whole chain and die at its destination — the hardest shape to diagnose from outside the chroot.`;
    throw httpError(501, `FUSE_CWD_NOT_NORMALISED: this session's cwd inside the chroot is '${cwd}', which is not a normalised absolute path (no '//', no trailing '/', no '.' or '..' component). cc owns this value — it is plan.cwdInside, not anything the system or the operator supplied — so any other spelling is a cc DEFECT and the repair belongs at the caller that produced it. Do NOT normalise it in the daemon instead: '..' cannot be resolved correctly without touching the filesystem, because a component may be a symlink. ${why}`, { code: 'FUSE_CWD_NOT_NORMALISED' });
  }

  // CONFIGURATION-TIME REFUSAL: THE SOURCE OVERRIDE'S ROOT MUST NOT CONTAIN CC'S
  // OWN STAGING MIRROR. cc materialises a remote path P at `<mirror>/P` and reads
  // it from `<sourceOverrideRoot>/P`, so a mirror inside that root lets some P
  // resolve back into it, and cc serves its own staging area as remote content.
  // In production there is no override: P is the path on the system, and there is
  // nothing to check. Whether such a P is reachable depends on the tier table;
  // refusing on containment alone is the conservative half, decidable here.
  //
  // ROOT `/` IS EXEMPT. There `<sourceOverrideRoot>/P` is P, so cc reads the
  // mirror only for a P at or inside it, and the run directory's `hide` pin
  // (tierTable.ts), which longest-prefix makes win even over a `project /`, has
  // `route()` answer `-ENOENT` before any control frame is sent. Under an
  // advertised root of `/` the mirror's shallow ancestors (`/`, and whatever
  // contains the projects root) do stay remote-tier, which is harmless: a `LIST`
  // materialises one level and never descends, and the chain from the projects
  // root down to the run directory is `host`, so no frame names the mirror's
  // parent. `tests/fuse-lifecycle.test.mjs` asserts both against the real table.
  const override = input.sourceOverrideRoot;
  const inside = override === null || override === '/' ? null : withinPosix(mirror, override);
  if (inside !== null) {
    throw httpError(501, `FUSE_REMOTE_ROOT_CONTAINS_MIRROR: this session's staging mirror ${mirror} lies inside the remote root ${override} (at '${inside}'), so cc would read its own mirror back as remote content and serve it to the worker`, { code: 'FUSE_REMOTE_ROOT_CONTAINS_MIRROR' });
  }

  // NO LENGTH REFUSAL HERE. The socket's real path is unconstrained; what has
  // to fit `sun_path` is the ADDRESS, and `sunPathAddress` (control.ts) owns
  // both the budget and its diagnostic.
  const controlSock = path.join(rundir, 'control.sock');

  return {
    instanceId: input.instanceId,
    rundir,
    root,
    mirror,
    fusectl: path.join(rundir, 'fusectl'),
    pinsPath: path.join(rundir, 'pins.txt'),
    intentPath: path.join(rundir, 'intent.json'),
    recordPath: path.join(rundir, 'mount.json'),
    daemonLog: path.join(rundir, 'daemon.log'),
    planEnvPath: path.join(rundir, 'env.plan.sh'),
    workerEnvPath: path.join(rundir, 'env.worker.sh'),
    eventLog: path.join(rundir, EVENT_LOG_NAME),
    divergedRecordPath: path.join(rundir, DIVERGED_RECORD_NAME),
    recoveredDir: fuseRecoveredDir(fuseRunDirName(input.instanceId)),
    controlSock,
    epochPath: path.join(rundir, 'epoch'),
    markPath: input.markPath,
    cwdInside: input.cwdInside,
    mountOpts: MOUNT_OPTS,
    tiers: input.tiers,
    pinsText: renderPinsFile(input.tiers),
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    sourceOverrideRoot: override ?? '',
    tracePath: resolveTraceEnabled() ? path.join(rundir, 'trace.log') : '',
  };
}

