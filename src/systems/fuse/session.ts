// One session's mount record and THE teardown state machine.
//
// There is exactly one implementation of teardown, it is here, and the boot and
// runtime sweeps (sweep.ts) run the same code. `bootstrap.sh` owns none of it
// (its header says why).
//
// TWO RECORDS, both atomic tmp+rename:
//   intent.json  written by cc BEFORE spawn — what makes a crash between spawn
//                and the handshake recoverable BY NAME rather than by search.
//   mount.json   written by the bootstrap (step 2a of `bootstrap.sh`).
//
// `wait(2)` IS NEVER CALLED, so do not add it: cc is never the daemon's parent,
// and a wait can block for good on a thread stuck in FUSE I/O
// (docs/components/fuse.md, "FUSE teardown").

import path from 'node:path';
import { promises as fsp, writeFileSync, chmodSync } from 'node:fs';
import type { MountDriver } from './driver.ts';
import { realMountDriver } from './driver.ts';
import { KeyedLock, removeOwnedTree } from './mirrorPerms.ts';
import type { FuseIntent, FuseMountRecord, FusePlan } from './plan.ts';
import { DIVERGED_RECORD_NAME, EVENT_LOG_NAME, RECORD_SCHEMA, fuseEventStore, fuseEventStoreMaxBytes, fuseEventStoreRotated, fuseRecoveredDir, fuseStoreChain, writeJsonAtomic } from './plan.ts';
import { appendRotating } from '../../logRotation.ts';
import { readDivergedRecord, rescueDiverged, writeDivergedRecord } from './diverged.ts';
import { suggestPin } from './tierTable.ts';
import { httpError } from '../../httpError.ts';
import { wrapLaunch, type LaunchWrap } from './wrap.ts';
import { scanProcesses, membersOf, type ProcRow, type RawScan } from './procScan.ts';
import { reclaimProcess, type OrphanReclaim } from './orphans.ts';
import { ControlServer, EPOCH_PAGE_BYTES } from './control.ts';
import { type RemoteSource } from './remoteSource.ts';
import type { UiEvent } from '../../../shared/uiEvent.ts';

// ONE LOCK PER RUN DIRECTORY, module-wide: `prepare()` and `teardown()` of the
// session that owns a directory and the runtime sweep (sweep.ts) all take it, so
// none of them can run against a directory another is mid-way through.
export const fuseRunDirLock = new KeyedLock();

// Run directories between a session's `prepare()` and its `teardown()` — live by
// definition, so the runtime sweep never touches them whatever its liveness
// source says.
const ACTIVE = new Set<string>();

// DIVERGED PATHS KNOWN ONLY IN MEMORY, per run dir: a teardown learned of them
// but could not make them durable, and has not rescued their bytes. A later
// teardown of the same dir, or `prepare()`, unions them in; a durable write or a
// rescue that succeeds clears them. Lost with the process: a crash while every
// durable write has failed still loses the bytes.
const PENDING_DIVERGED = new Map<string, Set<string>>();
export function fuseRunDirActive(rundir: string): boolean { return ACTIVE.has(rundir); }

export interface Deadlines {
  // Per-step bounds. Every one of them is a BOUND, not a wait: a step that
  // times out is reported and the next step runs anyway.
  workerTermMs: number;
  workerKillMs: number;
  daemonTermMs: number;
  daemonReapMs: number;
  handshakeMs: number;
  pollMs: number;
}

export const DEFAULT_DEADLINES: Deadlines = {
  workerTermMs: 1000,
  workerKillMs: 1000,
  daemonTermMs: 300,
  daemonReapMs: 4000,
  handshakeMs: 15_000,
  pollMs: 50,
};

// `not-mounted`: the union root was not attached on the recorded minor when
// the abort was due, so that minor was not provably this session's and was
// left alone.
export type AbortOutcome = 'aborted' | 'abort-failed' | 'ABORT-UNAVAILABLE' | 'not-mounted' | 'no-minor' | 'skipped';

export interface TeardownReport {
  instanceId: string;
  // 'NO-RECORD' when neither record could be read: nothing is signalled, by
  // construction — there is no pid to re-verify.
  source: 'mount.json' | 'intent.json' | 'NO-RECORD';
  workerPid: number | null;
  workerStopped: boolean;
  daemonPid: number | null;
  anchorPid: number | null;
  // Recorded pids still alive and still OURS when teardown finished. Non-empty
  // is a wedge by definition: the record may not be destroyed while a process
  // it names is running.
  survivingPids: string[];
  // Processes still in this session's MOUNT NAMESPACE — the enumeration the
  // clean verdict is actually taken from, which is wider than the recorded set
  // (a Bash forwarder's children are in it and no record names them).
  namespaceMembers: number[];
  // false ⇒ the process scan could not run, so an empty membership proves
  // NOTHING. Anything cc cannot enumerate is a wedge, not a pass.
  enumerated: boolean;
  // What the intent-only path (no mount.json) found and reclaimed by marker.
  markerReclaimed: OrphanReclaim[];
  // GONE | ZOMBIE-ORPHAN | NO-PID | WEDGED(threads=n states=…)
  terminalState: string;
  // In the order the unmounts were ISSUED — deepest-first is an ordering claim,
  // not a set claim, so the report has to preserve it.
  unmounted: string[];
  lazyUnmounted: string[];
  abort: AbortOutcome;
  minor: string | null;
  residualMounts: string[];
  wedged: boolean;
  // Diverged files whose bytes were copied out of the mirror before the reclaim,
  // and those whose copy FAILED (a failure keeps the run dir as a wedge).
  rescued: { path: string; at: string }[];
  rescueFailed: { path: string; error: string }[];
  removedRunDir: boolean;
  // The paths of the harvested policy events, one per DISTINCT PATH in the order
  // the daemon first wrote it: narrower than the harvested rows
  // (`parsePolicyEvents`). Its one consumer, the boot sweep, asks only whether it
  // is empty.
  eventPaths: string[];
  notes: string[];
}

// ONE /proc-SOURCED FIELD OF A ROW — the decoded value, or a RECORDED ABSENCE.
// `value` is null exactly when the daemon wrote a `\!` sentinel instead of a
// value, so a missing identity can never be read as a process called `<gone>`.
// `raw` is the daemon's own escaped bytes, kept so the harvest can write the
// store in the daemon's format without a second encoder in this language.
export interface EventField {
  raw: string;
  value: string | null;
  argv?: string[];
  status: 'ok' | 'gone' | 'unreadable' | 'empty' | 'truncated';
}

// One row of the daemon's event log:
// `<kind>\t<op>\t<path>\t<reason>\t<pid>\t<tgid>\t<comm>\t<cmdline>`.
// `pid` is the CALLING THREAD and `tgid` its thread group — the id the mark and
// the daemon's dedupe key are on. `pathRaw` is the escaped spelling, for the
// same reason `EventField.raw` exists.
export interface PolicyEventRow {
  kind: string; op: string; path: string; pathRaw: string; reason: string;
  pid: number; tgid: number; comm: EventField; cmdline: EventField;
}

