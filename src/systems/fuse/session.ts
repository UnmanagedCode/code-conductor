// One session's mount record and THE teardown state machine.
//
// There is exactly one implementation of teardown, it is here, and it is the
// same code the boot sweep and the runtime sweep (sweep.ts) run. `bootstrap.sh`
// owns none of it: it execs into `claude` and ceases to exist as a supervisor,
// and a shell trap cannot survive SIGKILL, so a copy there would be a second,
// weaker one.
//
// TWO RECORDS, both atomic tmp+rename:
//   intent.json  written by cc BEFORE spawn — what makes a crash between spawn
//                and the handshake recoverable BY NAME rather than by search.
//   mount.json   written by the bootstrap while the mount exists, carrying the
//                daemon pid, the bootstrap (== worker) pid, both starttimes,
//                and the connection minor captured from mountinfo AT MOUNT TIME.
//
// WHY `wait(2)` IS NEVER CALLED, so it is not optimised back in: it blocks on
// the whole thread group, a thread stuck in FUSE I/O never leaves the kernel,
// and an orphan reparented to pid 1 cannot be waited on at all (ECHILD) — which
// is the shape a production supervisor is actually in. cc is
// never the daemon's parent in any case: the daemon is started by the bootstrap
// and reparents to pid 1 when the bootstrap's pid execs on. So `REAPED` is not
// a state cc can produce, and a single-threaded zombie is reported as
// ZOMBIE-ORPHAN rather than reaped.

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

