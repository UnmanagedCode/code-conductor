import path from 'node:path';
import type { MirrorAdvertisement } from './mirror.ts';
import type { SystemErrorCode } from './protocol.ts';
import type { Terminal, TerminalHandlers, TerminalSpec } from './terminal.ts';

// The System interface — the seam every PROJECT-SCOPED operation goes through.
//
// A System is a remote EXECUTION ENVIRONMENT, not a remote filesystem. cc's own
// store, the Claude CLI and everything under `~/.claude/` are always local;
// what a System owns is the project tree: its git repo, its files, and shell
// commands run inside it.
//
// The provider contract has exactly three MUST primitives — `exec`, `readFile`
// and `writeFile`. The members under "Derived from exec" below are cc-side
// helpers, not provider surface: a System over the wire derives them from
// `exec` (`lstat`, `readDir` and `readDirs` can instead be asked as
// `listEntries`, where the provider offers it). `LocalSystem` implements each
// one natively.
//
// DELIBERATELY ABSENT:
//   `utimes` — setting a source file's mtime to the mirror's would misreport
//     when the source changed, which build tools on the box depend on.
//   `chown`  — the system's uid space is not the orchestrator's, and no
//     RemoteSource method carries ownership.
//   `rename` — a cross-tier rename is EXDEV and a project-tier directory
//     rename refuses, so nothing can ask for one.
//   a RANGED write, or a ranged read past `readFileBytes`'s `length` — the
//     union's mirror must hold a whole file to serve arbitrary offsets, so a
//     ranged transfer buys nothing.
//
// Two implementations: the in-process LocalSystem, and ProviderSystem, which
// reaches a system over the wire protocol (docs/systems-protocol.md).

// THE PATH INVARIANT belongs to the CONTRACT, so both implementations enforce
// it: every path cc hands a System is absolute, on that system.
//
// A relative path resolves against wherever the far side happens to be running
// (the provider's process cwd, or cc's own for the in-process system), so a
// read answers about a file nobody asked for and a WRITE lands in a directory
// nobody chose while REPORTING SUCCESS.
//
// A relative path arriving here is cc's OWN bug, never a provider's, so it is a
// hard throw and not a returned refusal: `exec` otherwise never rejects, and a
// result the caller inspects would hide it. The message names the operation
// because the fault is at the call site.
export function requireAbsolute(op: string, what: string, p: string): void {
  if (!path.isAbsolute(p)) {
    throw new Error(
      `${op}: ${what} must be absolute, got ${JSON.stringify(p)} — `
      + `cc never sends a relative path to a system (docs/systems-protocol.md)`,
    );
  }
}

// `argv` runs the binary directly; `shell` runs a command string through a
// login-ish shell (which is what a user-authored hook/start command expects —
// it may contain pipes, `&&`, or rely on shell PATH).
export type ExecSpec = { argv: string[] } | { shell: string };