// THE INVERSE OF `policy_escape` (policy.h), and the ONLY one — the C encoder
// and this decoder are cross-checked against each other on real daemon output
// by tests/fuse-union-policy.test.mjs's field round trip.
//
// LEFT TO RIGHT, TOKEN BY TOKEN, AND THE DIRECTION IS LOAD-BEARING. Detecting
// the `\!truncated` marker with a right-to-left `endsWith` is FORGEABLE: raw
// bytes ending in a literal `\` followed by `!truncated` encode to
// `…\\!truncated`, whose tail spells the marker.
//
// The bytes `\!` CAN appear in the output. What the escaper guarantees is that
// every `\`-initial token it emits is complete and never has `!` as its second
// character, so `\` followed by `!` at an ESCAPE-ALIGNED position is exactly
// where a marker was appended. Only a scan that tracks alignment can see that.
//
// Returns the decoded bytes (one code unit per byte) and whether the field
// ended in the marker.
function decodeField(s: string): { value: string; truncated: boolean } {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') { out += c; continue; }
    const n = s[i + 1];
    if (n === '!') {
      // ESCAPE-ALIGNED `\!` — the encoder cannot produce one, so this is a
      // marker rather than content.
      if (s.slice(i) === TRUNC) return { value: out, truncated: true };
      // Some other `\!` marker, from a daemon newer than this reader. Kept
      // verbatim rather than dropped, so the row degrades into readable text.
      out += c;
      continue;
    }
    i++;
    if (n === '\\') out += '\\';
    else if (n === 't') out += '\t';
    else if (n === 'n') out += '\n';
    else if (n === 'r') out += '\r';
    else if (n === '0') out += '\u0000';
    else if (n === 'x') { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    // Not an escape this encoder emits. Kept verbatim rather than dropped, so a
    // row from a future daemon degrades into readable text instead of silence.
    else if (n === undefined) out += '\\';
    else out += '\\' + n;
  }
  return { value: out, truncated: false };
}

const decodeEscapes = (s: string): string => decodeField(s).value;

const SENTINELS: Record<string, EventField['status']> =
  { '\\!gone': 'gone', '\\!unreadable': 'unreadable', '\\!empty': 'empty' };
const TRUNC = '\\!truncated';

// EXPORTED because the cross-language round trip needs it: a decoder
// transcribed into a test would be a second implementation of the format.
export function decodeEventField(s: string): EventField {
  const sentinel = SENTINELS[s];
  if (sentinel) return { raw: s, value: null, status: sentinel };
  const { value, truncated } = decodeField(s);
  return { raw: s, value, status: truncated ? 'truncated' : 'ok' };
}

// …and a cmdline additionally splits on the decoded NUL, which is what
// `/proc/<pid>/cmdline` separates argv with. The trailing separator leaves an
// empty final element; it is dropped rather than reported as an empty argument.
function decodeCmdline(s: string): EventField {
  const f = decodeEventField(s);
  if (f.value === null) return f;
  const argv = f.value.split('\u0000');
  if (argv.length && argv[argv.length - 1] === '') argv.pop();
  return { ...f, argv };
}