// DIVERGED PATHS KNOWN ONLY IN MEMORY, per run dir: filled when a teardown learned
// of them from the live control server but could not make them durable (the
// `diverged.json` write failed) and has not yet rescued their bytes. A later
// teardown of the same dir in this process — the boot or runtime sweep — unions
// them in, so a kept dir is never reclaimed with an empty record. Cleared when
// the durable write or the rescue succeeds. Lost with the process: a crash while
// every durable write has failed is the one remaining way to lose the bytes.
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
  // fusectl entries with no record of ours. REPORTED, NEVER ACTED ON: stale
  // minors free nothing, survive abort and are inert, so a count of fusectl
  // entries is not a count of live daemons.
  strayConnections: number;
  wedged: boolean;
  // Diverged files whose bytes were copied out of the mirror before the reclaim,
  // and those whose copy FAILED (a failure keeps the run dir as a wedge).
  rescued: { path: string; at: string }[];
  rescueFailed: { path: string; error: string }[];
  removedRunDir: boolean;
  // THE DAEMON'S POLICY EVENTS, harvested from `<rundir>/events.log`
  // IMMEDIATELY BEFORE the run directory is reclaimed — the reclaim is what used
  // to destroy the only record of a fail-closed path. One entry per DISTINCT
  // PATH, in the order the daemon first wrote it — narrower than the harvested
  // ROWS, which are keyed `(path, reason, tgid)` because two callers can reach
  // one path, with two reasons or with the same one. This is a path list and its one consumer (the boot
  // sweep) asks only whether it is empty.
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
// by tests/fuse-union-policy.test.mjs's field round trip, rather than each
// against its own transcription of the format.
//
// LEFT TO RIGHT, TOKEN BY TOKEN, AND THE DIRECTION IS LOAD-BEARING. Detecting
// the `\!truncated` marker with a right-to-left `endsWith` is FORGEABLE: a field
// whose raw bytes end with a literal `\` followed by `!truncated` encodes to
// `…\\!truncated`, whose last eleven characters spell the marker — so the
// decoder dropped ten content bytes and reported a COMPLETE read as truncated.
//
// The escaper's guarantee is narrower than "the bytes `\!` never appear", and
// reading it as the wider claim is what produced that defect. What it really
// guarantees: every `\`-initial token `policy_escape` emits is `\\`, `\t`, `\n`,
// `\r`, `\0` or `\xHH` — second character always one of `\tnr0x`, never `!` —
// and it never writes a PARTIAL token (its capacity check runs before the
// copy). So its output is a complete token sequence, the marker is appended at
// a token boundary, and `\` is followed by `!` at an ESCAPE-ALIGNED position
// exactly where a marker was appended and nowhere else. A scan that tracks
// alignment can use that; one that scans from the right cannot see it.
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
// so the evidence outlives the run directory.
//
// `<iso8601>\t<instanceId>\t<kind>\t<op>\t<path>\t<pid>\t<tgid>\t<comm>\t<cmdline>
//  \t<suggested list>\t<suggested entry>` — the session row's own columns, in
// the daemon's own ESCAPED spelling, plus the two provenance columns in front
// and the two suggestion columns behind.
//
// THE LAST TWO COLUMNS ARE FOR `deny`/`unpinned-fail-closed` ROWS ONLY, and the
// scoping is not cosmetic: a pin does not fix an `unmarked-host-served` row —
// that path already came from the host — so suggesting one would send the reader
// to change the wrong thing.
//
// DEDUPED ON `(path, reason, tgid)`, THE DAEMON'S OWN KEY, AND NOT ON THE PATH.
// THE PATH-KEYED VERSION WAS A REAL DEFECT and the reason is worth keeping: the
// daemon writes two rows for one path whenever two CALLERS reach it, which
// happens routinely — `/var` carries `deny`/`unpinned-fail-closed` from the
// marked CLI and `served`/`unmarked-host-served` from an unmarked one, observed
// in real gate runs. A path key kept whichever row was written FIRST, so when
// the `served` row won, the `deny` row was dropped and the store carried NO PIN
// SUGGESTION for a path the CLI's own denial had asked for. Nothing said so; the
// row simply was not there — which defeats the one thing this log is for.
//
// This departs from "one row per distinct path" deliberately. Matching the
// daemon's key is also what makes the two artifacts comparable at all — so this
// key carries the TGID exactly as the daemon's does, and the two must change
// together or they silently stop agreeing about what one row is.
//
// BEST-EFFORT THROUGHOUT. `runTeardown` never rejects, and a store the harvest
// cannot write is not a reason to abandon a mount.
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
//
// THE `kind` TEST IS REDUNDANT AND KEPT ANYWAY, said so that nobody credits it
// with coverage it cannot have: every reason maps to exactly one kind
// (source-derived and set-compared in both directions by
// tests/fuse-union-policy.test.mjs), so `unpinned-fail-closed` is always
// `deny` and no input the daemon can produce distinguishes dropping it. It is
// a LOCAL contract — this function's precondition is legible without reaching
// across files for that invariant — and the REASON test is the one a fixture
// kills.
function pinSuggestionFor(row: PolicyEventRow): { list: string; entry: string; note: string } | null {
  if (row.kind !== 'deny' || row.reason !== 'unpinned-fail-closed') return null;
  const s = suggestPin(row.path);
  // `note` RIDES THROUGH UNTOUCHED. `suggestPin` has two arms that answer
  // `list: null` with DIFFERENT advice — a bin-directory path is the marked
  // CLI's and no array owns it; anything else could belong in either array —
  // and a caller that kept only the name has nothing left to tell them apart.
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
    // THE DAEMON'S OWN ESCAPED SPELLING, verbatim: the store is the session file
    // plus two prefix columns and two suffix ones, so a path or an argv carrying
    // a tab cannot split a store line either.
    return [at, instanceId, r.kind, r.op, r.pathRaw, r.pid, r.tgid,
      r.comm.raw, r.cmdline.raw, s?.list ?? '', s?.entry ?? ''].join('\t');
  }).join('\n') + '\n';
  const notes: string[] = [];
  const { maxBytes, refused } = fuseEventStoreMaxBytes();
  if (refused) notes.push(refused);
  // Rotation happens before this append, so this session's rows are always in
  // `fuseEventStore()` — the file `describePolicyEvents` names.
  // AS BYTES. `body` holds latin1 code units, and a string append would re-encode
  // every one past 0x7f as two UTF-8 bytes — undoing the byte fidelity the raw
  // columns exist for.
  try {
    await appendRotating(store, Buffer.from(body, 'latin1'), { maxBytes, previous: fuseEventStoreRotated() });
  } catch (e) { notes.push(`the event store could not be written: ${(e as Error).message}`); }
  return { rows, notes };
}

// CAPPED, NEVER COUNTED, and the cap is the whole shape of the sentence: a bare
// count names nothing a maintainer can act on — the rows under one
// `unpinned-fail-closed: 60` can be ONE missing library, sixty times. So: up to
// 20 ROWS per kind inline, then how many more and where
// the full list is.
//
// ROWS AND NOT PATHS, since the harvest key gained the reason: a path carrying
// two deny reasons occupies two of the twenty. That is the right unit anyway —
// the cap exists to bound the OUTPUT, and rows are what the output is made of.
const EVENT_LINE_CAP = 20;

