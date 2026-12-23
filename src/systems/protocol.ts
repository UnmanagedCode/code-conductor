// The System provider protocol — frame vocabulary, NDJSON codec and error
// taxonomy. The WIRE contract lives in docs/systems-protocol.md; this module is
// its executable half, shared by both ends (cc's ProviderSystem and the
// reference provider), so a frame shape cannot drift between them.
//
// NDJSON — one JSON object per line, UTF-8, over the provider's stdin/stdout —
// because providers are written by other people in other languages. Binary
// payloads ride as base64 in `dataB64`.

// Bumped only for a BREAKING change. Unknown capability keys and unknown frame
// types are ignored by both ends, so the contract can GROW without a bump.
export const PROTOCOL_VERSION = 1;

// Raw bytes per data chunk BEFORE base64 (which inflates ~33%). Spec-fixed so a
// provider never has to guess what cc can hold, and so a conformance test can
// assert chunking happens at all.
export const CHUNK_BYTES = 64 * 1024;

// Per-file ceiling for readFile/writeFile. Above it the provider refuses with
// EFBIG rather than streaming a payload nobody budgeted for across a link whose
// bandwidth is not cc's to spend.
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

// Bytes sniffed for a NUL to answer `isBinary`.
export const BINARY_SNIFF_BYTES = 8 * 1024;

// The most `exclude` entries cc will accept in one mirror advertisement
// (docs/systems-protocol.md §2.1). A FENCE WITH HEADROOM, not a performance
// budget: containment is one `path.posix.relative` per entry per file op,
// measured at 0.34 microseconds, so even a full list is ~22 microseconds
// against a cross-machine round trip. Spec-fixed so a provider knows the bound
// rather than discovering it as a refusal.
export const MIRROR_EXCLUDE_MAX = 64;

// The longest path cc will accept in a mirror advertisement. A fence on what cc
// will HOLD AND REPEAT — the root is carried into the session-root manifest,
// into every path the map composes, and verbatim into refusal prose a model
// reads — not a claim about any filesystem's PATH_MAX, which it sits far above.
export const MIRROR_PATH_MAX = 4096;

// A single NDJSON line longer than this is EPROTO. It is a framing fence, not a
// payload budget: MAX_FILE_BYTES caps content, and one chunk frame is
// CHUNK_BYTES * 4/3 plus a small envelope, so this leaves an order of magnitude
// of headroom while still catching a provider that never emits a newline.
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

// The most raw stdout bytes a provider may have sent for one pty exec that cc
// has not yet `ack`ed (§5, "pty exec"). Spec-fixed, like CHUNK_BYTES, so a
// provider never has to guess it. It bounds how far one flooding terminal can
// get ahead of git and every other operation on the SAME provider pipe: at most
// this much per open terminal is ever queued in front of them.
export const PTY_WINDOW_BYTES = 4 * CHUNK_BYTES;

// The other direction (§5, "Input credit"): the most raw `input` bytes cc may
// have sent for one pty exec that the provider has not credited back with
// `inputAck` — and a provider grants credit only for bytes WRITTEN INTO the
// terminal, so a program that stops reading stops cc sending. Spec-fixed for
// the same reason; it is what bounds the input a provider buffers per terminal.
export const PTY_INPUT_WINDOW_BYTES = 4 * CHUNK_BYTES;

// The largest `cols` or `rows` a terminal may be opened or resized to. A fence
// against a nonsense size, not a claim about any display: it sits far above a
// real screen and below the u16 the helper's TIOCSWINSZ packs each dimension
// into (src/systems/ptyHelper.py).
export const PTY_DIM_MAX = 4096;

// The most a caller may name a target with. DELIBERATELY NOT `isSlug`: a remote
// id is a container name, a hostname or a VM id, and those legitimately carry
// `_` and `.`. What is refused is what cannot survive being a wire field or
// cannot be told apart from a mistake — nothing, whitespace, a control
// character, or a length no real identifier has.
export const REMOTE_ID_MAX = 128;