// THE HARVEST. Reads a session's event log and APPENDS it to the store-wide one
// so the evidence outlives the run directory (the store's row shape:
// docs/components/fuse-daemon.md).
//
// DEDUPED ON `(path, reason, tgid)`, THE DAEMON'S OWN KEY, AND NOT ON THE PATH:
// two callers can reach one path, and a path key would keep only the first row,
// dropping a `deny` row and its pin suggestion behind a `served` one with
// nothing to say so. The daemon's key and this one must change together.
//
// BEST-EFFORT THROUGHOUT: a store the harvest cannot write is not a reason to
// abandon a mount.
//
// `text` MUST BE READ AS `latin1` — one code unit per byte. The escape table
// passes `0x80-0xff` through VERBATIM, so the log is a BYTE file and a `utf8`
// read replaces a lone high byte with U+FFFD before any column is formed. Every
// string on the returned row is therefore BYTES too, not display text;
// `describePolicyEvents` is the one place they are shown and it reinterprets
// them there.
export function parsePolicyEvents(text: string): PolicyEventRow[] {
  const seen = new Set<string>();
  const out: PolicyEventRow[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    // THE HEADER, WHICH CONTAINS TABS — so the field test below would not catch
    // it and it would parse as a row naming a path called `# cc-union events v2`.
    if (line.startsWith('#')) continue;
    const [kind, op, p, reason, pid, tgid, comm, cmdline] = line.split('\t');
    if (!kind || !op || !p || !reason || pid === undefined || tgid === undefined
      || comm === undefined || cmdline === undefined) continue;
    const key = `${p}\t${reason}\t${tgid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind, op, path: decodeEscapes(p), pathRaw: p, reason,
      pid: Number(pid), tgid: Number(tgid),
      comm: decodeEventField(comm), cmdline: decodeCmdline(cmdline),
    });
  }
  return out;
}

// A PIN FIXES EXACTLY ONE KIND OF ROW: a `deny`/`unpinned-fail-closed` one. A
// `served`/`unmarked-host-served` path already came from the host, and a
// project-tier denial is not a pin-list gap — a suggestion on either sends the
// reader to change the wrong thing.
function pinSuggestionFor(row: PolicyEventRow): { list: string; entry: string; note: string } | null {
  if (row.kind !== 'deny' || row.reason !== 'unpinned-fail-closed') return null;
  const s = suggestPin(row.path);
  // `note` RIDES THROUGH UNTOUCHED: two of `suggestPin`'s arms answer
  // `list: null` with DIFFERENT advice, and the name alone cannot tell them apart.
  return { list: s.list ?? 'UNDECIDED', entry: s.entry, note: s.note };
}

async function harvestEvents(rundir: string, instanceId: string): Promise<{ rows: PolicyEventRow[]; notes: string[] }> {
  const text = await fsp.readFile(path.join(rundir, EVENT_LOG_NAME), 'latin1').catch(() => '');
  const rows = parsePolicyEvents(text);
  if (rows.length === 0) return { rows, notes: [] };
  const at = new Date().toISOString();
  const store = fuseEventStore();
  const body = rows.map((r) => {
    const s = pinSuggestionFor(r);
    // THE DAEMON'S OWN ESCAPED SPELLING, verbatim: the store row is the session
    // row WITHOUT its `reason` column, plus two prefix columns and two suffix
    // ones, so a path or an argv carrying a tab cannot split a store line either.
    return [at, instanceId, r.kind, r.op, r.pathRaw, r.pid, r.tgid,
      r.comm.raw, r.cmdline.raw, s?.list ?? '', s?.entry ?? ''].join('\t');
  }).join('\n') + '\n';
  const notes: string[] = [];
  const { maxBytes, refused } = fuseEventStoreMaxBytes();
  if (refused) notes.push(refused);
  // `appendRotating` rotates before it appends, so this session's rows are always
  // in `fuseEventStore()`, the file `describePolicyEvents` names.
  // AS BYTES: `body` holds latin1 code units, and a string append would re-encode
  // each one past 0x7f as two UTF-8 bytes.
  try {
    await appendRotating(store, Buffer.from(body, 'latin1'), { maxBytes, previous: fuseEventStoreRotated() });
  } catch (e) { notes.push(`the event store could not be written: ${(e as Error).message}`); }
  return { rows, notes };
}

// CAPPED, NEVER COUNTED: a bare count names nothing a maintainer can act on —
// sixty rows under one `unpinned-fail-closed` can be ONE missing library. The
// cap is per kind and counts ROWS, not paths, because it bounds the output.
const EVENT_LINE_CAP = 20;

// A ROW'S STRINGS ARE BYTES (see `parsePolicyEvents`). Convert per field,
// never the assembled sentence: `storePath` is an ordinary JS string that may
// hold characters past U+00FF.
const asText = (s: string): string => Buffer.from(s, 'latin1').toString('utf8');

export function describePolicyEvents(rows: readonly PolicyEventRow[], storePath = fuseEventStore()): string | null {
  if (rows.length === 0) return null;
  const denials = rows.filter(r => r.kind === 'deny');
  const parts: string[] = [];
  if (denials.length) {
    const shown = denials.slice(0, EVENT_LINE_CAP);
    const more = denials.length - shown.length;
    // `comm[pid]` and not the cmdline: an argv is unbounded, and the full one
    // is in the store file this sentence names.
    parts.push('the daemon refused: '
      + shown.map(r => `${asText(r.path)} (${asText(r.comm.value ?? r.comm.status)}[${r.pid}])`).join(', ')
      + (more > 0 ? ` (+${more} more; full list at ${storePath})` : ''));
    // THE REPAIR IS GROUPED BY THE ADVICE (`note`), NOT BY THE ARRAY NAME,
    // which would merge the two `list: null` arms (see `pinSuggestionFor`).
    // Their sentence is `note` verbatim, never a copy of it here; the
    // named-list sentence is built from `list`, so it cannot drift from it.
    const byNote = new Map<string, { list: string; entries: string[] }>();
    for (const r of shown) {
      const s = pinSuggestionFor(r);
      if (!s) continue;
      let group = byNote.get(s.note);
      if (!group) byNote.set(s.note, group = { list: s.list, entries: [] });
      group.entries.push(s.entry);
    }
    for (const [note, { list, entries }] of byNote) {
      const named = entries.map(asText).join(', ');
      parts.push(list === 'UNDECIDED'
        ? `${named}: ${note}`
        : `add ${named} to ${list} in src/systems/fuse/tierTable.ts and restart cc`);
    }
  }
  const served = rows.filter(r => r.kind === 'served');
  if (served.length) {
    const shown = served.slice(0, EVENT_LINE_CAP);
    const more = served.length - shown.length;
    // NO PIN SUGGESTED FOR THESE, and the wording says why: the op succeeded.
    parts.push(`served off the tier table (no pin needed — the op succeeded): `
      + shown.map(r => `${r.reason} ${asText(r.path)}`).join(', ')
      + (more > 0 ? ` (+${more} more)` : ''));
  }
  parts.push(`full event log at ${storePath}`);
  return `cc-fuse: ${parts.join('; ')}`;
}

interface Sinks {
  emit?: (ev: UiEvent) => void;
  log?: { warn: (...args: unknown[]) => void };
}

export interface TeardownInput extends Sinks {
  rundir: string;
  driver?: MountDriver;
  // The /proc enumeration seam (procScan.ts). Injected so the clean verdict —
  // including the case where it CANNOT be established — is testable without
  // sudo and without real processes.
  scan?: RawScan;
  deadlines?: Partial<Deadlines>;
  // Called once, before the signalling ladder — the Instance's stdin EOF. A
  // graceful close is the cheapest way for the CLI to go, and it costs nothing
  // when it does not work.
  closeStdin?: () => void;
  // false only from the runtime sweep, whose dirs were already harvested by
  // their own teardown or the boot sweep.
  harvest?: boolean;
  // Diverged paths the live control server still held when it closed, unioned
  // with `diverged.json` for the rescue.
  divergedPaths?: string[];
}

async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')) as T; }
  catch { return null; }
}

// A pid is "ours" only while /proc/<pid>/stat field 22 still equals what was
// recorded at spawn. A mismatch means the number has been recycled onto an
// unrelated process: it is reported GONE and NEVER signalled.
async function stillOurs(driver: MountDriver, pid: number | null | undefined, start: string | undefined): Promise<boolean> {
  if (!pid || pid <= 1) return false;
  const stat = await driver.readProcStat(pid);
  if (!stat) return false;
  // A record written by an older bootstrap with no starttime cannot be
  // re-verified, and an unverifiable pid is not signalled.
  if (!start) return false;
  return stat.starttime === start;
}

async function waitGone(driver: MountDriver, pid: number, start: string, budgetMs: number, pollMs: number): Promise<boolean> {
  const deadline = driver.now() + budgetMs;
  for (;;) {
    if (!(await stillOurs(driver, pid, start))) return true;
    if (driver.now() >= deadline) return false;
    await driver.sleep(pollMs);
  }
}

// THE KILL PATH's terminal classification. Bounded, and it never waits.
async function reapBounded(driver: MountDriver, pid: number, start: string, budgetMs: number, pollMs: number): Promise<string> {
  const deadline = driver.now() + budgetMs;
  for (;;) {
    const stat = await driver.readProcStat(pid);
    if (!stat || stat.starttime !== start) return 'GONE';
    const tasks = await driver.readTaskDir(pid);
    if (tasks === null) return 'GONE';
    if (driver.now() >= deadline) {
      const states: string[] = [];
      for (const t of tasks) {
        // A thread id has its own /proc/<tid>/stat, readable directly even
        // though it is not listed under /proc.
        states.push((await driver.readProcStat(Number(t)))?.state ?? '?');
      }
      // A single-threaded zombie is NOT wedged: its threads are down to the
      // leader and pid 1 will reap it. Distinguished from WEDGED because the
      // remedy differs — one is a report, the other is residue to re-examine.
      if (stat.state === 'Z' && tasks.length <= 1) return 'ZOMBIE-ORPHAN';
      return `WEDGED(threads=${tasks.length} states=${states.join('')})`;
    }
    await driver.sleep(pollMs);
  }
}

function under(mp: string, root: string): boolean {
  return mp === root || mp.startsWith(root.endsWith('/') ? root : root + '/');
}

// ── THE STATE MACHINE ───────────────────────────────────────────────────────
export async function runTeardown(input: TeardownInput): Promise<TeardownReport> {
  const driver = input.driver ?? realMountDriver;
  const d = { ...DEFAULT_DEADLINES, ...input.deadlines };
  const rundir = input.rundir;
  const recordPath = path.join(rundir, 'mount.json');

  const notes: string[] = [];
  const report: TeardownReport = {
    // The fallback only: step 0 replaces it with the id in mount.json or
    // intent.json. The directory name IS the whole instance id
    // (`fuseRunDirName`), so the fallback is exact.
    instanceId: path.basename(rundir),
    source: 'NO-RECORD',
    workerPid: null, workerStopped: false, daemonPid: null, anchorPid: null, survivingPids: [],
    namespaceMembers: [], enumerated: false, markerReclaimed: [],
    terminalState: 'NO-PID',
    unmounted: [], lazyUnmounted: [],
    abort: 'skipped', minor: null,
    residualMounts: [],
    wedged: false, removedRunDir: false, eventPaths: [], notes, rescued: [], rescueFailed: [],
  };

  // THE MACHINE NEVER REJECTS: an unexpected throw is converted into the
  // loudest verdict it has. `kill()` and `_handleExit` swallow a rejection,
  // so the daemon, the mounts and the record would all survive with no wedge
  // report.
  let record: FuseMountRecord | null = null;
  let schemaViolation = false;
  // The intent path's own enumeration, carried forward to step 7 rather than
  // thrown away — it is the same scan, already paid for.
  const intentRows: ProcRow[] = [];
  try {

  // ── 0. the record, and the pid re-verification ─────────────────────────
  record = await readJson<FuseMountRecord>(recordPath);
  const intent = record ?? await readJson<FuseIntent>(path.join(rundir, 'intent.json'));
  if (record) report.source = 'mount.json';
  else if (intent) { report.source = 'intent.json'; notes.push('NO-RECORD: no mount.json — the bootstrap never completed its handshake'); }
  else notes.push('NO-RECORD: neither mount.json nor intent.json is readable; nothing signalled');
  if (intent) report.instanceId = intent.instanceId ?? report.instanceId;
  report.minor = record?.minor ?? null;

  // ── 0b. SCHEMA VALIDATION of `fusectl`, `root` and `minor`, which reach a
  //        root-executed command line (the recorded pids do too; `stillOurs`
  //        checks those). A violation is a reported wedge, never a throw
  //        mid-machine (docs/components/fuse.md, "FUSE teardown").
  const fusectlOk = record?.fusectl === path.join(rundir, 'fusectl');
  const rootOk = record?.root === path.join(rundir, 'root');
  const minorOk = typeof record?.minor === 'string' && /^\d+$/.test(record.minor);
  if (record && !fusectlOk) {
    schemaViolation = true;
    notes.push(`SCHEMA: fusectl '${record.fusectl}' is not ${path.join(rundir, 'fusectl')} — not used`);
  }
  if (record && !rootOk) {
    schemaViolation = true;
    notes.push(`SCHEMA: root '${record.root}' is not ${path.join(rundir, 'root')} — not used`);
  }
  if (record && record.minor !== '' && !minorOk) {
    schemaViolation = true;
    notes.push(`SCHEMA: minor '${record.minor}' is not a decimal number — not used`);
  }

  const workerLive = await stillOurs(driver, record?.bootstrapPid, record?.bootstrapStart);
  const daemonLive0 = await stillOurs(driver, record?.daemonPid, record?.daemonStart);
  if (record) {
    report.workerPid = record.bootstrapPid ?? null;
    report.daemonPid = record.daemonPid ?? null;
    report.anchorPid = record.anchorPid ?? null;
    if (record.bootstrapPid && !workerLive) notes.push(`worker pid ${record.bootstrapPid} is gone or recycled (starttime mismatch) — not signalled`);
    if (record.daemonPid && !daemonLive0) notes.push(`daemon pid ${record.daemonPid} is gone or recycled (starttime mismatch) — not signalled`);
  }

  // ── 1. stop the worker, bounded. A worker wedged in `D` on the mount
  //       cannot be signalled until the connection is aborted (step 3), so
  //       failing here must not stop the machine.
  try { input.closeStdin?.(); } catch { /* the pipe is already gone */ }
  if (record && workerLive) {
    const pid = record.bootstrapPid, start = record.bootstrapStart;
    await driver.signal(pid, 'SIGTERM', { privileged: false });
    if (!await waitGone(driver, pid, start, d.workerTermMs, d.pollMs)) {
      await driver.signal(pid, 'SIGKILL', { privileged: false });
      await waitGone(driver, pid, start, d.workerKillMs, d.pollMs);
    }
    report.workerStopped = !(await stillOurs(driver, pid, start));
    if (!report.workerStopped) notes.push(`worker pid ${pid} survived SIGKILL — continuing to the abort, which is what frees a D-state caller`);
  } else {
    report.workerStopped = true;
  }

  // ── 1b. THE INTENT-ONLY PATH. No mount.json does not mean no processes: the
  //        bootstrap may have died after starting the anchor, or still be
  //        mid-handshake. The scan finds what it STARTED by the environment
  //        marker (not the bootstrap shell before step 10 execs, procScan.ts);
  //        steps 7 and 8 re-read mount.json. Without the scan this path would
  //        signal nobody and delete the only handle on whatever is running.
  if (!record) {
    const scanned = await scanProcesses(input.scan);
    report.enumerated = scanned.ok;
    if (!scanned.ok) {
      notes.push('could not enumerate processes — this run directory cannot be declared clean');
    } else {
      for (const row of membersOf(scanned.rows, { rundir })) {
        report.markerReclaimed.push(await reclaimProcess(row, rundir, driver));
      }
      if (report.markerReclaimed.length) {
        notes.push(`reclaimed ${report.markerReclaimed.length} process(es) by marker, with no record naming them`);
      }
    }
    // KEPT for step 7, which re-scans only when there is a record: without
    // these rows a process that survived the reclaim is missing from `members`.
    // Each is re-checked so that `members` rests on an observation; the
    // reclaim's own return value is a separate wedge test in step 7.
    for (const row of scanned.rows) {
      if (await stillOurs(driver, row.pid, row.starttime)) intentRows.push(row);
    }
  }

  // The namespace is reachable through whichever recorded pid is still alive;
  // if none is, its mounts are reached through any surviving MEMBER instead
  // (step 7), and if there is no member either the namespace is gone.
  const nsPid = await pickNsPid(driver, record);
  if (record && nsPid === null) notes.push('no recorded pid is alive — the mount namespace is reachable only through an unrecorded member, if any');

  const unmount = async (pid: number, mps: readonly string[]): Promise<void> => {
    const results = await driver.umountIn(pid, mps);
    for (const [i, mp] of mps.entries()) {
      if (results[i] === 'failed') { notes.push(`could not unmount ${mp}, even lazily`); continue; }
      report.unmounted.push(mp);
      if (results[i] === 'lazy') report.lazyUnmounted.push(mp);
    }
  };

  // ── 2. unmount DEEPEST-FIRST BEFORE the abort, so no path lookup crosses
  //       an aborted connection. fusectl is held back for step 3, which
  //       writes the abort through it, and so is the union root (see step 3).
  if (record && nsPid !== null) {
    const rec = record;
    const mounts = (await driver.readMounts(nsPid)) ?? [];
    const targets = mounts.filter(mp => under(mp, rundir)
      && !(fusectlOk && mp === rec.fusectl) && !(rootOk && mp === rec.root))
      .sort((a, b) => b.length - a.length);
    await unmount(nsPid, targets);
  }

  // ── 3. abort the FUSE connection BY THE MINOR CAPTURED AT MOUNT TIME, ONLY
  //       WHILE THE UNION ROOT IS STILL ATTACHED ON IT, then unmount the root
  //       and fusectl. Do not reorder: unmounting the root frees the minor, the
  //       next FUSE mount (typically another session's) takes it, and an abort
  //       issued then kills that session. A fusectl listing is never proof of
  //       ownership (docs/components/fuse.md, "FUSE teardown").
  const nsPid3 = await pickNsPid(driver, record);
  if (record && nsPid3 !== null && fusectlOk) {
    const rec = record;
    if (!rec.minor || !minorOk) { report.abort = 'no-minor'; notes.push('no usable connection minor was recorded at mount time — nothing to abort'); }
    else if (rootOk) {
      const result = await driver.abortOwnConnection(nsPid3, rec.fusectl, rec.minor, rec.root);
      if (result === 'aborted') report.abort = 'aborted';
      else if (result === 'not-mounted') {
        report.abort = 'not-mounted';
        notes.push(`the union at ${rec.root} is not mounted on connection ${rec.minor}; that minor is not provably this session's, so it was not aborted`);
      } else if (result === 'no-entry') { report.abort = 'ABORT-UNAVAILABLE'; notes.push(`no fusectl entry for connection ${rec.minor}`); }
      else { report.abort = 'abort-failed'; notes.push(`the write to ${rec.fusectl}/${rec.minor}/abort failed`); }
    }
  }
  if (record && nsPid3 !== null) {
    const mounted = (await driver.readMounts(nsPid3)) ?? [];
    const heldBack = [...(rootOk ? [record.root] : []), ...(fusectlOk ? [record.fusectl] : [])];
    await unmount(nsPid3, heldBack.filter(mp => mounted.includes(mp)));
  }

  // ── 4. and only now the daemon. ────────────────────────────────────────
  if (record && await stillOurs(driver, record.daemonPid, record.daemonStart)) {
    await driver.signal(record.daemonPid, 'SIGTERM', { privileged: true });
    if (!await waitGone(driver, record.daemonPid, record.daemonStart, d.daemonTermMs, d.pollMs)) {
      await driver.signal(record.daemonPid, 'SIGKILL', { privileged: true });
    }
  }

  // ── 5. bounded poll of /proc/<daemonPid>/task. REPORTED, never blocked on.
  if (record?.daemonPid && record.daemonStart) {
    report.terminalState = await reapBounded(driver, record.daemonPid, record.daemonStart, d.daemonReapMs, d.pollMs);
  }

  // ── 6. the anchor goes LAST: it holds the mount namespace open, and when
  //       the namespace's last process goes it takes every mount with it,
  //       including one step 2 could not unmount.
  if (record && await stillOurs(driver, record.anchorPid, record.anchorStart)) {
    await driver.signal(record.anchorPid, 'SIGKILL', { privileged: true });
    await waitGone(driver, record.anchorPid, record.anchorStart, d.workerKillMs, d.pollMs);
    if (await stillOurs(driver, record.anchorPid, record.anchorStart)) {
      notes.push(`namespace anchor pid ${record.anchorPid} survived SIGKILL — the mount namespace is still open`);
    }
  }

  // ── 7. CONFIRM DEATH, POSITIVELY, and assert the mount tables clean.
  //
  //       THE RECORD IS THE LAST THING DESTROYED, only once every pid it names
  //       is confirmed gone by a check, never by having issued a signal: cc's
  //       teardown and boot sweep iterate RECORDS. THE VERDICT COMES FROM
  //       NAMESPACE MEMBERSHIP, NOT FROM THE RECORDED PID SET: a worker's Bash
  //       children hold mounts open and no record names them. Do not add a
  //       process-group kill for them: the CLI is not spawned detached, so it
  //       can share cc's own group. Anything cc cannot enumerate is a wedge,
  //       not a pass (docs/components/fuse.md, "FUSE teardown").
  const scanned = record ? await scanProcesses(input.scan) : { ok: report.enumerated, rows: intentRows };
  if (record) report.enumerated = scanned.ok;
  const members = membersOf(scanned.rows, { nsMntId: record?.nsMntId, rundir });
  report.namespaceMembers = members.map(m => m.pid);

  // Mounts are read through every reachable vantage point: cc's own table, pid
  // 1's (the one that says whether anything escaped the private namespace at
  // all), any live recorded pid, and any member the recorded set never named.
  const nsPid6 = await pickNsPid(driver, record);
  const vantage = [process.pid, 1, ...(nsPid6 === null ? [] : [nsPid6]), ...members.map(m => m.pid)];
  const residual = new Set<string>();
  for (const pid of vantage) {
    for (const mp of (await driver.readMounts(pid)) ?? []) if (under(mp, rundir)) residual.add(mp);
  }
  report.residualMounts = [...residual].sort();
  if (record) {
    for (const [what, pid, start] of [
      ['worker', record.bootstrapPid, record.bootstrapStart],
      ['daemon', record.daemonPid, record.daemonStart],
      ['anchor', record.anchorPid, record.anchorStart],
    ] as const) {
      if (await stillOurs(driver, pid, start)) report.survivingPids.push(`${what} pid ${pid}`);
    }
  }
  if (members.length) notes.push(`mount namespace still has ${members.length} member(s): ${report.namespaceMembers.join(', ')}`);

  // A record that appeared WHILE this ran means the bootstrap completed its
  // handshake mid-teardown. Never delete over a record that has not been acted
  // on; the sweep converges on the pids it names.
  if (!record && await readJson<FuseMountRecord>(recordPath)) {
    notes.push('mount.json appeared during teardown — the bootstrap finished its handshake; leaving it for the sweep');
    schemaViolation = true; // reuse the force-wedge path; the note says why
  }

  report.wedged = report.residualMounts.length > 0
    || report.terminalState.startsWith('WEDGED')
    || report.survivingPids.length > 0
    || members.length > 0
    // A reclaim that reports no kill is a wedge whatever `members` says, even
    // where the process was already gone or its pid recycled. It and `members`
    // come from the one marker scan, so NEITHER covers a process that scan
    // cannot see: bootstrap.sh must not fork anything credential-changed before
    // its first record write.
    || report.markerReclaimed.some(r => !r.killed)
    || !report.enumerated
    || schemaViolation;

  } catch (e) {
    notes.push(`teardown threw and was contained: ${(e as Error).message}`);
    report.wedged = true;
    report.enumerated = false;
  }

  // ── 7a. MAKE THE DIVERGED SET DURABLE, on every branch, before anything can
  //        reclaim or keep the dir: a best-effort rewrite of `diverged.json`,
  //        so a KEPT dir carries the list whenever any write succeeds. If it
  //        cannot be written the paths stay in `PENDING_DIVERGED`.
  const known = new Set([...(input.divergedPaths ?? []), ...(PENDING_DIVERGED.get(rundir) ?? [])]);
  if (known.size && await fsp.stat(rundir).then(() => true, () => false)) {
    // ONLY A MISSING RECORD IS EMPTY: rewriting an unreadable one (corrupt, wrong
    // schema, EIO) with `known` alone would destroy the paths it lists. 7c's read
    // failure then keeps the dir.
    let recorded: string[] | null = [];
    try { recorded = await readDivergedRecord(path.join(rundir, DIVERGED_RECORD_NAME)); }
    catch (e) {
      recorded = null;
      PENDING_DIVERGED.set(rundir, known);
      notes.push(`the diverged record is unreadable and was not rewritten: ${(e as Error).message}`);
    }
    if (recorded && [...known].some(p => !recorded.includes(p))) {
      try {
        await writeDivergedRecord(path.join(rundir, DIVERGED_RECORD_NAME), [...recorded, ...known]);
        PENDING_DIVERGED.delete(rundir);
      } catch (e) {
        PENDING_DIVERGED.set(rundir, known);
        notes.push(`the diverged record could not be written: ${(e as Error).message}`);
      }
    }
  }

  // ── 7b. HARVEST THE EVIDENCE BEFORE THE RECLAIM DESTROYS IT. Keep this above
  //        step 8's branch, so that clean and wedged verdicts both reach it,
  //        and OUTSIDE THE try/catch ABOVE: a session whose teardown threw is
  //        exactly one whose events a maintainer wants.
  if (input.harvest !== false) try {
    const { rows, notes: harvestNotes } = await harvestEvents(rundir, report.instanceId);
    notes.push(...harvestNotes);
    report.eventPaths = [...new Set(rows.map(r => r.path))];
    const line = describePolicyEvents(rows);
    if (line) {
      // The session's own stream — what an operator watching this session is
      // already looking at — and the orchestrator log, which survives its death.
      try { input.emit?.({ kind: 'system', subtype: 'stderr', data: { line } }); } catch { /* the session may already be gone */ }
      notes.push(line);
    }
  } catch (e) {
    notes.push(`the event log could not be harvested: ${(e as Error).message}`);
  }

  // ── 7c. RESCUE THE DIVERGED BYTES BEFORE THE RECLAIM DESTROYS THEM
  //        (diverged.ts). Only on a clean verdict, since a wedge keeps the
  //        mirror anyway. A copy that FAILS makes the verdict a wedge: the
  //        mirror holds the only copy.
  //
  //        The line's prefix is `cc-fuse rescue:` and NOT `cc-fuse: `, so the
  //        sweep's event-line filter does not print it a second time.
  if (!report.wedged) {
    const r = await rescueDiverged({ rundir, dest: fuseRecoveredDir(path.basename(rundir)), extraPaths: [...known] });
    report.rescued = r.rescued;
    report.rescueFailed = r.failed;
    if (!r.failed.length) PENDING_DIVERGED.delete(rundir);
    else if (known.size) PENDING_DIVERGED.set(rundir, known);
    if (r.rescued.length || r.skipped.length) {
      const line = `cc-fuse rescue: session ${report.instanceId} could not land ${r.rescued.length + r.skipped.length} file(s) on its system; `
        + (r.dir ? `their bytes are kept at ${r.dir} — delete them once handled: ${r.rescued.map(x => `${x.path} → ${x.at}`).join(', ')}` : 'nothing was copied')
        + (r.skipped.length ? `; not copied: ${r.skipped.map(x => `${x.path} (${x.why})`).join(', ')}` : '');
      notes.push(line);
      try { input.emit?.({ kind: 'system', subtype: 'stderr', data: { line } }); } catch { /* the session may already be gone */ }
      try { (input.log ?? console).warn(line); } catch { /* the operator log is not a reason to fail a teardown */ }
    }
    if (r.failed.length) {
      notes.push(`cc-fuse rescue: session ${report.instanceId} could NOT copy diverged bytes out, so ${rundir} is kept: `
        + r.failed.map(x => `${x.path} (${x.error})`).join(', '));
      report.wedged = true;
    }
  }

  // ── 8. reclaim, or KEEP THE RECORD so the next boot sweep re-reports the
  //       wedge rather than silently rediscovering it.
  if (report.wedged) {
    const line = `cc-fuse: session ${report.instanceId} did not tear down cleanly — ${report.terminalState}`
      + `, daemon pid ${report.daemonPid ?? '?'}, minor ${report.minor ?? '?'}`
      + (report.survivingPids.length ? `, still alive: ${report.survivingPids.join(', ')}` : '')
      + (report.namespaceMembers.length ? `, namespace members still running: ${report.namespaceMembers.join(', ')}` : '')
      + (report.enumerated ? '' : ', AND THE PROCESS SCAN COULD NOT RUN — this verdict is "unknown", not "clean"')
      + (report.residualMounts.length ? `, mounts still present: ${report.residualMounts.join(' ')}` : '')
      + (report.rescueFailed.length ? `, diverged file(s) not copied out (kept in ${rundir}/mirror): ${report.rescueFailed.map(f => f.path).join(', ')}` : '');
    // Two surfaces on purpose: the event stream reaches whoever is watching
    // this session, and console.warn survives it in the orchestrator log.
    // Guard BOTH: a custom logger that throws here would reject the machine
    // AFTER the verdict was computed, and the machine never rejects.
    try { input.emit?.({ kind: 'system', subtype: 'stderr', data: { line } }); } catch { /* the session may already be gone */ }
    try { (input.log ?? console).warn(line); } catch { /* the operator log is not a reason to fail a teardown */ }
    // The existence check is an optimisation: what keeps this from resurrecting
    // a reclaimed directory is `writeJsonAtomic` (plan.ts).
    if (await fsp.stat(rundir).then(() => true, () => false)) {
      // A MINIMAL RECORD when none is readable (a rescue failure on an
      // intent-only or record-less dir), so that `prepare()` refuses a relaunch
      // on `wedged`.
      const base = record ?? {
        schema: RECORD_SCHEMA, stage: 'mounted' as const, instanceId: report.instanceId, ccBootId: '', rundir,
        root: path.join(rundir, 'root'), mirror: path.join(rundir, 'mirror'), fusectl: path.join(rundir, 'fusectl'),
        nsMntId: '', bootstrapPid: 0, bootstrapStart: '', anchorPid: 0, anchorStart: '',
        daemonPid: 0, daemonStart: '', minor: '', spawnedAt: 0, mountedAt: 0,
      } satisfies FuseMountRecord;
      if (record || report.rescueFailed.length || PENDING_DIVERGED.has(rundir)) {
        await writeJsonAtomic(recordPath, {
          ...base, wedged: true, terminalState: report.terminalState,
          residualMounts: report.residualMounts, survivingPids: report.survivingPids, at: Date.now(),
        }).catch((e: Error) => notes.push(`the wedge record could not be written: ${e.message}`));
      }
    }
  } else {
    // ONE LAST LOOK for `mount.json`, immediately before the irreversible step:
    // step 7's check feeds the verdict, this one guards the delete itself,
    // across every await in between.
    if (!record && await readJson<FuseMountRecord>(recordPath)) {
      notes.push('mount.json appeared between the verdict and the delete; leaving it for the sweep');
      report.wedged = true;
    } else {
      try { await removeOwnedTree(rundir); report.removedRunDir = true; }
      catch (e) { notes.push(`could not reclaim ${rundir}: ${(e as Error).message}`); }
    }
  }
  return report;
}