// Which of a command's two output streams a chunk came from.
export type ExecStream = 'out' | 'err';

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  // Per-stream TAIL cap in characters. Omit for unbounded (git porcelain output
  // is already small and callers parse it whole).
  cap?: number;
  // Total HEAD cap in bytes across both streams: retain the first N bytes and
  // keep draining. The opposite end from `cap`; setting both is meaningless.
  headCapBytes?: number;
  // Hard ceiling on output bytes. Unlike the two caps, this is a FAILURE, not a
  // truncation: past it the command is killed and the result is `{code: 1}`
  // carrying whatever output arrived first. It exists for callers that parse
  // output WHOLE — a clipped-but-successful parse would be read as the truth,
  // which is worse than a reported failure. With neither it nor a cap, this
  // process retains output without bound.
  maxBufferBytes?: number;
  // Called with each decoded chunk AS IT ARRIVES, and with the stream it came
  // from, for a caller that must keep the two apart. It fires AFTER
  // `headCapBytes` and `maxBufferBytes` have had their say, so a consumer sees
  // nothing either one discarded.
  onChunk?: (text: string, which: ExecStream) => void;
  // Cancel the command. Aborting KILLS it on the far side rather than merely
  // abandoning the promise, which would leave a command running on someone
  // else's machine with nobody to read the result. The result still resolves
  // (exec never rejects), so the caller decides what an aborted command MEANS by
  // re-checking `signal.aborted`.
  signal?: AbortSignal;
  killGraceMs?: number;
  // Called once with the pid of a command that started, before `exec` returns
  // its promise. Only the in-process runner calls it: a provider's command runs
  // on another machine, and its pid means nothing here.
  onSpawn?: (pid: number) => void;
  // 'ignore' hands the command a closed stdin, so an interactive command sees
  // EOF instead of hanging until the timeout.
  //
  // A Buffer hands the command exactly those bytes, then EOF; an empty one is
  // the same as 'ignore' (how a provider System carries them:
  // src/systems/execWrap.ts).
  stdin?: 'ignore' | Buffer;
  // Variables ADDED to the command's environment — over the target's own
  // default, or over `env` when that is given — never a replacement (how they
  // travel on the wire: src/systems/execWrap.ts). Shell-form commands get
  // `export` lines on both sides, after the login profile, so a profile cannot
  // override them. Names must match ENV_NAME_RE and values carry no NUL; a
  // violation is cc's bug and throws.
  envOverlay?: Record<string, string>;
  // 'buffer' retains raw bytes in `ExecResult.stdoutBytes`/`stderrBytes`
  // instead of decoding UTF-8; `stdout`/`stderr`/`output` then carry none of the
  // command's output. Absent is 'utf8'. Incompatible with `cap` and `onChunk`,
  // which are character-level — combining them throws.
  encoding?: 'utf8' | 'buffer';
}

export interface ExecResult {
  // Process exit code, 124 on timeout, 1 on spawn error.
  code: number;
  stdout: string;
  stderr: string;
  // stdout + stderr interleaved in arrival order — what a human reads in a log.
  output: string;
  timedOut: boolean;
  // True when a CAP clipped the output (so a caller can add a "…truncated"
  // marker). Nothing else sets it: output a runner stopped reading is
  // `outputMayBeIncomplete`.
  truncated: boolean;
  // The command exited but a descendant kept its output pipes open, so the
  // local runner stopped waiting (src/groupedCommand.ts, STDIO_DRAIN_MAX_MS),
  // signalled the command's process group where the platform has one (POSIX: a
  // descendant in it is stopped, a detached one is not; Windows: nothing is
  // stopped) and output the descendant wrote later is not in `output`. Set only by that runner: a provider never sets it, and an absent
  // field means false.
  outputMayBeIncomplete?: true;
  durationMs: number;
  // The spawn error message when the command never started (ENOENT, EACCES),
  // else null. Distinguishes "failed to launch" from "ran and exited 1", which
  // callers surface differently.
  spawnError: string | null;
  // WHOSE failure `spawnError` describes: the command's (the far side, or cc
  // itself, saying it was not started), or the TRANSPORT's. The second embeds
  // the dying provider's stderr TAIL, which may well carry an errno that is
  // not about any command, so never classify it by its text: read this flag.
  // Set ONLY by ProviderSystem's transport paths; a local spawn error is
  // always about the command.
  transportFailure?: true;
  // The code for a `spawnError` that is not a transport failure, when one is
  // known; never set together with `transportFailure`. Prefer it to the
  // message: a refusal with no errno in its text (an unknown remote, say) would
  // otherwise be re-derived from the wording, or lost. classifySpawnError is
  // the fallback when it is absent.
  spawnErrorCode?: SystemErrorCode;
  // Set only when cc (or the far side, on a timeout) terminated the command on
  // a system whose provider does NOT advertise `processGroupSignal`: the direct
  // child was signalled and its grandchildren may still be running. ABSENT is
  // the normal answer, including for every local command, because the local
  // runner always leads its own process group.
  descendantsMaySurvive?: true;
  // The `maxBufferBytes` fence fired and the command was killed. Read this flag,
  // never the message in `stderr`.
  outputOverflowed?: true;
  // How long cc waited, in ms, before giving up on a provider that never
  // reported the command's exit; its presence is that fact. Only
  // ProviderSystem's abandon timer sets it. When it is set, the number a worker
  // is told must be this one, not the deadline: `timedOut` alone also covers a
  // timeout the provider reported, at the caller's own deadline.
  abandonedAfterMs?: number;
  // The retained output as raw bytes — present exactly when the caller asked
  // for `encoding: 'buffer'` (empty Buffers on a command that never started),
  // absent otherwise. `headCapBytes` and the fence apply as to the strings
  // (`cap` is refused in this mode). A spawn-error message still lands in
  // `stderr`, never in these.
  stdoutBytes?: Buffer;
  stderrBytes?: Buffer;
}