// THE ONE remoteId RULE, shared by the Remote field (`validateRemoteId`,
// src/projectLifecycle.ts) and a provider's `remoteList` (`readRemoteList` below), so an
// id a provider lists is always one cc accepts back as a project's Remote.
// Returns the defect, not a message: each caller words its own refusal.
export function remoteIdDefect(id: string): 'empty' | 'too-long' | 'invalid-char' | null {
  if (id === '') return 'empty';
  if (id.length > REMOTE_ID_MAX) return 'too-long';
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(id)) return 'invalid-char';
  return null;
}

// ── Error taxonomy ───────────────────────────────────────────────────
//
// Split by LAYER, which is the only split that survives contact with a shell:
// the first group are properties of the CHANNEL and are emitted as `error`
// frames; the second are cc's INTERPRETATION of an exit code plus stderr text
// from a derived command, and never appear on the wire.
export const PROTOCOL_ERROR_CODES = [
  'EPROTO',        // malformed frame, or a frame that violates the state machine
  'ETRANSPORT',    // the connection is gone (provider exited, pipe broke)
  'ETIMEDOUT',     // a bounded wait elapsed
  'EUNSUPPORTED',  // an optional capability the provider does not advertise
  'ESHELLGONE',    // the shell died or never framed the command
  'EFBIG',         // a file above MAX_FILE_BYTES, or output above a caller's fence
  'ECANCELLED',    // the caller went away: an interrupt, or a tool timeout
  'ENOREMOTE',     // the named remote is not one this provider serves
  'EPTY',          // the target could not allocate a terminal (openpty failed)
] as const;

export const FS_ERROR_CODES = [
  'ENOENT', 'EACCES', 'EEXIST', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'ENOTEMPTY', 'EINVAL',
  'ENAMETOOLONG', 'ELOOP',
  // The catch-all. It carries the exit code and the RAW stderr verbatim and is
  // surfaced to the user: cc never guesses silently at a message it does not
  // know.
  'EUNKNOWN',
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];
export type FsErrorCode = (typeof FS_ERROR_CODES)[number];
export type SystemErrorCode = ProtocolErrorCode | FsErrorCode;

const ALL_CODES: readonly string[] = [...PROTOCOL_ERROR_CODES, ...FS_ERROR_CODES];

export function isSystemErrorCode(v: unknown): v is SystemErrorCode {
  return typeof v === 'string' && ALL_CODES.includes(v);
}

// The one error type this layer throws. `code` is what callers branch on —
// src/conventionsImport.ts reads EEXIST off it exactly as it reads it off a
// Node fs error, which is why the field is named `code` and carries the same
// strings.
export class SystemError extends Error {
  readonly code: SystemErrorCode;
  // Present on EUNKNOWN (and on any derived failure): what the command actually
  // did, so the user sees the truth rather than cc's guess.
  readonly exitCode: number | null;
  readonly stderr: string | null;

