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

// Zero kernel caching, for the reason in union.c's header ("zero kernel
// caching"). These timeouts are libfuse HIGH-LEVEL mount options, and
// `pt_init` sets the other half (`kernel_cache = 0`). `allow_other` +
// `default_permissions` are mandatory from the first mount — the daemon runs as
// root and serves callers of another uid.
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

// THE STORE-WIDE EVENT LOG — a session's rows are appended here before its run
// directory is reclaimed. A SIBLING of `run/`, so it outlives the session and a
// pin stays derivable after the fact.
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

// EVERY DIRECTORY CC CREATES ON THE WAY TO A RUN DIRECTORY, outermost first, so
// `FuseSession.prepare` can set 0700 on each. `ensureUnionBinary` creates the
// upper ones too and sets no mode, which alone would leave them 0777 & ~umask —
// group-writable on a host with umask 002 and a shared primary group — and
// write access at ANY level above the run directory is write access to the NAME
// of the environment files' directory.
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

// The bootstrap's handshake record. `minor` is captured from
// /proc/self/mountinfo AT MOUNT TIME and never re-resolved: teardown aborts the
// FUSE connection only if the union root is still attached on this recorded
// minor, and a minor re-resolved from the root would pass for whatever is
// mounted there.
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
  // spawn; `bootstrap.sh` step 0 says why and how it reads them.
  planEnvPath: string;
  workerEnvPath: string;
  // THE DAEMON'S POLICY EVENT LOG (`CC_UNION_EVENTS`; format in
  // docs/protocol/fuse-event-log.md). The pin list is derived from it. Real gate
  // R4 fails on a `deny` row inside the project tree or one meaning cc could not
  // or would not answer; other `deny` rows may remain. `runTeardown` harvests it
  // into `fuseEventStore()` before the reclaim destroys it.
  eventLog: string;
  // The diverged-path record, and where its bytes are copied at teardown.
  divergedRecordPath: string;
  recoveredDir: string;
  // The cwd the bootstrap `cd`s to INSIDE the chroot. A host-pinned path keeps
  // its exact spelling, which is why this is simply the CLI's cwd.
  cwdInside: string;
  mountOpts: string;
  // cc's control socket; the daemon refuses to mount without it. Under
  // `rundir`, tiered `hide`, it cannot be named THROUGH THE UNION, which is not
  // structural containment (`control.ts`'s header).
  controlSock: string;
  // cc's EPOCH PAGE: the counter cc bumps to invalidate the daemon's cache
  // (policy.h's cache header). `FuseSession.prepare()` creates it 0600; the
  // daemon refuses to mount without it.
  epochPath: string;
  // THE LAUNCHER BINARY'S ABSOLUTE PATH, whose resolution marks a thread group
  // as the CLI. The daemon refuses to mount without it. THE COMMAND SPELLING,
  // NEVER THE REALPATH (docs/components/fuse-daemon.md, "AND IT MUST STAY THE
  // COMMAND SPELLING").
  markPath: string;
  tiers: TierEntry[];
  pinsText: string;
  uid: number;
  gid: number;
  // THE SOURCE OVERRIDE'S ROOT, or '' in production. See
  // `FusePlanInput.sourceOverrideRoot`; the only thing this field does here is
  // feed the containment refusal below.
  sourceOverrideRoot: string;
  // WHERE THE DAEMON WRITES ITS PER-OP TRACE, or '' when tracing is off
  // (`resolveTraceEnabled`).
  tracePath: string;
}

// Off by default: the daemon's `tr()` calls `resolve_ids` per op and reads
// /proc. EXACTLY `'1'`. `CC_FUSE_TRACE` is the operator's switch; the bootstrap
// gets a PATH under another name, `CC_FUSE_TRACE_LOG` (`wrapLaunch`), so
// `CC_FUSE_TRACE=0` cannot read as on there.
export function resolveTraceEnabled(): boolean {
  return process.env.CC_FUSE_TRACE === '1';
}

export interface FusePlanInput {
  instanceId: string;
  cwdInside: string;
  // A local directory standing in for the remote, or null in production: the
  // lifecycle gate's instrument, not a production knob (`attachRemote`,
  // src/instances/remoteAttach.ts, says why, and alone reads
  // `CC_FUSE_SOURCE_OVERRIDE_ROOT`).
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