export type SystemEntryKind = 'file' | 'dir' | 'symlink' | 'other';

// ABSENCE IS A VALUE, NOT AN ERROR: `stat()` resolves to null for a path that
// does not exist. Every other failure — EACCES, ENOTDIR — throws, because
// reading a broken installation as "no such file" turns one fixable fault into
// a fleet of misses.
export interface SystemStat {
  kind: SystemEntryKind;
  size: number;
  // POSIX mode bits, as `fs.Stats.mode` reports them.
  mode: number;
  mtimeMs: number;
}

// The kind the POSIX file-type bits of a full `mode` name, the same ones
// fs.Stats.mode carries.
export function kindFromMode(mode: number): SystemEntryKind {
  switch (mode & 0o170000) {
    case 0o040000: return 'dir';
    case 0o100000: return 'file';
    case 0o120000: return 'symlink';
    default: return 'other';
  }
}

// The POSIX file-type bits for a kind, so `lstat` and `readDir` report a full
// mode although `find -printf '%m'` carries permission bits alone.
//
// `other` HAS NO BITS HERE, and both implementations report permission bits
// alone for it: `%y` tells b, c, p and s apart, `SystemEntryKind` does not, and
// a local `fs.lstat` that passed the real bits through would diverge from the
// wire for every fifo and socket.
export function typeBitsFor(kind: SystemEntryKind): number {
  switch (kind) {
    case 'dir': return 0o040000;
    case 'file': return 0o100000;
    case 'symlink': return 0o120000;
    default: return 0;
  }
}

// WHOLE MILLISECONDS FROM INTEGER NANOSECONDS, and BOTH implementations must
// reach it: a float cannot hold `seconds.nanoseconds` exactly, so rounding each
// side in its own arithmetic disagrees on a half-millisecond boundary. A
// `nanos` that rounds to 1000 needs no carry.
export function msFromNanos(secs: number, nanos: number): number {
  return secs * 1000 + Math.round(nanos / 1e6);
}

// `find -printf '%T@'` — `seconds.nanoseconds`, where GNU prints ten fractional
// digits (nanoseconds times ten). PARSED AS TWO INTEGERS, never as one float:
// the float is the whole of the disagreement msFromNanos exists to end.
export function msFromFindStamp(stamp: string): number | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(stamp);
  if (!m) return null;
  return msFromNanos(Number(m[1]), Number((m[2] ?? '').padEnd(9, '0').slice(0, 9)));
}

// `stat` follows symlinks, so it cannot report one. The union's remote tier
// needs this one (`RemoteStat`, src/systems/fuse/remoteSource.ts): a symlink
// shaped into the mirror as a file answers wrongly about what it is.
export interface SystemLstat extends SystemStat {
  // The link's target for `kind === 'symlink'`, null for every other kind.
  target: string | null;
}

// A listing carries all of these in one round trip, so that N children do not
// cost 1 + N once the system is across a wire.
export interface SystemDirent {
  name: string;
  kind: SystemEntryKind;
  size: number;
  // FULL mode, type bits included — the same meaning as `SystemStat.mode`.
  mode: number;
  mtimeMs: number;
  // The link's target for `kind === 'symlink'`, null for every other kind.
  target: string | null;
}