// The pid whose /proc/<pid>/ns/mnt cc enters the namespace through. THE ANCHOR
// FIRST, and that order is required: the daemon and the worker turn
// non-dumpable as the mount comes up, and without CAP_SYS_PTRACE their ns/*
// cannot be opened (docs/components/fuse.md, "The namespace anchor"). They stay
// as fallbacks for hosts that have it, and for a record whose anchor died early.
async function pickNsPid(driver: MountDriver, record: FuseMountRecord | null): Promise<number | null> {
  if (!record) return null;
  if (await stillOurs(driver, record.anchorPid, record.anchorStart)) return record.anchorPid;
  if (await stillOurs(driver, record.daemonPid, record.daemonStart)) return record.daemonPid;
  if (await stillOurs(driver, record.bootstrapPid, record.bootstrapStart)) return record.bootstrapPid;
  return null;
}

// ── the per-instance handle ─────────────────────────────────────────────────
// Returned instead of a report when teardown has already run for THIS
// lifecycle. Distinguishable on purpose: a caller that cannot tell "already
// torn down" from "there was nothing to do" cannot tell a no-op from a leak.
export interface AlreadyTornDown { alreadyTornDown: true }

export class FuseSession {
  readonly plan: FusePlan;
  readonly #ccBootId: string;
  readonly #driver: MountDriver;
  readonly #scan: RawScan | undefined;
  readonly #sinks: Sinks;
  readonly #deadlines: Deadlines;
  #tornDown = false;
  record: FuseMountRecord | null = null;
  // Resolved by launch() before prepare(), because the compile is async and
  // spawn() is not.
  unionBinary: string | null = null;
  // THE CONTROL SERVER, owned here and not by `runTeardown`, which the boot
  // sweep also runs over a rundir whose process no longer exists. It listens
  // before the daemon starts and closes before teardown signals anything.
  #control: ControlServer | null = null;
  readonly #source: RemoteSource;
  // Called once after each real (not latched) teardown, outside the run dir's lock.
  readonly #afterTeardown: (() => void) | undefined;