  constructor(
    code: SystemErrorCode,
    message: string,
    { exitCode = null, stderr = null }: { exitCode?: number | null; stderr?: string | null } = {},
  ) {
    super(message);
    this.name = 'SystemError';
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

// stderr text → code, for a DERIVED command (§4.6) that ran and exited
// non-zero. Substring matching, deliberately: the prefix varies by tool and
// even by implementation (`stat: cannot statx 'p':`, `bfs: error: p:`) but the
// strerror() tail does not, and the derived commands run under LC_ALL=C so it
// is not localised.
const STDERR_TABLE: ReadonlyArray<readonly [string, FsErrorCode]> = [
  ['No such file or directory', 'ENOENT'],
  ['Permission denied', 'EACCES'],
  ['File exists', 'EEXIST'],
  ['Not a directory', 'ENOTDIR'],
  ['Is a directory', 'EISDIR'],
  ['No space left on device', 'ENOSPC'],
  // `removeEntry` is NON-RECURSIVE, so this is the answer a caller acts on
  // rather than a surprise: the mirror may be sparser than the source, and a
  // directory whose source copy still holds children the worker never
  // enumerated must fail the op instead of taking them with it.
  ['Directory not empty', 'ENOTEMPTY'],
  // `readlink` of a path that is not a symlink. Named because a caller acts on
  // it: answered `EUNKNOWN`, it could not tell "that is not a symlink" from
  // "the box hiccuped". The errnos deliberately left unnamed are listed in
  // docs/systems-protocol.md §8, "Named, and the known remainder".
  ['Invalid argument', 'EINVAL'],
  // The two path-resolution errnos (path_resolution(7)) the rows above do not
  // already name, so every path a caller passes gets its real code.
  ['File name too long', 'ENAMETOOLONG'],
  ['Too many levels of symbolic links', 'ELOOP'],
];

export function classifyStderr(stderr: string): FsErrorCode {
  for (const [needle, code] of STDERR_TABLE) {
    if (stderr.includes(needle)) return code;
  }
  return 'EUNKNOWN';
}

// Build the SystemError for a derived command that failed. An UNMATCHED
// failure keeps its exit code and its raw stderr in the message, because the
// alternative — a tidy generic message — is cc inventing a diagnosis.
export function execFailure(what: string, exitCode: number, stderr: string): SystemError {
  const code = classifyStderr(stderr);
  const detail = stderr.trim() || `exit ${exitCode}`;
  return new SystemError(code, `${what}: ${detail}`, { exitCode, stderr });
}

// A spawn failure's message ('spawn /bin/sh ENOENT') carries its errno as a
// TOKEN rather than as strerror() text, so it needs its own reader. Used where
// a command that never started has to be reported as a named failure rather
// than as an opaque one.
export function classifySpawnError(message: string): FsErrorCode {
  for (const code of FS_ERROR_CODES) {
    if (code !== 'EUNKNOWN' && new RegExp(`\\b${code}\\b`).test(message)) return code;
  }
  return 'EUNKNOWN';
}

// ── Capabilities ─────────────────────────────────────────────────────
//
// Every one of them optional, and every one carrying a fallback cc implements
// plus a test that runs it. A missing key is `false`; an unknown key is
// ignored, which is the extension point that lets this list grow without a
// protocol bump.
export interface Capabilities {
  // A `signal` frame with `processGroup:true` reaches the child's whole process
  // GROUP. Absent → the direct child only, and any result cc terminated carries
  // `descendantsMaySurvive`.
  processGroupSignal: boolean;
  // This endpoint serves MANY named targets, selected per request by `remoteId`.
  // Absent → it serves exactly one, and a project naming a remote on it is
  // refused SYSTEM_NO_REMOTES with the field never sent.
  //
  // A CAPABILITY RATHER THAN AN OPTIMISTICALLY-SENT FIELD, and this is the one
  // place the difference is safety-critical: unknown keys are ignored by
  // contract, so a provider that predates this would take a `remoteId` and
  // answer from its own default target — a misroute reported as success, which
  // is the worst failure available here.
  remotes: boolean;
  // The provider answers `describeRemote` with the MIRROR ADVERTISEMENT for a
  // target — how much of its filesystem the union's remote tier is the image
  // of, and which prefixes cc must not carry (§2.1). Absent → cc never sends
  // the frame, the session root is the project root's image exactly as before,
  // and no path is excluded.
  //
  // On the handshake rather than in it because the descriptor there describes
  // ONE target and a `remotes` provider has many, whose layouts differ.
  remoteDescriptors: boolean;
  // The provider answers `listRemotes` with the `remoteId`s it is configured to
  // route to, reachable or not (§2.2). Absent → cc never sends the frame, and a
  // `remoteId` is learned out of band.
  //
  // ITS OWN KEY RATHER THAN PART OF `remotes`, for two reasons. Folding it in
  // would oblige every `remotes` provider written before it to answer a frame
  // it ignores as an unknown type, so a caller would wait out its deadline. And
  // some `remotes` providers cannot list their configured set completely: one
  // whose ids are themselves addresses it attempts learns whether a target
  // exists only by trying.
  //
  // READ ONLY ALONGSIDE `remotes`: a provider without it serves one unnamed
  // target, so there are no `remoteId`s to list.
  remoteListing: boolean;
  // The provider runs an `exec` carrying `pty` under a pseudo-terminal and
  // takes `input`, `resize` and `ack` for it (§5, "pty exec"). Absent → cc
  // never sends any of the four, and `openTerminal` on that system is refused
  // SYSTEM_NO_PTY naming the provider.
  //
  // A CAPABILITY for the same reason `remotes` is one: unknown fields are
  // ignored by contract, so a provider that predates it would run the `exec`
  // with no terminal and drop every keystroke.
  pty: boolean;
  // The provider answers `listEntries`: look up, or look up and list, many
  // paths as structured entries (§6.1). Absent → cc never sends the frame, and
  // asks the same questions as commands over `exec`.
  listEntries: boolean;
}

export const NO_CAPABILITIES: Capabilities = {
  processGroupSignal: false, remotes: false, remoteDescriptors: false, remoteListing: false, pty: false,
  listEntries: false,
};

export function readCapabilities(v: unknown): Capabilities {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  return {
    processGroupSignal: o.processGroupSignal === true,
    remotes: o.remotes === true,
    remoteDescriptors: o.remoteDescriptors === true,
    // Gated on `remotes`, so no caller gating on `remoteListing` alone can reach
    // a single-target provider.
    remoteListing: o.remotes === true && o.remoteListing === true,
    pty: o.pty === true,
    listEntries: o.listEntries === true,
  };
}

// ── Frames ───────────────────────────────────────────────────────────

export interface HelloClientFrame { type: 'hello'; protocol: number; client: string }
// NO `system` DESCRIPTOR. The hello carries none — no `os`, `pathSep`, `shell`,
// `home` — and nothing reads any of them: the long-lived shell that would have
// consumed `shell` does not exist, because cc runs one `exec` per command.
//
// THIS RECORDS "NOTHING READS IT TODAY", NOT "cc will never need `os`/`pathSep`/
// `home`". There is no compatibility cost to a future consumer re-adding the
// field it needs. AN UNKNOWN FIELD ON A KNOWN FRAME IS IGNORED BY CONTRACT
// (§2) — a separate rule from the unknown-capability-key and unknown-frame-type
// ones, and the one the descriptor's absence actually rests on: a provider that
// still sends a `system` object must connect unchanged rather than be refused
// for a field cc does not read.
export interface HelloProviderFrame {
  type: 'hello';
  protocol: number;
  provider: string;
  capabilities?: Record<string, unknown>;
}

// ── The REQUEST frames, and the one field they share ─────────────────
//
// `remoteId` names which of the provider's targets the operation is for. It is
// carried by the REQUESTS only (`exec`, `readFile`, `writeFile`,
// `describeRemote`, `listEntries`): every follow-on frame (`signal`, `close`, `detach`, `data`,
// `end`, `input`, `resize`, `ack`) is addressed by `id`, and AN ID IS BOUND TO ONE REMOTE FOR ITS WHOLE LIFETIME. The FIELD goes out only to
// a provider that advertises `remotes`; `describeRemote` and `listEntries` are
// themselves sent only to one that advertises `remoteDescriptors` or
// `listEntries`. `listRemotes` is a request frame OUTSIDE these: it asks about
// the provider, not a target, so it names none.
export interface ExecFrame {
  type: 'exec';
  id: string;
  remoteId?: string;
  cwd: string;
  argv?: string[];
  shell?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  killGraceMs?: number;
  stdin?: 'ignore' | 'pipe';
  // One of cc's own short file commands (§5). A provider may run it in a shell
  // it keeps open, or ignore the mark.
  fileOp?: true;
  // Present → a PTY EXEC (§5, "pty exec"), sent only to a provider advertising
  // `pty`. It carries `argv` or neither — neither is the target user's login
  // shell, because the provider owns the interpreter — and never `shell`,
  // `env`, `timeoutMs` or `stdin`.
  pty?: PtySpec;
}
// `envOverlay` is ADDED to the provider's own environment, then `TERM=term`
// over both. A different name from `exec.env`, which REPLACES: cc cannot wrap a
// login shell it does not know in `env(1)`, so the overlay has to ride the
// frame. It reaches the PROGRAM only — never an interpreter, a client, a pty
// helper or a wrapper the provider runs to host the terminal.
export interface PtySpec { cols: number; rows: number; term: string; envOverlay?: Record<string, string> }
// The three follow-on frames of a pty exec. No `remoteId`: the id is bound.
// `input` is bytes for the terminal, chunked at CHUNK_BYTES and sent only
// against input credit (PTY_INPUT_WINDOW_BYTES); `ack` returns `bytes` of
// output credit against PTY_WINDOW_BYTES.
export interface InputFrame { type: 'input'; id: string; dataB64: string }
export interface ResizeFrame { type: 'resize'; id: string; cols: number; rows: number }
export interface AckFrame { type: 'ack'; id: string; bytes: number }
export interface SignalFrame { type: 'signal'; id: string; signal: string; processGroup: boolean }
export interface CloseFrame { type: 'close'; id: string }
// THE OTHER WAY AN `exec` ENDS, and the difference from `close` is the whole
// point: `close` is abandon-and-kill-hard, `detach` is "the command is over,
// stop reporting, kill nothing". EXEC-ONLY.
//
// cc sends it when a redirected shell command settles on cc's OWN framing
// sentinel, which is the exact end of the command's output. The command's exit
// may never be reported at all — a `cmd &` job inherits its stdout pipe and
// holds it open, so the provider's stream-close never fires — and killing at
// that point would reap a background job that a LOCAL Bash call leaves running.
export interface DetachFrame { type: 'detach'; id: string }
export interface ReadFileFrame {
  type: 'readFile'; id: string; remoteId?: string; path: string; offset?: number; length?: number;
}
export interface WriteFileFrame {
  type: 'writeFile'; id: string; remoteId?: string; path: string;
  mode?: number; atomic?: boolean; exclusive?: boolean;
}

// A request with no follow-on frames: it opens and closes in one exchange, so
// §4's an-id-is-bound-to-one-remote rule has nothing to bind.
export interface DescribeRemoteFrame { type: 'describeRemote'; id: string; remoteId?: string }
// Both fields OPTIONAL. A descriptor with neither is a valid "I advertise
// nothing" and takes the same path as a provider that never heard of the frame.
export interface RemoteDescriptorFrame {
  type: 'remoteDescriptor'; id: string; mirrorRoot?: string | null; exclude?: string[];
}

// A request frame carrying NO `remoteId` — the set of targets is a fact about
// the provider, not about any one of them — and with no follow-on frames.
// Sent only to a provider advertising `remoteListing` (§2.2).
export interface ListRemotesFrame { type: 'listRemotes'; id: string }
// An OBJECT per entry, not a bare string, so an entry can grow a field later
// under the unknown-field rule; a string array never could.
export interface RemoteListEntry { remoteId: string }
export interface RemoteListFrame { type: 'remoteList'; id: string; remotes: RemoteListEntry[] }

// Sent only to a provider advertising `listEntries` (§6.1). `path` is handed to
// the kernel as is: a trailing `/.` follows a link and refuses a file.
export interface ListEntriesPath { path: string; list?: true }
export interface ListEntriesFrame {
  type: 'listEntries'; id: string; remoteId?: string;
  paths: ListEntriesPath[]; maxEntries?: number;
}
// One entry as `lstat` reports it. `mode` is the full `st_mode`; `targetB64` is
// present exactly for a symlink.
export interface WireEntry {
  mode: number; size: number; mtimeSec: number; mtimeNsec: number; targetB64?: string;
}
// One child of the path whose `pathResult` follows it.
export interface EntryFrame extends WireEntry { type: 'entry'; id: string; nameB64: string }
// The one result per requested path, in request order.
export interface PathResultFrame {
  type: 'pathResult'; id: string; entry?: WireEntry; over?: true;
  code?: SystemErrorCode; message?: string;
}

export interface StreamFrame { type: 'stdout' | 'stderr'; id: string; seq: number; dataB64: string }
// `code` is null only for a pty exec whose program a signal ended; a plain
// exec always reports a number.
export interface ExitFrame {
  type: 'exit'; id: string; code: number | null; signal: string | null; timedOut: boolean;
  descendantsMaySurvive?: boolean;
}
// A pty exec STARTED: sent once, after the program was exec'd. Before it only
// an `error` may arrive for the id; after it, `stdout` frames and one `exit`.
export interface PtyStartedFrame { type: 'ptyStarted'; id: string }
// Returns `bytes` (a positive integer) of input credit for a pty exec: that
// many more `input` bytes were written into its terminal. One past what cc has
// sent is EPROTO for that terminal.
export interface InputAckFrame { type: 'inputAck'; id: string; bytes: number }
export interface ReadFileResultFrame {
  type: 'readFileResult'; id: string; size: number; mode: number; isBinary: boolean;
}
export interface WriteFileResultFrame { type: 'writeFileResult'; id: string; ok: true }
// Carries content for BOTH directions: provider→cc for readFile, cc→provider
// for writeFile. `end` terminates the run of data frames.
export interface DataFrame { type: 'data'; id: string; seq: number; dataB64: string }
export interface EndFrame { type: 'end'; id: string }
// `id` absent = a CONNECTION-level error: every in-flight operation fails with
// this code and the connection is torn down.
export interface ErrorFrame {
  type: 'error'; id?: string; code: SystemErrorCode; message: string;
  exitCode?: number; stderr?: string;
}

export type ClientFrame =
  | HelloClientFrame | ExecFrame | SignalFrame | CloseFrame | DetachFrame
  | ReadFileFrame | WriteFileFrame | DescribeRemoteFrame | ListRemotesFrame | DataFrame | EndFrame
  | InputFrame | ResizeFrame | AckFrame | ListEntriesFrame;

export type ProviderFrame =
  | HelloProviderFrame | StreamFrame | ExitFrame | PtyStartedFrame | InputAckFrame
  | ReadFileResultFrame | WriteFileResultFrame | RemoteDescriptorFrame | RemoteListFrame
  | DataFrame | EndFrame | ErrorFrame | EntryFrame | PathResultFrame;

// §2.2's validity table, executable: what cc will believe of a `remoteList`.
//
// ALL OR NOTHING. Every entry is checked before anything is returned, and one
// bad entry refuses the whole answer — a silently shortened list cannot be told
// apart from a true one. The refusal is not EPROTO: the line framed, so the
// connection stays up. Unknown fields, on the frame and on each entry, are
// ignored.
export function readRemoteList(
  f: { remotes?: unknown },
): { ok: true; remoteIds: string[] } | { ok: false; reason: string } {
  const list = f.remotes;
  if (!Array.isArray(list)) {
    return { ok: false, reason: `remotes is ${list === undefined ? 'absent' : JSON.stringify(list)}, not an array` };
  }
  const remoteIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const entry: unknown = list[i];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, reason: `remotes[${i}] is ${JSON.stringify(entry)}, not an object` };
    }
    const id = (entry as Record<string, unknown>).remoteId;
    if (typeof id !== 'string') {
      return { ok: false, reason: `remotes[${i}].remoteId is ${id === undefined ? 'absent' : JSON.stringify(id)}, not a string` };
    }
    const defect = remoteIdDefect(id);
    if (defect !== null) {
      return { ok: false, reason: `remotes[${i}].remoteId ${JSON.stringify(id)} is not a valid remoteId (${defect})` };
    }
    if (seen.has(id)) {
      return { ok: false, reason: `remotes[${i}].remoteId ${JSON.stringify(id)} is listed twice` };
    }
    seen.add(id);
    remoteIds.push(id);
  }
  return { ok: true, remoteIds };
}