// A ROW'S STRINGS ARE BYTES (see `parsePolicyEvents`), and this is the only
// place they are read by a human — so this is where they become text. Applied
// per field rather than to the assembled sentence: `storePath` is an ordinary
// JS string that may hold characters past U+00FF, and reinterpreting the whole
// sentence would corrupt it.
const asText = (s: string): string => Buffer.from(s, 'latin1').toString('utf8');

export function describePolicyEvents(rows: readonly PolicyEventRow[], storePath = fuseEventStore()): string | null {
  if (rows.length === 0) return null;
  const denials = rows.filter(r => r.kind === 'deny');
  const parts: string[] = [];
  if (denials.length) {
    const shown = denials.slice(0, EVENT_LINE_CAP);
    const more = denials.length - shown.length;
    // WHO ASKED, ON THE DENIAL LINE — the whole of what this line is for.
    // `comm[pid]` and not the cmdline: an argv is unbounded, the
    // 20-row cap exists to bound this sentence, and the full argv is one `grep`
    // away in the store file the sentence already names. A recorded absence
    // prints its STATUS (`gone[41231]`), never a plausible-looking name.
    parts.push('the daemon refused: '
      + shown.map(r => `${asText(r.path)} (${asText(r.comm.value ?? r.comm.status)}[${r.pid}])`).join(', ')
      + (more > 0 ? ` (+${more} more; full list at ${storePath})` : ''));
    // THE REPAIR, GROUPED BY THE ADVICE AND NOT BY THE ARRAY NAME, because two
    // of `suggestPin`'s arms answer `list: null` and they do not say the same
    // thing: a bin-directory path is the MARKED CLI's and no array owns it,
    // while anything else could belong in either. Keyed on the name alone they
    // merged, and one arm's sentence was printed for both.
    //
    // AND THE `null` ARM'S SENTENCE IS `suggestPin`'S OWN `note`, VERBATIM —
    // never a copy of it here. A second spelling of that advice is a second
    // source of truth for a mapping whose whole value is naming the one real
    // one, and it is exactly what drifted. The NAMED-list sentence is built
    // from `list` rather than copied, so it cannot drift the same way.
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
    // The directory name, which IS the whole instance id (plan.ts's
    // `fuseRunDirName`). It is only ever the FALLBACK: step 0 below replaces it
    // with the id read from intent.json/mount.json whenever either is
    // readable, and it survives only for a run directory that has neither —
    // where it is now exact rather than a lossy prefix.
    instanceId: path.basename(rundir),
    source: 'NO-RECORD',
    workerPid: null, workerStopped: false, daemonPid: null, anchorPid: null, survivingPids: [],
    namespaceMembers: [], enumerated: false, markerReclaimed: [],
    terminalState: 'NO-PID',
    unmounted: [], lazyUnmounted: [],
    abort: 'skipped', minor: null,
    residualMounts: [], strayConnections: 0,
    wedged: false, removedRunDir: false, eventPaths: [], notes, rescued: [], rescueFailed: [],
  };

  // THE MACHINE NEVER REJECTS. Every step below is bounded and has a failure
  // branch, but an UNEXPECTED throw — a malformed record reaching execFile, a
  // driver that raises — would otherwise reject the whole call, and both
  // callers swallow that (`kill()` catches, `_handleExit` fires it with
  // `void`). The daemon, the mounts and the record would all survive with no
  // wedge report at all. So a throw is caught here and converted into the
  // loudest verdict the machine has.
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

  // ── 0b. SCHEMA VALIDATION of the two fields that reach a root-executed
  //        command line. This is about ROBUSTNESS, not a threat model — the
  //        epic already accepts the chroot is not a security boundary here.
  //        What is unacceptable is the no-adversary variant: a malformed record
  //        makes `execFile` throw mid-state-machine, `runTeardown` rejects, the
  //        kill path swallows it, and the daemon, the mounts and the record all
  //        survive WITH NO WEDGE REPORT. A schema-violating record is a
  //        reported wedge, never a mid-machine throw.
  //
  //        `fusectl` and `root` by EXACT equality with the paths cc itself
  //        chose, not by prefix; `minor` digits only, on top of the ownership
  //        check the abort makes.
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

  // ── 1. stop the worker: bounded, and NON-BLOCKING. A worker wedged in `D`
  //       on the mount cannot be signalled at all until the connection is
  //       aborted (step 3) — abort is the universal solvent — so failing here
  //       must not stop the machine.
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

  // ── 1b. THE INTENT-ONLY PATH. No mount.json means one of two things, and
  //        BOTH have processes behind them: the bootstrap died after starting
  //        the anchor or the daemon, or it is still mid-handshake — which is
  //        reachable in production every time `_awaitFuseMount` times out and
  //        tears the launch down. Without the marker scan this path would
  //        signal nobody and then delete the run directory, destroying the
  //        only handle on whatever was running.
  //
  //        The handle that survives having no record is the marker the
  //        bootstrap's own `execve` put in the environment of everything it
  //        started — including the BOOTSTRAP ITSELF, which is what stops a
  //        mid-handshake write rather than racing it.
  if (!record) {
    const scanned = await scanProcesses({ withEnviron: true }, input.scan);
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
    // KEPT, not discarded, and RE-VERIFIED rather than trusted. Step 7 re-scans
    // when there IS a record; on this path it has nothing to compare against,
    // so a substituted empty row set would make `members` vacuous exactly where
    // the marker reclaim is the only thing that acted. A marker process that
    // SURVIVED its SIGKILL (`killed: false` — the shape of a bootstrap wedged
    // in `D` inside a hung mount syscall, which SIGKILL cannot touch) would
    // leave no trace in the verdict at all, and the machine would delete the
    // run directory over it.
    //
    // The rows are filtered by a fresh liveness check rather than by the
    // reclaim's return value, so the verdict rests on an observation. One
    // /proc/<pid>/stat read each, against a scan already paid for.
    for (const row of scanned.rows) {
      if (await stillOurs(driver, row.pid, row.starttime)) intentRows.push(row);
    }
  }

  // The namespace is reachable through whichever recorded pid is still alive;
  // if none is, its mounts are reached through any surviving MEMBER instead
  // (step 7), and if there is no member either the namespace is gone.
  const nsPid = await pickNsPid(driver, record);
  if (record && nsPid === null) notes.push('no recorded pid is alive — the mount namespace is reachable only through an unrecorded member, if any');

  const unmount = async (pid: number, mp: string): Promise<void> => {
    if (await driver.umountIn(pid, mp, { lazy: false })) { report.unmounted.push(mp); return; }
    if (await driver.umountIn(pid, mp, { lazy: true })) { report.unmounted.push(mp); report.lazyUnmounted.push(mp); return; }
    notes.push(`could not unmount ${mp}, even lazily`);
  };

  // ── 2. unmount DEEPEST-FIRST, every mount but two BEFORE the abort, so no
  //       path lookup crosses an aborted connection. Two are held back for
  //       step 3: the fusectl mount, because the abort is written through it,
  //       and the UNION ROOT, because its attachment on the recorded minor is
  //       the only proof that minor is still this session's.
  if (record && nsPid !== null) {
    const rec = record;
    const mounts = (await driver.readMounts(nsPid)) ?? [];
    const targets = mounts.filter(mp => under(mp, rundir)
      && !(fusectlOk && mp === rec.fusectl) && !(rootOk && mp === rec.root))
      .sort((a, b) => b.length - a.length);
    for (const mp of targets) await unmount(nsPid, mp);
  }

  // ── 3. abort the FUSE connection BY THE MINOR CAPTURED AT MOUNT TIME, and
  //       ONLY WHILE OWNERSHIP IS PROVEN, then unmount the root.
  //
  //       A fusectl listing is never proof: fusectl is one global superblock
  //       and lists every connection on the host. Unmounting the union root
  //       destroys this session's superblock and frees its anon minor, which
  //       the kernel hands out lowest-free — so the next FUSE mount anywhere,
  //       typically another session's bootstrap, gets the same number. An
  //       abort issued after the root's unmount kills that session. While the
  //       root is attached on the minor, the superblock is alive and the minor
  //       is ours; the driver checks that in the same root shell as the write.
  //
  //       Aborting BEFORE the root's unmount keeps the abort the solvent for a
  //       busy root that only a lazy unmount detaches. The aborted daemon sees
  //       POLLERR on its device and skips its own unmount, so step 4 still
  //       finds it to stop.
  const nsPid3 = await pickNsPid(driver, record);
  if (record && nsPid3 !== null && fusectlOk) {
    const rec = record;
    const conns = await driver.listConnections(nsPid3, rec.fusectl);
    report.strayConnections = conns.filter(c => c !== rec.minor).length;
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
  if (record && nsPid3 !== null && rootOk && ((await driver.readMounts(nsPid3)) ?? []).includes(record.root)) {
    await unmount(nsPid3, record.root);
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

  // The fusectl mount, held back for step 3, goes last.
  const nsPid5 = await pickNsPid(driver, record);
  if (record && nsPid5 !== null && fusectlOk) {
    const mounts = (await driver.readMounts(nsPid5)) ?? [];
    if (mounts.includes(record.fusectl)) {
      if (await driver.umountIn(nsPid5, record.fusectl, { lazy: false })) report.unmounted.push(record.fusectl);
      else if (await driver.umountIn(nsPid5, record.fusectl, { lazy: true })) { report.unmounted.push(record.fusectl); report.lazyUnmounted.push(record.fusectl); }
    }
  }

  // ── 6. the anchor goes LAST. It is the only thing still holding the mount
  //       namespace open, and a namespace whose last process has gone takes
  //       every mount in it with it — which is the second, independent
  //       guarantee behind step 2: a mount cc could not unmount still cannot
  //       survive this.
  if (record && await stillOurs(driver, record.anchorPid, record.anchorStart)) {
    await driver.signal(record.anchorPid, 'SIGKILL', { privileged: true });
    await waitGone(driver, record.anchorPid, record.anchorStart, d.workerKillMs, d.pollMs);
    if (await stillOurs(driver, record.anchorPid, record.anchorStart)) {
      notes.push(`namespace anchor pid ${record.anchorPid} survived SIGKILL — the mount namespace is still open`);
    }
  }

  // ── 7. CONFIRM DEATH, POSITIVELY, and assert clean in BOTH tables.
  //       /proc/1/mounts is the one that says whether anything escaped the
  //       private namespace at all.
  //
  //       THE RECORD IS THE LAST THING DESTROYED, AND ONLY ONCE EVERY PID IT
  //       NAMES IS CONFIRMED GONE BY A POSITIVE CHECK — never by having issued a
  //       signal. cc's teardown and its boot sweep both iterate RECORDS, so a
  //       record deleted while a process it names is alive makes that process
  //       permanently unreclaimable by name. Measured as a real leak: a root
  //       `sleep infinity` holding a live private mount namespace, orphaned to
  //       pid 1, with its run directory already removed. Neither half of the
  //       old leak check could see it — its namespace is private so it can
  //       never appear in /proc/1/mounts, and its record was gone so it was in
  //       no recorded set to re-verify.
  //
  //       AND IT IS TAKEN FROM NAMESPACE MEMBERSHIP, NOT FROM THE RECORDED PID
  //       SET. The recorded set is what the bootstrap wrote down; the namespace
  //       is what is actually there, and the two differ in the ordinary case —
  //       Bash is a real subprocess family and there is deliberately no
  //       process-group kill on this path, so a live worker child holds mounts
  //       open while naming nothing cc recorded. Anything cc cannot enumerate
  //       is a wedge, not a pass.
  const scanned = record ? await scanProcesses({ withEnviron: true }, input.scan) : { ok: report.enumerated, rows: intentRows };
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
    // Belt and braces behind the members fix above: a reclaim that reports it
    // did not kill is a wedge whatever the enumeration then says.
    //
    // Today this is redundant — every row the intent path scans is re-verified
    // for liveness, so `members` fires on every state this fires on. THAT
    // EQUIVALENCE IS CONTINGENT: it holds only because everything alive in the
    // intent window (the anchor, the bootstrap) is root-owned and dumpable, and
    // therefore scan-visible. Fork anything credential-changed from
    // bootstrap.sh before its first record write and this disjunct stops being
    // redundant and becomes the only cover.
    || report.markerReclaimed.some(r => !r.killed)
    || !report.enumerated
    || schemaViolation;

  } catch (e) {
    notes.push(`teardown threw and was contained: ${(e as Error).message}`);
    report.wedged = true;
    report.enumerated = false;
  }

  // ── 7a. MAKE THE DIVERGED SET DURABLE, on every branch, before anything can
  //        reclaim or keep the dir. The paths known from the live server (and
  //        from an earlier failed attempt) may be missing from `diverged.json`
  //        if its write failed; a best-effort rewrite means a KEPT dir carries
  //        the list whenever any write succeeds. If it cannot be written the
  //        paths stay in `PENDING_DIVERGED` for the next teardown of this dir.
  const known = new Set([...(input.divergedPaths ?? []), ...(PENDING_DIVERGED.get(rundir) ?? [])]);
  if (known.size && await fsp.stat(rundir).then(() => true, () => false)) {
    // ONLY A MISSING RECORD IS EMPTY. A present-but-unreadable one (corrupt,
    // wrong schema, EIO) lists paths this machine cannot read back, and a rewrite
    // with only `known` would destroy them: skip the write, park `known` in
    // memory, and let 7c's read failure keep the dir.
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

  // ── 7b. HARVEST THE EVIDENCE BEFORE THE RECLAIM DESTROYS IT.
  //
  //        `rm -rf <rundir>` below takes the event log with it, and that log is
  //        the ONLY record of a fail-closed path: refusals are not traced
  //        (`tr()` runs only after `route()` returns 0). So the harvest happens
  //        here, before step 8 branches — ONE insertion point covering both the
  //        clean and the wedged path, and covering a session lost to a crash
  //        too, because `sweepFuseSessions` reaches this same function at the
  //        next boot.
  //
  //        OUTSIDE THE try/catch ABOVE ON PURPOSE: the contained-throw path sets
  //        `wedged` and falls through to here, and a session whose teardown threw
  //        is exactly one whose events a maintainer wants.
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

  // ── 7c. RESCUE THE DIVERGED BYTES BEFORE THE RECLAIM DESTROYS THEM.
  //
  //        A path whose push failed lives ONLY in `<rundir>/mirror` (the refusal
  //        tells the worker its content is not lost), and `diverged.json` lists
  //        them. Reached by every teardown — the session's own, the boot sweep
  //        and the runtime sweep. ONLY ON THE CLEAN BRANCH: a wedged directory
  //        keeps its mirror anyway, and this copy is a precondition of the
  //        irreversible delete below, nothing more. A copy that FAILS makes the
  //        verdict a wedge — deleting would destroy the only copy.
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
    // Both surfaces on purpose: the event stream is what an operator watching
    // this session is already looking at, and console.warn survives the
    // session's death and lands in the orchestrator log.
    // BOTH surfaces are guarded, and the second one is not politeness: the
    // machine's contract is that it never rejects, and a custom logger that
    // throws here would reject it AFTER the verdict was computed — which is
    // precisely the class of "a comment asserting an invariant the code does
    // not hold" that has cost this ticket the most.
    try { input.emit?.({ kind: 'system', subtype: 'stderr', data: { line } }); } catch { /* the session may already be gone */ }
    try { (input.log ?? console).warn(line); } catch { /* the operator log is not a reason to fail a teardown */ }
    // The existence check is an optimisation, not the guarantee: writeJsonAtomic
    // does not create the parent, so a concurrent clean pass's `rm -rf`
    // landing between the two simply makes the write ENOENT rather than
    // resurrecting the directory. The window is closed by the mechanism, not
    // narrowed by the check.
    if (await fsp.stat(rundir).then(() => true, () => false)) {
      // A MINIMAL RECORD when none is readable (a rescue failure on an
      // intent-only or record-less dir): `prepare()` refuses a relaunch on
      // `wedged`, and without this it would reuse the dir and truncate the kept
      // mirror.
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
    // Reached only when the namespace enumeration RAN and came back empty, no
    // recorded pid survives, no mount is left at any vantage point, and no
    // record appeared mid-teardown. That is the whole precondition for
    // destroying the only handle cc has on this session.
    // ONE LAST LOOK, immediately before the irreversible step. The check at the
    // top of step 7 feeds the verdict; this one guards the delete itself, so
    // that any await point a later edit inserts between them cannot reopen the
    // window. Cheap: one stat on a path already in the page cache.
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

// The pid whose /proc/<pid>/ns/mnt cc enters the namespace through.
//
// THE ANCHOR FIRST, and that ordering is a measured requirement rather than a
// preference: the daemon calls setfsuid per request and the worker is
// setpriv'd, so both are non-dumpable within milliseconds of the mount coming
// up, and opening a non-dumpable process's ns/* needs CAP_SYS_PTRACE, which is
// not in this container's bounding set even for uid 0 (bootstrap.sh step 2b).
// The other two are kept as fallbacks because they are correct wherever that
// capability IS available, and because a record from a run whose anchor died
// early still has somewhere to point.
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
  // THE CONTROL SERVER, owned here because its lifetime is exactly this
  // session's: it is listening before the daemon starts and closed before
  // teardown signals anything. `runTeardown` cannot own it — it is a free
  // function the boot sweep also runs, over a rundir belonging to a process
  // that no longer exists.
  #control: ControlServer | null = null;
  readonly #source: RemoteSource;
  // Called once after each real (not latched) teardown, outside the run dir's lock.
  readonly #afterTeardown: (() => void) | undefined;

  // `source` IS REQUIRED, and that is the point: a default would silently mount
  // a local directory as the remote — the worst outcome this file can produce,
  // because every read succeeds and every one of them is about the wrong
  // machine. A forgotten source fails to typecheck instead.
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

  // The live control server, or null once torn down. Exposed because the real
  // gate has to kill it MID-TURN to measure that a wedged cc becomes -EIO and a
  // recoverable teardown rather than an unkillable D state (R6) — there is no
  // other way to produce that state without killing cc itself.
  get controlServer(): ControlServer | null { return this.#control; }

  // The launcher seam's transform for THIS session. A getter rather than a
  // stored closure so a caller that reaches for it before the binary is
  // resolved fails loudly instead of spawning an unwrapped CLI — which would
  // run the worker on the orchestrator's own root filesystem.
  get wrap(): LaunchWrap {
    const unionBinary = this.unionBinary;
    if (!unionBinary) throw new Error('cc: FuseSession.wrap read before the union binary was resolved');
    return (spec) => {
      const w = wrapLaunch(spec, {
        plan: this.plan, unionBinary, ccBootId: this.#ccBootId, spawnedAt: Date.now(),
      });
      // THE ONE IMPURE STEP, AT THE SEAM THAT ALREADY OWNS THE RUN DIRECTORY.
      // `wrapLaunch` composes the bytes; this writes them, synchronously,
      // because `LaunchWrap` is called inline immediately before `spawn` and
      // both files must exist by then. They are cc-owned and 0600 — which is
      // what bootstrap.sh's step 0 checks, along with the mode and ownership of
      // `<rundir>` itself, before sourcing either as root.
      //
      // THEY DO NOT SHARE A LIFETIME. `env.plan.sh` is reclaimed with
      // `<rundir>` like every other file there; `env.worker.sh` is cc's whole
      // environment, so bootstrap.sh unlinks it as soon as its one reader is
      // done — at step 10, or from the EXIT trap that covers every `die` the
      // bootstrap can make between there and its first step. An external
      // SIGKILL runs no trap; `runTeardown`'s reclaim of `<rundir>` is what
      // covers that.
      for (const f of w.files) {
        writeFileSync(f.path, f.content, { mode: 0o600 });
        // `mode` applies only where the file is CREATED, and a relaunch into the
        // same run directory is ordinary (see #prepare).
        chmodSync(f.path, 0o600);
      }
      return w.spec;
    };
  }

  // Everything cc owns is created BEFORE the spawn, so that every file under
  // the run directory is cc-owned and teardown can reclaim the tree without
  // sudo — a root-created intermediate directory would need root to remove.
  // HERE for all of it but the two environment files, which the `wrap` closure
  // above writes inline because both are composed per launch — one out of the
  // launch spec, the other out of the plan plus that spawn's own timestamp.
  // This creates the 0700 chain they land in. It is also what makes a crash
  // before the handshake recoverable by name: the directory exists and
  // intent.json says whose it is.
  // MUTUAL EXCLUSION BETWEEN prepare() AND teardown(), and it is not a
  // tidy-up — the interleaving loses a whole mount.
  //
  // Nothing above serialises them: SessionTransition holds rewrites, forks, respawns and renewals and refuses no kill,
  // and the instance is in `byId` before `launch()` runs, so a `kill()` can
  // reach `teardown()` while `launch()` is inside `prepare()`. Interleaved, a
  // teardown that latches during the `await ControlServer.listen()` leaves
  // prepare() to assign `#control` afterwards — latched WITH A LIVE SERVER —
  // and the final teardown then early-returns on the latch, so `runTeardown`
  // never runs and the mount, the root daemon and the run directory survive to
  // the next boot sweep. A generation stamp would fix the latch and still let
  // the two halves interleave; excluding them is what makes the sequential
  // reasoning that the rest of this class relies on true.
  //
  // KEYED BY RUN DIRECTORY AND MODULE-WIDE (`fuseRunDirLock`), so the runtime
  // sweep excludes itself from prepare/teardown on the same directory too.
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return fuseRunDirLock.run(this.plan.rundir, fn);
  }

  prepare(): Promise<void> {
    return this.#exclusive(() => this.#prepare());
  }

  async #prepare(): Promise<void> {
    const p = this.plan;
    // A RELAUNCH INTO THE SAME RUN DIRECTORY IS ORDINARY: rewind and prune both
    // kill the subprocess and call launch() again on the same Instance, so this
    // runs once per lifecycle, not once per session.
    //
    // Two things have to be reset here: the teardown latch, without which the
    // SECOND kill() is a silent no-op — no unmounts, no abort, no signals, and
    // a root daemon plus a private mount surviving until the next orchestrator
    // restart — and the previous lifecycle's record, or awaitHandshake would
    // return it and cc would tear down a mount that no longer exists while the
    // new one runs.
    const stale = await readJson<FuseMountRecord>(p.recordPath);
    if (stale?.wedged) {
      // Mounting a second session over the handle to a wedged first one loses
      // that handle. Fail loudly instead; the run directory is the operator's
      // (and the next boot sweep's) evidence.
      throw httpError(500, `FUSE_PREVIOUS_TEARDOWN_WEDGED: ${p.rundir} still records an unfinished teardown (${stale.terminalState ?? 'wedged'}); refusing to reuse it`, { code: 'FUSE_PREVIOUS_TEARDOWN_WEDGED' });
    }
    // OWNERSHIP, NOT EXISTENCE — and the distinction is forced rather than
    // stylistic. `mkdir(p.root, {recursive:true})` below adopts a
    // pre-existing run directory silently, so two instances mapped to one name
    // would share a control socket, a mirror and a record set, and the `rm`
    // on the next line would destroy the LIVE session's mount record. A bare
    // EEXIST refusal is not available: the relaunch above is ordinary and
    // lands in this same directory with this same id.
    //
    // The whole uuid in the directory name (`fuseRunDirName`, plan.ts) already
    // makes a collision impossible; this turns any future change to that shape
    // from a silently shared socket into a named refusal.
    const owner = await readJson<FuseIntent>(p.intentPath);
    if (owner && owner.instanceId !== p.instanceId) {
      throw httpError(500, `FUSE_RUN_DIR_FOREIGN: ${p.rundir} belongs to instance ${owner.instanceId}, not to ${p.instanceId}; reusing it would give the two sessions ONE control socket, mirror and record set, and this launch would destroy the other's mount record`, { code: 'FUSE_RUN_DIR_FOREIGN' });
    }
    // THE PREVIOUS LIFECYCLE'S DIVERGED PATHS ARE SECURED BEFORE ANYTHING TOUCHES
    // THE MIRROR: the durable list and the process-level pending map are never
    // discarded unrescued (a relaunch can reach here beside a non-wedged
    // `mount.json` after a failed wedge write, or with the list only in memory).
    // Copy their bytes out, then drop the list so it is not rescued twice; if the
    // copy fails, REFUSE with the record, the pending entry and the mirror intact.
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
    // 0700, AND IT IS THE ENVIRONMENT FILES THAT MAKE IT MATTER. `env.plan.sh`
    // and `env.worker.sh` land here, and bootstrap.sh verifies each as root and
    // then sources it; a directory a group peer could write into turns that
    // window into a real TOCTOU rather than a moot one, because write access to
    // the directory is enough to rename cc's file aside and put another at its
    // path. A bare `mkdir` takes 0777 & ~umask, which on a host with umask 002
    // and a shared primary group is group-writable.
    //
    // THE WHOLE CHAIN, NOT THE LEAF, and `chmod` and not just `mode:`. `mode:`
    // applies only where a directory is CREATED, so any level a store that
    // predates this already has keeps whatever it was made with — and write
    // access at ANY of them is enough to rename this run directory aside and own
    // its replacement. `fuseStoreChain` is the list, because `ensureUnionBinary`
    // creates two of those levels on its own way to `bin/`.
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
    // LISTENING BEFORE THE SPAWN, because the daemon probes the socket before
    // it mounts and refuses if it cannot connect. A relaunch into the same run
    // directory closes the previous server first — the socket path is the same
    // file and two listeners on it is one listener plus a leak.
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
    // CLOSED FIRST, AND OUTSIDE THE LATCH.
    //
    // First, because every remote-tier op blocks on a reply: a daemon thread
    // mid-request would otherwise sit in the kernel until its receive timeout,
    // and dropping the connection turns each blocked call into -EIO at once,
    // which is what lets the worker's threads leave FUSE and be signalled.
    //
    // Outside the latch, because the latch is about not running the teardown
    // STATE MACHINE twice and says nothing about a socket. With `#exclusive`
    // above, a latched teardown can no longer be holding a live server — so
    // this is defence in depth rather than the fix it was described as, and it
    // costs one no-op await. The leak it was credited with was closed by
    // `Instance.kill()`'s no-process arm together with `remove()` going through
    // `kill()` at all; before that pair, `remove()` skipped `kill()` entirely,
    // so kill's own fix was unreachable from there.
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