  // `source` IS REQUIRED: a default would silently mount a local directory as
  // the remote, where every read succeeds and is about the wrong machine.
  constructor(opts: { plan: FusePlan; ccBootId: string; driver?: MountDriver; scan?: RawScan; deadlines?: Partial<Deadlines>; source: RemoteSource; afterTeardown?: () => void } & Sinks) {
    this.plan = opts.plan;
    this.#ccBootId = opts.ccBootId;
    this.#driver = opts.driver ?? realMountDriver;
    this.#scan = opts.scan;
    this.#sinks = { emit: opts.emit, log: opts.log };
    this.#deadlines = { ...DEFAULT_DEADLINES, ...opts.deadlines };
    this.#source = opts.source;
    this.#afterTeardown = opts.afterTeardown;
  }

  get ccBootId(): string { return this.#ccBootId; }

  // The live control server, or null once torn down.
  get controlServer(): ControlServer | null { return this.#control; }

  // A getter, so that reading it before the union binary is resolved fails
  // loudly instead of spawning an unwrapped CLI, which would run the worker
  // on the orchestrator's own root filesystem.
  get wrap(): LaunchWrap {
    const unionBinary = this.unionBinary;
    if (!unionBinary) throw new Error('cc: FuseSession.wrap read before the union binary was resolved');
    return (spec) => {
      const w = wrapLaunch(spec, {
        plan: this.plan, unionBinary, ccBootId: this.#ccBootId, spawnedAt: Date.now(),
      });
      // Written synchronously, because `LaunchWrap` is called inline immediately
      // before `spawn`. bootstrap.sh checks the owner and mode of both files and
      // of `<rundir>` before it sources them as root. `env.worker.sh` is cc's
      // whole environment: bootstrap.sh unlinks it, and after an external
      // SIGKILL only `runTeardown`'s reclaim of `<rundir>` does.
      for (const f of w.files) {
        writeFileSync(f.path, f.content, { mode: 0o600 });
        // `mode` applies only where the file is CREATED, and a relaunch into the
        // same run directory is ordinary (see #prepare).
        chmodSync(f.path, 0o600);
      }
      return w.spec;
    };
  }

  // Everything cc owns under the run directory is created BEFORE the spawn, so
  // that it is cc-owned and teardown can reclaim the tree without sudo (`wrap`
  // writes the two environment files, inside the chain `#prepare` makes).
  //
  // MUTUAL EXCLUSION BETWEEN prepare() AND teardown(). SessionTransition refuses
  // no kill and the instance is in `byId` before `launch()` runs, so `kill()`
  // can reach `teardown()` mid-`prepare()`. A teardown that latches during the
  // `await ControlServer.listen()` lets prepare() assign `#control` afterwards,
  // and the final teardown then early-returns on the latch: `runTeardown` never
  // runs, and the mount, the root daemon and the run directory survive to the
  // next boot sweep. A generation stamp would not stop the two halves
  // interleaving.
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return fuseRunDirLock.run(this.plan.rundir, fn);
  }

  prepare(): Promise<void> {
    return this.#exclusive(() => this.#prepare());
  }

  async #prepare(): Promise<void> {
    const p = this.plan;
    // A RELAUNCH INTO THE SAME RUN DIRECTORY IS ORDINARY (rewind and prune call
    // launch() again on the same Instance). So reset the teardown latch and the
    // previous record below: else the SECOND kill() is a silent no-op that
    // leaves a root daemon and a private mount, and awaitHandshake returns the
    // old record.
    const stale = await readJson<FuseMountRecord>(p.recordPath);
    if (stale?.wedged) {
      // Mounting a second session over the handle to a wedged first one loses
      // that handle. Fail loudly instead; the run directory is the operator's
      // (and the next boot sweep's) evidence.
      throw httpError(500, `FUSE_PREVIOUS_TEARDOWN_WEDGED: ${p.rundir} still records an unfinished teardown (${stale.terminalState ?? 'wedged'}); refusing to reuse it`, { code: 'FUSE_PREVIOUS_TEARDOWN_WEDGED' });
    }
    // OWNERSHIP, NOT EXISTENCE: a relaunch lands in this same directory, so a
    // bare EEXIST refusal would break it. The whole uuid in the directory name
    // already rules out a collision; this guards a change to that shape.
    const owner = await readJson<FuseIntent>(p.intentPath);
    if (owner && owner.instanceId !== p.instanceId) {
      throw httpError(500, `FUSE_RUN_DIR_FOREIGN: ${p.rundir} belongs to instance ${owner.instanceId}, not to ${p.instanceId}; reusing it would give the two sessions ONE control socket, mirror and record set, and this launch would destroy the other's mount record`, { code: 'FUSE_RUN_DIR_FOREIGN' });
    }
    // SECURE THE PREVIOUS LIFECYCLE'S DIVERGED BYTES BEFORE ANYTHING TOUCHES THE
    // MIRROR: never discard the list or the pending entry unrescued. A relaunch
    // can reach here beside a non-wedged `mount.json` (a failed wedge write), or
    // with the paths only in memory. Once copied, drop the list, or a later
    // teardown can rescue the paths again and report them as not landed. If the
    // copy fails, REFUSE with the record, the pending entry and the mirror
    // intact.
    const pending = PENDING_DIVERGED.get(p.rundir);
    if (pending || await fsp.lstat(p.divergedRecordPath).then(() => true, () => false)) {
      const r = await rescueDiverged({ rundir: p.rundir, dest: p.recoveredDir, extraPaths: [...(pending ?? [])] });
      if (r.failed.length) {
        // An UNREADABLE `diverged.json` lands here too (it is reported as a failed
        // entry) and blocks every relaunch of this dir until an operator copies
        // the mirror's files out by hand and deletes the record: cc cannot tell
        // which paths it listed, so it never guesses.
        throw httpError(500, `FUSE_PREVIOUS_TEARDOWN_WEDGED: ${p.rundir} still holds diverged bytes that could not be copied out (${r.failed.map(x => `${x.path}: ${x.error}`).join(', ')}); refusing to reuse it`, { code: 'FUSE_PREVIOUS_TEARDOWN_WEDGED' });
      }
      if (r.rescued.length) {
        try { (this.#sinks.log ?? console).warn(`cc-fuse rescue: ${r.rescued.length} diverged file(s) from the previous lifecycle of ${p.rundir} were copied to ${r.dir}: ${r.rescued.map(x => `${x.path} → ${x.at}`).join(', ')}`); } catch { /* the log is not a reason to fail a launch */ }
      }
      PENDING_DIVERGED.delete(p.rundir);
      await fsp.rm(p.divergedRecordPath, { force: true });
    }
    // LIVE FROM HERE: past both refusals this session owns the directory, and
    // the runtime sweep must never reclaim it. Released by `#teardown`.
    ACTIVE.add(p.rundir);
    await fsp.rm(p.recordPath, { force: true }).catch(() => {});
    this.record = null;
    this.#tornDown = false;
    // 0700 ON THE WHOLE CHAIN (`fuseStoreChain`, plan.ts, says why every level
    // matters), because bootstrap.sh sources the environment files here as root.
    // `chmod` and not just `mode:`, which applies only where a directory is
    // CREATED.
    for (const d of [...fuseStoreChain(), p.rundir]) {
      await fsp.mkdir(d, { recursive: true, mode: 0o700 });
      await fsp.chmod(d, 0o700);
    }
    await fsp.mkdir(p.root, { recursive: true });
    await fsp.mkdir(p.mirror, { recursive: true });
    await fsp.mkdir(p.fusectl, { recursive: true });
    await fsp.writeFile(p.pinsPath, p.pinsText);
    await fsp.writeFile(p.daemonLog, '');
    await fsp.writeFile(p.eventLog, '');
    // Created EMPTY here for the same reason the other two are: the daemon runs
    // as root and appends, so a file cc did not create first would be
    // root-owned and teardown could not reclaim the tree without sudo.
    if (p.tracePath) await fsp.writeFile(p.tracePath, '');
    // THE EPOCH PAGE, cc-owned and 0600 for the same reason, and FRESH per
    // lifecycle: the daemon maps whatever is here when it starts, and the
    // control server below writes the counter through it.
    await fsp.rm(p.epochPath, { force: true });
    await fsp.writeFile(p.epochPath, Buffer.alloc(EPOCH_PAGE_BYTES), { mode: 0o600 });
    // LISTENING BEFORE THE SPAWN: the daemon refuses to mount if it cannot
    // connect. Close a previous lifecycle's server first: it shares the socket
    // path, and would leak.
    await this.#control?.close().catch(() => {});
    this.#control = await ControlServer.listen({
      socketPath: p.controlSock,
      mirror: p.mirror,
      source: this.#source,
      // THE SAME ARRAY the pins file was rendered from — criterion 15 reaches
      // the control server too, or cc would materialise paths the daemon
      // refuses and the two would disagree about what the session may see.
      tiers: p.tiers,
      divergedRecord: p.divergedRecordPath,
      recoveredDir: p.recoveredDir,
      epochPage: p.epochPath,
      log: (line) => this.#sinks.log?.warn(line),
    });
    const intent: FuseIntent = {
      schema: RECORD_SCHEMA,
      instanceId: p.instanceId,
      ccBootId: this.#ccBootId,
      rundir: p.rundir,
      root: p.root,
      mirror: p.mirror,
      fusectl: p.fusectl,
      spawnedAt: Date.now(),
    };
    await writeJsonAtomic(p.intentPath, intent);
  }