// One `readDirs` call carries a whole chain of directories in one round trip:
// what the union's per-tool revalidation asks (src/systems/fuse/control.ts →
// `ControlServer.revalidate`).
export interface ReadDirsRequest {
  path: string;
  // Report `path`'s own entry (`lstat`) and list nothing — asked for the next
  // component of a directory too large to list.
  statOnly?: boolean;
}

// What one request found. `self` is the path's own entry, never followed.
//   ok          — a directory, and every child of it
//   absent      — no entry at the path (ENOENT, or a non-directory component)
//   notdir      — an entry that is not a directory; a symlink to one included
//   over-fence  — a directory with more than READ_DIRS_MAX_ENTRIES children,
//                 left unlisted
//   unreadable  — the far side could not answer for this path; `code` says why
//   stat-only   — the answer to a `statOnly` request; `stat` is null when absent
export type ReadDirsResult =
  | { path: string; status: 'ok'; self: SystemLstat; entries: SystemDirent[] }
  | { path: string; status: 'absent' }
  | { path: string; status: 'notdir'; self: SystemLstat }
  | { path: string; status: 'over-fence'; self: SystemLstat }
  | { path: string; status: 'unreadable'; code: SystemErrorCode }
  | { path: string; status: 'stat-only'; stat: SystemLstat | null };

// A directory with more children than this is answered `over-fence`. Counted
// in entries rather than bytes so both implementations reach the same verdict.
export const READ_DIRS_MAX_ENTRIES = 1000;

// THE WIRE FENCE on one `readDirs`, past which it fails EFBIG. A chain of
// directories at the entry fence is a few hundred kilobytes; this is far above
// that and far below what threatens cc's heap.
export const READ_DIRS_MAX_BYTES = 4 * 1024 * 1024;

export interface WriteFileOptions {
  // Write to a temp file and rename over the target, so a reader never sees a
  // torn write. It is also the SYMLINK-SAFE write: a rename replaces the link
  // itself, where a plain write follows it to whatever it points at.
  atomic?: boolean;
  // POSIX permission bits for the written file, as fs.Stats.mode reports them
  // (the file-type bits are ignored). Set it to KEEP a mode: an atomic write
  // ends in a rename, so without this an edited script comes back 0644 and
  // silently stops being executable.
  mode?: number;
  // Fail with EEXIST rather than overwriting. The caller catching EEXIST is the
  // point — it is how "create if absent" stays safe against a concurrent writer.
  exclusive?: boolean;
}

export interface System {
  // Stable id, unique across registered systems. The built-in in-process
  // system is `local`.
  readonly id: string;

  // Which target of that system this handle is bound to; null for the provider's
  // own default, and always for `local`. It lives on the handle because the
  // target is a property of the project, not of the operation.
  readonly remoteId: string | null;

  // ── The three MUST primitives ──────────────────────────────────────
  exec(spec: ExecSpec, opts: ExecOptions): Promise<ExecResult>;
  // Whole-file UTF-8 read.
  readFile(filePath: string): Promise<string>;
  // `readFile`'s ranged form, as bytes: at most `length` bytes from the start,
  // so a file can be classified (text or binary?) without pulling all of it.
  // Omitting `length` reads the whole file.
  readFileBytes(filePath: string, opts?: { length?: number }): Promise<Buffer>;
  writeFile(filePath: string, data: string, opts?: WriteFileOptions): Promise<void>;
  // The binary-safe write: `writeFile` takes a string, so it cannot carry a byte
  // a UTF-8 round trip does not survive.
  writeFileBytes(filePath: string, data: Buffer, opts?: WriteFileOptions): Promise<void>;