// Any decoded line. Both ends decode into this and narrow on `type`; a frame
// whose `type` neither end knows is still a valid frame and is IGNORED, which
// is the extension point that lets the contract grow without a version bump.
export type AnyFrame = { type: string } & Record<string, unknown>;

// ── Codec ────────────────────────────────────────────────────────────

export function encodeFrame(frame: ClientFrame | ProviderFrame | AnyFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

// Line-buffered NDJSON decoder.
//
// A malformed line is FATAL, not skipped: `push` throws SystemError('EPROTO')
// and the caller tears the connection down. A decoder that skipped would keep
// answering questions from a stream it has already proved it cannot read.
//
// Bytes are buffered rather than decoded per chunk so a multi-byte character
// split across a chunk boundary still decodes; the split point is found on the
// RAW bytes, which is safe because 0x0A cannot occur inside a UTF-8 multi-byte
// sequence.
export class NdjsonDecoder {
  #buf: Buffer = Buffer.alloc(0);
  readonly #maxLineBytes: number;

  constructor({ maxLineBytes = MAX_LINE_BYTES }: { maxLineBytes?: number } = {}) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer): AnyFrame[] {
    try { return this.#push(chunk); }
    catch (e) {
      // Any EPROTO drops the buffer. The caller tears the connection down; a
      // decoder that kept its bytes would hand the next push a frame boundary
      // it has already proved it cannot find.
      this.#buf = Buffer.alloc(0);
      throw e;
    }
  }

  #push(chunk: Buffer): AnyFrame[] {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    const out: AnyFrame[] = [];
    let start = 0;
    for (;;) {
      const nl = this.#buf.indexOf(0x0a, start);
      if (nl === -1) break;
      const line = this.#buf.subarray(start, nl);
      start = nl + 1;
      if (line.length > this.#maxLineBytes) {
        throw new SystemError('EPROTO', `provider frame exceeded ${this.#maxLineBytes} bytes`);
      }
      // A blank line (or a stray \r\n) is not a frame and not an error — it is
      // whitespace between frames, which a hand-written provider will emit.
      const text = line.toString('utf8').trim();
      if (text === '') continue;
      out.push(decodeFrame(text));
    }
    this.#buf = start === 0 ? this.#buf : this.#buf.subarray(start);
    if (this.#buf.length > this.#maxLineBytes) {
      throw new SystemError('EPROTO', `provider frame exceeded ${this.#maxLineBytes} bytes`);
    }
    return out;
  }

  // Bytes held back waiting for a newline. A non-zero value at end-of-stream is
  // a truncated final frame.
  get pending(): number { return this.#buf.length; }
}

export function decodeFrame(text: string): AnyFrame {
  let v: unknown;
  try { v = JSON.parse(text); }
  catch { throw new SystemError('EPROTO', `not JSON: ${clip(text)}`); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new SystemError('EPROTO', `frame is not an object: ${clip(text)}`);
  }
  const o = v as Record<string, unknown>;
  if (typeof o.type !== 'string' || o.type === '') {
    throw new SystemError('EPROTO', `frame has no type: ${clip(text)}`);
  }
  // A PAYLOAD IS PART OF THE FRAME, so a bad payload is a bad frame.
  //
  // `Buffer.from(s, 'base64')` is lenient: it stops at the first character it
  // cannot read and returns what it got. Decoding without this check turns a
  // corrupted chunk into a SILENT PARTIAL ANSWER — a writeFile that reports
  // success having dropped its tail, or a command whose stdout is quietly
  // truncated with exit 0. That is the wrong-answer-over-named-refusal the
  // taxonomy exists to prevent, so it is checked here, once, for both ends and
  // both directions.
  if (PAYLOAD_FRAMES.has(o.type)) {
    if (typeof o.dataB64 !== 'string') {
      throw new SystemError('EPROTO', `'${o.type}' frame has no dataB64: ${clip(text)}`);
    }
    if (!isBase64(o.dataB64)) {
      throw new SystemError('EPROTO', `'${o.type}' frame carries invalid base64: ${clip(text)}`);
    }
  }
  return o as AnyFrame;
}

// The frame types whose meaning IS their payload. A type not listed here may
// carry a `dataB64` cc does not know about; unknown fields stay ignorable.
const PAYLOAD_FRAMES = new Set(['stdout', 'stderr', 'data', 'input']);

// Strict base64: canonical alphabet, correct padding, length a multiple of 4.
// Deliberately two linear tests rather than one regex with a `*` group, so a
// megabyte of garbage cannot become a backtracking cost.
const B64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;

export function isBase64(v: string): boolean {
  return v.length % 4 === 0 && B64_CHARS.test(v);
}

function clip(s: string): string {
  return s.length <= 200 ? s : `${s.slice(0, 200)}…`;
}