  // The bootstrap's handshake. Absence past the deadline WITH a live process is
  // a refusal; absence with a dead one lets the caller surface the captured
  // stderr, which is where the bootstrap's own named refusal lands.
  async awaitHandshake(isAlive: () => boolean): Promise<FuseMountRecord | null> {
    const deadline = this.#driver.now() + this.#deadlines.handshakeMs;
    for (;;) {
      // `stage: 'mounted'` and not merely "the file exists": the record is
      // written from the moment the bootstrap has a pid to name (step 2a), so
      // its presence says processes exist, not that the union is up.
      const rec = await readJson<FuseMountRecord>(this.plan.recordPath);
      if (rec?.stage === 'mounted') { this.record = rec; return rec; }
      // Kept even when incomplete, so a caller that has to tear the failed
      // launch down has the pids the bootstrap already recorded.
      if (rec) this.record = rec;
      if (!isAlive()) return null;
      if (this.#driver.now() >= deadline) return null;
      await this.#driver.sleep(this.#deadlines.pollMs);
    }
  }

  // Idempotent: the crash path (_handleExit) and the commanded path (kill())
  // both reach it, and on a normal kill_instance both fire.
  teardown(closeStdin?: () => void): Promise<TeardownReport | AlreadyTornDown> {
    const run = this.#exclusive(() => this.#teardown(closeStdin));
    // AFTER THE LOCK IS RELEASED (the run settled), so the runtime sweep this
    // starts can take the same run directory's key. Not on a latched repeat.
    void run.then((r) => { if (!('alreadyTornDown' in r)) this.#afterTeardown?.(); }, () => {});
    return run;
  }

  async #teardown(closeStdin?: () => void): Promise<TeardownReport | AlreadyTornDown> {
    // CLOSED FIRST: closing turns each daemon call blocked on a reply
    // into -EIO instead of leaving it until its receive timeout, so the
    // worker's threads leave FUSE and can be signalled. And outside the latch,
    // which only stops the state machine running twice: defence in depth, since
    // with `#exclusive` a latched teardown holds no live server.
    const ctl = this.#control;
    await ctl?.close().catch(() => {});
    this.#control = null;
    if (this.#tornDown) return { alreadyTornDown: true };
    // Read AFTER close(), whose drain lets in-flight DIRTYs record their faults.
    const divergedPaths = ctl?.divergedPaths() ?? [];
    this.#tornDown = true;
    try {
      return await runTeardown({
        rundir: this.plan.rundir,
        driver: this.#driver,
        scan: this.#scan,
        deadlines: this.#deadlines,
        closeStdin,
        divergedPaths,
        ...this.#sinks,
      });
    } finally { ACTIVE.delete(this.plan.rundir); }
  }
}