  // ── Derived from exec on the far side ──────────────────────────────
  // null when the path does not exist. Follows symlinks, like fs.stat.
  stat(p: string): Promise<SystemStat | null>;
  // null when there is no entry at `p`, which INCLUDES a non-directory component
  // on the way to it: ENOTDIR is the answer "there is nothing here", not a
  // failure to get one (`stat` above nulls on ENOENT alone). Every other failure
  // throws.
  lstat(p: string): Promise<SystemLstat | null>;
  readDir(p: string): Promise<SystemDirent[]>;
  // Answers every request in order, each with its own status (`ReadDirsResult`);
  // throws only when the call as a whole could not be made.
  readDirs(reqs: readonly ReadDirsRequest[]): Promise<ReadDirsResult[]>;
  readlink(p: string): Promise<string>;
  // Create a symlink at `p`, REPLACING whatever entry is already there. The
  // target is not required to be absolute — it is the link's contents, read on
  // the far side, not a path cc resolves.
  symlink(target: string, p: string): Promise<void>;
  // Remove ONE entry, NON-RECURSIVELY: a file, a symlink, or an EMPTY
  // directory. A non-empty directory is ENOTEMPTY and the children stay — the
  // shape the union's reconcile needs, where the mirror may be sparser than the
  // source and a recursive delete driven by a frame would remove children the
  // worker never enumerated. An absent `p` RESOLVES: the declared intent is
  // "hold nothing at `p`", which is already true.
  removeEntry(p: string): Promise<void>;
  realpath(p: string): Promise<string>;
  mkdir(p: string, opts?: { recursive?: boolean }): Promise<void>;
  // RECURSIVE, FORCED removal — `rm -rf`. The destructive shape: never call it
  // on a path cc does not own. See `unlink` below.
  removeTree(p: string): Promise<void>;
  // Remove ONE directory entry, never following it and never recursing — the
  // non-destructive counterpart to removeTree, for an entry whose target is not
  // cc's to delete.
  unlink(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;

  // ── The mirror advertisement ───────────────────────────────────────
  // How much of THIS TARGET's filesystem the union's remote tier is the image
  // of, and which prefixes cc must not carry (src/systems/mirror.ts,
  // docs/systems-protocol.md §2.1). `{mirrorRoot: null, exclude: []}` means the
  // target advertises nothing, as cc's own machine does.
  mirror(): Promise<MirrorAdvertisement>;

  // ── A terminal ─────────────────────────────────────────────────────
  // A program under a pseudo-terminal on this system — the login shell when
  // `argv` is absent — streaming bytes both ways (src/systems/terminal.ts owns
  // the types and the refusals). ON EVERY SYSTEM, so a local project and a
  // remote one take the same call.
  //
  // NOT A FOURTH MUST: on the wire it is an `exec` carrying `pty`, behind the
  // optional `pty` capability (docs/systems-protocol.md §2, §5). It REJECTS —
  // unlike `exec` — because there is no result to carry a refusal in. An
  // invalid `spec` throws.
  openTerminal(spec: TerminalSpec, handlers: TerminalHandlers): Promise<Terminal>;
}

// ── Path-known change publication ────────────────────────────────────
//
// A write through a handle that names its path is told to whoever shares the
// handle. Every session on one `(system, remoteId)` binding holds the SAME
// handle (src/systems/registry.ts), so this is the one channel on which one
// session learns, by path, that another changed the tree; the FUSE union's
// remote knowledge subscribes to it (src/systems/fuse/remoteKnowledge.ts).
// Commands publish nothing: their paths are not known.
export interface RemoteChange { readonly paths: readonly string[] }

export interface PublishesRemoteChanges {
  // Returns the unsubscribe.
  onRemoteChange(listener: (change: RemoteChange) => void): () => void;
}

// Structural, like `isRedirectable`: provider-backed handles publish, the
// in-process `local` System has no other session to tell.
export function publishesRemoteChanges(sys: System): sys is System & PublishesRemoteChanges {
  return typeof (sys as Partial<PublishesRemoteChanges>).onRemoteChange === 'function';
}
