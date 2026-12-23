// The System implementation that speaks the wire protocol to a provider
// process. It is the mirror of LocalSystem: same interface, same observable
// behaviour, reached over NDJSON instead of node:fs.
//
// THE THREE PRIMITIVES ARE ALL THE PROVIDER OWES: `exec`, `readFile`,
// `writeFile`. Everything else on `System` is DERIVED here from `exec` —
// `stat -c`, `find -printf`, `mkdir -p`, `rm -rf`, `unlink`, `realpath -e`,
// `chmod` — which is what shrinks the contract a third party has to implement
// from fifteen operations to three. The cost is that structured errors become
// text: src/systems/protocol.ts's `classifyStderr` owns that translation, and
// an unmatched failure surfaces raw rather than being guessed at.
//
// `lstat`, `readDir` and `readDirs` are the exception: a provider advertising
// `listEntries` is asked with that request instead, and `#lookups` is the one
// place the two routes part.
//
// NO `env` FIELD IS EVER PUT ON A FRAME unless a caller named one. Every
// command — cc's own plumbing and a caller's alike — runs in THE PROVIDER'S
// OWN ENVIRONMENT, which is the far side's: its PATH, its HOME, its toolchain. A
// variable a command needs travels in argv through `env(1)`, which ADDS to that
// environment; the derivations ship `LC_ALL=C` that way so the strerror() text
// `classifyStderr` matches on stays untranslated. When a caller does name `env`
// it REPLACES the environment, exactly as node's spawn does, because the local
// and wire implementations of one primitive cannot differ on what an option
// means.
//
// A caller's `envOverlay` IS THAT SAME MECHANISM, never a frame `env`: it rides
// as `env(1)` assignments in front of an argv command or as `export` lines in
// front of a shell string (src/systems/execWrap.ts), so it adds to the
// target's environment exactly as the derivations' `LC_ALL=C` does.

import { randomBytes } from 'node:crypto';
import {
  CHUNK_BYTES, MAX_FILE_BYTES, NO_CAPABILITIES, PTY_INPUT_WINDOW_BYTES, PTY_WINDOW_BYTES, SystemError, classifySpawnError, execFailure, isSystemErrorCode,
  readRemoteList, type AnyFrame, type Capabilities, type ClientFrame, type ListEntriesPath, type SystemErrorCode,
} from './protocol.ts';
import { ListEntriesReader, toLstat, toReadDir, toReadDirs, type ListAnswer } from './listEntries.ts';
import { ExecOutputCollector } from './execCollector.ts';
import { argvWrapper, assertEnvOverlay, shellWithPrelude, unwrapResult } from './execWrap.ts';
import { NO_ADVERTISEMENT, validateAdvertisement, type MirrorAdvertisement } from './mirror.ts';
import { ProviderConnection, type ConnectionOptions, type Handshake } from './providerConnection.ts';
import { ProviderShell, type ShellExecOptions, type ShellHost } from './providerShell.ts';
import { closingTailMatches } from './shellFraming.ts';
import {
  READ_DIRS_MAX_BYTES, READ_DIRS_MAX_ENTRIES, kindFromMode, msFromFindStamp, requireAbsolute, typeBitsFor,
} from './system.ts';
import {
  InputGauge, TerminalSlots, assertDims, openCancelled, systemNoPty, toBuffer, validateTerminalSpec,
  type Terminal, type TerminalEnd, type TerminalHandlers, type TerminalSpec,
} from './terminal.ts';
import type {
  ExecOptions, ExecResult, ExecSpec, PublishesRemoteChanges, ReadDirsRequest, ReadDirsResult, RemoteChange, System, SystemDirent,
  SystemEntryKind, SystemLstat, SystemStat, WriteFileOptions,
} from './system.ts';

// Extra time cc waits for an `exit` frame past the deadline the provider was
// given, before declaring the operation timed out itself. The provider owns the
// timeout; this only stops a WEDGED provider from turning a bounded command
// into an unbounded wait.
//
// EXPORTED so a test can COMPUTE the abandon bound rather than restate it: the
// bound is `opts.timeoutMs + EXEC_TIMEOUT_SLACK_MS` and it is reported to the
// caller as `ExecResult.abandonedAfterMs`, so a test that hardcoded the sum
// would pin the wrong thing the first time either half moved.
export const EXEC_TIMEOUT_SLACK_MS = 5_000;

// THE CEILING ON EVERY OPERATION THE CALLER DID NOT BOUND ITSELF.
//
// A provider that completes the handshake and then goes mute would otherwise
// wedge a caller for ever — with no ETRANSPORT, no refusal, just a promise that
// never settles. That is reachable from project listing and git status, which
// run at boot, and it is not a bound the caller can supply: `runGit` and the
// derived operations deliberately carry no timeout, because locally there is
// nothing to time out against.
//
// A liveness fence, not a performance budget: it has to sit above the slowest
// legitimate operation cc issues so it can never turn a slow answer into a
// wrong one. MEASURED: the slowest unbounded operation is a
// `git worktree add` checking out a 100k-file repo, ~3.7 s; `git worktree
// remove --force` and an `rm -rf` of the same tree are ~1.2 s and ~0.9 s, and
// every other unbounded operation measured under half a second. 60 s is 16x
// the worst of them.
//
// SIZE FENCES COVER SOME OF THEM, NOT ALL — the distinction matters, because
// for the uncovered ones this ceiling is the ONLY bound. `readFile`/`writeFile`
// are capped by MAX_FILE_BYTES, `runGit` by GIT_OUTPUT_LIMIT_BYTES, and the
// session-root listing by its own fence; but `#derive` passes no
// `maxBufferBytes` (nor `cap`/`headCapBytes`), and ExecOutputCollector fences
// only when one is given (src/systems/execCollector.ts), so no §7 derivation is
// output-fenced. `readDir` is the one whose output scales with its target — a
// `find -maxdepth 1` over a directory with very many entries accumulates in
// cc's own process, and only time stops it.
//
// NOT a clone: nothing reaches `exec` by that route — cloning is cc-level and
// local, through `runGitLive`'s own CLONE_TIMEOUT_MS.
//
// ORCH_OP_TIMEOUT_MS is the knob for the case those measurements do not cover:
// a real transport's per-frame latency, a cold cache, a network filesystem, or
// a tree large enough to push a checkout or an `rm -rf` past the bound. Raise
// it there rather than editing this number.
//
// EXPORTED so a test can pin the value. `bindRemote` passes the field on as a
// constructor argument rather than exposing it, and ViewOptions is not
// exported, so nothing outside this class can read what a handle was built
// with. Injectable so a test can assert the fence without waiting for it.
export const DEFAULT_OP_TIMEOUT_MS = Number(process.env.ORCH_OP_TIMEOUT_MS) || 60_000;

export interface ProviderSystemOptions extends ConnectionOptions {
  id: string;
  // The target this handle is bound to. Omit for the provider's own default.
  remoteId?: string | null;
  // Ceiling for an operation the caller did not bound. Tests shrink it.
  defaultOpTimeoutMs?: number;
  // Open terminals on this provider pipe, shared with every bound view. Tests
  // shrink it.
  maxTerminals?: number;
}

// The operations `listEntries` can answer in place of a command.
type Lookups = Pick<System, 'lstat' | 'readDir' | 'readDirs'>;

// What a BOUND VIEW is built from: the OWNER's live connection rather than a
// launch spec. Not exported — `bindRemote` is the only way to make one, because
// a second handle that shared a connection without being marked as a view would
// kill the provider out from under every other target on `dispose()`.
interface ViewOptions {
  id: string;
  remoteId: string;
  defaultOpTimeoutMs: number;
  conn: ProviderConnection;
  terminals: TerminalSlots;
}

export class ProviderSystem implements System, ShellHost, PublishesRemoteChanges {
  readonly id: string;
  readonly remoteId: string | null;
  readonly #conn: ProviderConnection;
  readonly #defaultOpTimeoutMs: number;
  // ONE CAP PER PROVIDER PIPE: an owner's slots are every bound view's, since
  // every terminal on them shares the one connection.
  readonly #terminals: TerminalSlots;
  // Whether this handle OWNS the connection. False for a bound view, which
  // shares the owner's — one endpoint, many targets, one process.
  readonly #owns: boolean;
  // The handshake this view's remote was last confirmed against. Object
  // identity is the connection GENERATION: ProviderConnection replaces it on
  // every successful re-handshake, so a provider restart re-probes and nothing
  // else does.
  #probedAgainst: Handshake | null = null;
  // The same generation key for the mirror advertisement, kept separate from
  // #probedAgainst because the two probes are independent and either may run
  // without the other.
  #mirrorAgainst: Handshake | null = null;
  #mirror: MirrorAdvertisement | null = null;
  // THIS HANDLE'S SUBSCRIBERS — per handle, so per `(system, remoteId)`
  // binding: a bound view is its own handle, and another remote behind the same
  // connection is another machine (`PublishesRemoteChanges`, system.ts).
  readonly #changeListeners = new Set<(change: RemoteChange) => void>();

  constructor(opts: ProviderSystemOptions | ViewOptions) {
    this.id = opts.id;
    this.remoteId = opts.remoteId ?? null;
    if ('conn' in opts) {
      this.#owns = false;
      this.#conn = opts.conn;
      this.#defaultOpTimeoutMs = opts.defaultOpTimeoutMs;
      this.#terminals = opts.terminals;
      return;
    }
    const { id: _id, remoteId: _remoteId, defaultOpTimeoutMs, maxTerminals, ...connOpts } = opts;
    this.#owns = true;
    this.#defaultOpTimeoutMs = defaultOpTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
    this.#terminals = new TerminalSlots(maxTerminals);
    this.#conn = new ProviderConnection(connOpts);
  }

  // A handle onto ANOTHER target of the same endpoint, sharing this one's
  // connection. Multiplexing already carries it: every operation is addressed
  // by a per-connection id, and the remote is a property of the OPERATION, not
  // of the channel — so many targets need one process, not one each.
  bindRemote(remoteId: string): ProviderSystem {
    return new ProviderSystem({
      id: this.id, remoteId, defaultOpTimeoutMs: this.#defaultOpTimeoutMs, conn: this.#conn,
      terminals: this.#terminals,
    });
  }

  onRemoteChange(listener: (change: RemoteChange) => void): () => void {
    this.#changeListeners.add(listener);
    return () => { this.#changeListeners.delete(listener); };
  }

  // ON SETTLE, WHETHER THE WRITE LANDED OR NOT: a failed or timed-out write may
  // still have changed the tree, and a spurious invalidation costs one re-ask.
  // Published BEFORE the caller's own continuation runs, so a subscriber's next
  // question is already a miss.
  async #published<T>(p: string, op: Promise<T>): Promise<T> {
    try { return await op; }
    finally {
      for (const l of [...this.#changeListeners]) {
        try { l({ paths: [p] }); }
        catch (e) { console.warn(`system ${this.id}: a remote-change subscriber threw for '${p}': ${e instanceof Error ? e.message : String(e)}`); }
      }
    }
  }

  // The negotiated contract. Null until the first operation connects.
  get handshake(): Handshake | null { return this.#conn.handshake; }

  async connect(): Promise<Handshake> { return this.#conn.ensureUp(); }

  dispose(): void {
    // A VIEW DOES NOT OWN THE CONNECTION: disposing one leaves the process
    // serving every other target on it. Only the owner's dispose kills the
    // provider.
    if (this.#owns) this.#conn.dispose();
  }

  // Ask the provider ONE question — do you serve this remote? — and accept only
  // one answer as no.
  //
  // ENOREMOTE is the sole failure. EACCES, ENOENT, a non-zero exit and a
  // timeout are all PASSES, because each of them is the provider answering
  // ABOUT that remote, which is itself proof it serves it. That is what lets
  // the probe be a fixed `true` at `/`: cc has no generic notion of a remote's
  // root — that is emulation detail, not protocol — so there is no path every
  // provider would accept, and `/` is chosen precisely because cc has no
  // expectation about it.
  async assertRemoteKnown(): Promise<void> {
    if (this.remoteId === null) return;
    const hs = await this.#conn.ensureUp();
    if (!hs.capabilities.remotes) {
      throw new SystemError(
        'EUNSUPPORTED',
        `system '${this.id}' is served by ${hs.provider}, which does not support named remotes`,
      );
    }
    if (this.#probedAgainst === hs) return;
    const r = await this.#exec({ argv: ['true'] }, { cwd: '/', stdin: 'ignore' }, null);
    if (r.spawnErrorCode === 'ENOREMOTE') {
      throw new SystemError('ENOREMOTE', `system '${this.id}' does not serve remote '${this.remoteId}': ${r.spawnError}`);
    }
    this.#probedAgainst = hs;
  }

  // ── The mirror advertisement ───────────────────────────────────────

  // What this target says about how much of its filesystem cc mirrors.
  //
  // MEMOISED ON THE HANDSHAKE OBJECT — the same mechanism assertRemoteKnown
  // uses, and for the same reason: object identity IS the connection
  // generation, so this costs one round trip per connection and re-asks after a
  // provider restart, when the answer really can have changed.
  //
  // DELIBERATELY NOT FOLDED INTO assertRemoteKnown, whose ENOREMOTE means the
  // same thing. Both memoise on the same key, so the cost is two round trips
  // per connection generation rather than per operation, and the two probes
  // have different absent-behaviours: one refuses, this one shrugs.
  async mirror(): Promise<MirrorAdvertisement> {
    const hs = await this.#conn.ensureUp();
    // THE GATE. A provider that never heard of this frame gets `false` from
    // readCapabilities and is never sent one — byte-identical wire traffic to
    // before the frame existed.
    if (!hs.capabilities.remoteDescriptors) return NO_ADVERTISEMENT;
    if (this.#mirrorAgainst === hs && this.#mirror !== null) return this.#mirror;
    let raw: { mirrorRoot?: unknown; exclude?: unknown };
    try {
      raw = await this.#request<{ mirrorRoot?: unknown; exclude?: unknown }>('m', (id) => ({
        type: 'describeRemote', id, ...this.#binding(),
      }), (_id, f, resolve) => {
        if (f.type === 'remoteDescriptor') resolve({ mirrorRoot: f.mirrorRoot, exclude: f.exclude });
      });
    } catch (e) {
      // BELT AND BRACES: a provider that advertises the capability and then
      // refuses the frame is a provider that advertises nothing, not a failed
      // spawn. Any other failure — a dead transport, an unknown remote — is the
      // caller's to see.
      if (e instanceof SystemError && e.code === 'EUNSUPPORTED') return NO_ADVERTISEMENT;
      throw e;
    }
    const advertisement = validateAdvertisement(this.id, raw);
    this.#mirrorAgainst = hs;
    this.#mirror = advertisement;
    return advertisement;
  }

  // ── Remote enumeration ─────────────────────────────────────────────

  // The remoteIds the provider is configured to route to (§2.2), or `null`
  // when it does not advertise `remoteListing` — and then the frame is NEVER
  // SENT. Asked of the provider, not of a target, so it is sent on whatever
  // handle it is called on and carries no `remoteId`.
  //
  // Every failure REJECTS; none of them reads as `[]`. Unlike `mirror()`, an
  // advertiser's EUNSUPPORTED is not caught: an absent advertisement has a safe
  // default and a list has none, so a provider that broke its own
  // advertisement is a failed enumeration, not one configured for nothing. The
  // same goes for the backstop's ETIMEDOUT, a dead transport, and a list
  // `readRemoteList` refuses.
  //
  // NOT MEMOISED: each answer is a snapshot of the provider's configuration,
  // which can change without a restart.
  async listRemotes(): Promise<string[] | null> {
    const hs = await this.#conn.ensureUp();
    // THE GATE.
    if (!hs.capabilities.remoteListing) return null;
    return this.#request<string[]>('l', (id) => ({ type: 'listRemotes', id }), (_id, f, resolve, fail) => {
      if (f.type !== 'remoteList') return;
      const r = readRemoteList({ remotes: f.remotes });
      if (r.ok) resolve(r.remoteIds);
      else {
        fail(Object.assign(
          new Error(`system '${this.id}' answered listRemotes with a list cc will not believe: ${r.reason}`),
          { code: 'REMOTE_LIST_INVALID' },
        ));
      }
    });
  }

  // ── exec: the primitive ────────────────────────────────────────────
  //
  // NEVER REJECTS, matching runGroupedCommand: every failure mode — a missing
  // binary, a timeout, a dead provider — resolves to a result. Callers branch on
  // `spawnError` / `timedOut` / `code`, and one of them throwing instead would
  // be a behaviour difference between the two implementations of one primitive.
  //
  // THE RULE IS IN THIS MODULE'S HEADER. What it buys: cc's environment names
  // paths on cc's machine, so sending it makes the target's own PATH, HOME and
  // toolchain unreachable from the far side, and hands everything cc holds —
  // a live session token among it — to every process the target runs.
  //
  // A BUFFER `stdin` OR AN `envOverlay` WRAPS THE COMMAND (src/systems/execWrap.ts),
  // here and not in #exec, so cc's own derivations and the redirected shell —
  // which reach #exec directly — are never touched by it. Absent both, this is
  // the plain path, byte-identical on the wire to before the options existed.
  async exec(spec: ExecSpec, opts: ExecOptions): Promise<ExecResult> {
    requireAbsolute('exec', 'cwd', opts.cwd);
    const overlay = opts.envOverlay && Object.keys(opts.envOverlay).length > 0 ? opts.envOverlay : undefined;
    if (overlay) assertEnvOverlay(overlay);
    // An EMPTY Buffer is EOF, which is what 'ignore' already gives — and it
    // saves the staging round trip.
    const input = Buffer.isBuffer(opts.stdin) && opts.stdin.length > 0 ? opts.stdin : null;
    const stdin = Buffer.isBuffer(opts.stdin) ? 'ignore' as const : opts.stdin;
    if (!input && !overlay) return this.#exec(spec, { ...opts, stdin }, opts.env ?? null);

    const started = Date.now();
    let stdinPath: string | undefined;
    if (input) {
      // Exclusive and 0600 under a random name: nothing else can already be
      // there, and nobody else can read the caller's bytes while they wait.
      const staged = `/tmp/cc-stdin-${randomBytes(16).toString('hex')}`;
      // The unpublished write: a staging file is cc's own plumbing, not a
      // change to the tree anyone reads.
      try { await this.#writeBytes('writeFileBytes', staged, input, { exclusive: true, mode: 0o600 }); }
      catch (e) {
        const code = e instanceof SystemError ? e.code : undefined;
        // A partial write may have left the file; EEXIST would mean it is not
        // ours, so that one is never removed.
        if (code !== 'EEXIST') this.#removeStaged(staged);
        // `exec` never rejects: a staging failure is a command that never
        // started, and a dead transport is flagged as one.
        return new ExecOutputCollector({ encoding: opts.encoding }, () => {}).result(1, {
          timedOut: false,
          spawnError: `exec: could not stage stdin at ${staged} on system '${this.id}': ${e instanceof Error ? e.message : String(e)}`,
          ...(code === 'ETRANSPORT' ? { transportFailure: true as const } : code ? { spawnErrorCode: code } : {}),
          durationMs: Date.now() - started,
        });
      }
      stdinPath = staged;
    }
    const nonce = randomBytes(16).toString('hex');
    const wrapped: ExecSpec = 'shell' in spec
      ? { shell: shellWithPrelude(spec.shell, { envOverlay: overlay, stdinPath, nonce }) }
      : { argv: argvWrapper(spec.argv, { envOverlay: overlay, stdinPath, nonce }) };
    const r = unwrapResult(
      await this.#exec(wrapped, { ...opts, stdin: input ? 'ignore' : stdin, envOverlay: undefined }, opts.env ?? null),
      nonce, 'shell' in spec ? 'sh' : spec.argv[0],
    );
    // The wrapper unlinks the file before the command starts, so a clean exit
    // needs nothing. Any other outcome may have stopped short of that `rm`.
    if (stdinPath && (r.code !== 0 || r.spawnError || r.timedOut || r.transportFailure)) {
      this.#removeStaged(stdinPath);
    }
    return r;
  }

  // BEST-EFFORT AND NOT AWAITED: a dead provider would otherwise add an op
  // timeout to the caller's answer for a file that is only litter. What still
  // leaks — a provider dying between the write and the wrapper's `rm` — is a
  // documented known limitation (docs/plugins/runtime.md → Host exec).
  #removeStaged(p: string): void {
    // Through the PUBLIC removal, so it publishes the staging path — a
    // harmless invalidation, and only after a command that did not exit
    // cleanly (the wrapper unlinks the file itself otherwise).
    this.removeEntry(p).catch((e: unknown) => {
      console.warn(`exec: could not remove staged stdin ${p} on system ${this.id}: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  // `fileOp` is a parameter rather than an option, so no caller outside this
  // class can mark a command of its own.
  async #exec(spec: ExecSpec, opts: ShellExecOptions, env: NodeJS.ProcessEnv | null, fileOp = false): Promise<ExecResult> {
    const started = Date.now();
    let hs: Handshake;
    try { hs = await this.#conn.ensureUp(); }
    catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // TRANSPORT: cc never reached the far side. Flagged as such rather than
      // left to be classified from `msg`, which embeds the provider's own
      // dying stderr and may name any errno at all.
      return new ExecOutputCollector({ encoding: opts.encoding }, () => {}).result(1, {
        timedOut: false, spawnError: msg, transportFailure: true, durationMs: Date.now() - started,
      });
    }
    // THE WIRE-LEVEL BACKSTOP for row 3 of the capability matrix. The named
    // HTTP refusal is raised at resolution (src/systems/registry.ts) and is
    // what a user sees; this is what guarantees the FIELD NEVER GOES OUT even
    // if a handle is bound some other way. Reported as a command that never
    // started rather than thrown, because `exec` never rejects.
    if (this.remoteId !== null && !hs.capabilities.remotes) {
      return new ExecOutputCollector({ encoding: opts.encoding }, () => {}).result(1, {
        timedOut: false,
        spawnError: `system '${this.id}' is served by ${hs.provider}, which does not support named remotes`,
        spawnErrorCode: 'EUNSUPPORTED',
        durationMs: Date.now() - started,
      });
    }
    const id = this.#conn.nextId('e');
    return new Promise<ExecResult>((resolve) => {
      let settled = false;
      // ONE SCAN PER STREAM, and the AND of the two is what settles the call —
      // cc's framing writes a closing sentinel to stdout and to stderr, and
      // ProviderShell's parse needs BOTH (measured:
      // stdout at 87 ms, stderr at 88 ms). Absent unless the caller named a
      // marker, which only the redirected shell does.
      const scan = opts.completeMarker === undefined ? null : {
        out: new ClosingLineScan(opts.completeMarker, 'out'),
        err: new ClosingLineScan(opts.completeMarker, 'err'),
      };
      const collector = new ExecOutputCollector(scan === null ? opts : {
        ...opts,
        // AFTER the caller's own hook and AFTER the collector's caps, which is
        // where `onChunk` already sits: the scan must see exactly the text the
        // result will be parsed from, or the two could disagree about whether
        // the frame arrived.
        onChunk: (text: string, which: 'out' | 'err') => {
          opts.onChunk?.(text, which);
          scan[which].push(text);
          if (scan.out.seen && scan.err.seen) settleOnMarker();
        },
      }, () => {
        // The max-buffer fence fired: kill the command, then wait for the exit
        // frame so the result still reports what actually happened.
        this.#conn.send({
          type: 'signal', id, signal: 'SIGTERM', processGroup: hs.capabilities.processGroupSignal,
        });
      });
      const finish = (code: number, extra: {
        timedOut: boolean; spawnError?: string; spawnErrorCode?: SystemErrorCode;
        transportFailure?: true; descendantsMaySurvive?: boolean; abandonedAfterMs?: number;
      }): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        this.#conn.close(id);
        resolve(collector.result(code, { ...extra, durationMs: Date.now() - started }));
      };

      // THE COMMAND'S OUTPUT IS OVER, on both streams, and that is the whole of
      // what cc needs — the `exit` frame may never come at all, because a
      // backgrounded job holds the command's stdout pipe open and a provider
      // that reports exit at stream-close therefore never reports it.
      //
      // `detach` and NOT `close`: the operation is finished, the background job
      // is not, and killing it here would diverge from what a local Bash call
      // leaves behind. Without the frame the provider keeps the exec open with
      // its own timer armed, and when that fires it reaps the survivor WHERE IT
      // HAS GROUP REACH — measured: gone under
      // `processGroupSignal`, alive without it. So the frame also closes a
      // divergence between the two shipped capability configurations, rather
      // than only sparing a job the timer would otherwise always have killed.
      //
      // `code: 0` is not the command's code and is never read as one: the
      // caller that passes a marker reads the code out of its own sentinel.
      const settleOnMarker = (): void => {
        if (settled) return;
        this.#conn.send({ type: 'detach', id });
        finish(0, { timedOut: false });
      };

      // Cancellation: `close` is the provider's instruction to kill the command
      // hard (docs/systems-protocol.md), which is the same lever the abandon
      // timer below pulls. The result still resolves — `exec` never rejects —
      // and the caller decides what an aborted command means.
      const onAbort = () => {
        this.#conn.send({ type: 'close', id });
        finish(130, { timedOut: false, descendantsMaySurvive: !hs.capabilities.processGroupSignal });
      };
      if (opts.signal) {
        if (opts.signal.aborted) queueMicrotask(onAbort);
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      // ARMED UNCONDITIONALLY. When the caller named a deadline the provider
      // owns it and this is only slack; when the caller named none, this is the
      // whole bound, and without it a mute provider is an unbounded wait.
      // Abandoning sends `close`, which is the provider's instruction to kill
      // the command — so cc does not need to have sent a `timeoutMs` for the
      // command to actually stop.
      //
      // IT STAYS even though a redirected command now settles on its own
      // sentinel: a command that produces NO sentinel at all — the shell died,
      // the provider wedged — is a different failure mode, not a redundant
      // guard.
      //
      // The bound is REPORTED, not just enforced: it is longer than the
      // deadline the provider was given, so a caller that named the provider's
      // deadline in its own message told the worker it had waited a time it had
      // not.
      const abandonAfterMs = opts.timeoutMs === undefined
        ? this.#defaultOpTimeoutMs
        : opts.timeoutMs + EXEC_TIMEOUT_SLACK_MS;
      const timer = setTimeout(() => {
        this.#conn.send({ type: 'close', id });
        finish(124, {
          timedOut: true, abandonedAfterMs: abandonAfterMs,
          descendantsMaySurvive: !hs.capabilities.processGroupSignal,
        });
      }, abandonAfterMs);
      timer.unref?.();

      this.#conn.open(id, {
        frame: (f) => {
          if (f.type === 'stdout' || f.type === 'stderr') {
            collector.push(f.type === 'stdout' ? 'out' : 'err', decodeData(f));
          } else if (f.type === 'exit') {
            finish(typeof f.code === 'number' ? f.code : 1, {
              timedOut: f.timedOut === true,
              descendantsMaySurvive: f.descendantsMaySurvive === true,
            });
          } else if (f.type === 'error') {
            // An error frame on an exec id means the command NEVER STARTED. Its
            // CODE is kept beside the message: the far side answered, so its own
            // classification is the answer, and re-deriving one from the prose
            // loses every reason that has no errno in its wording.
            finish(1, {
              timedOut: false, spawnError: frameMessage(f),
              ...(isSystemErrorCode(f.code) ? { spawnErrorCode: f.code } : {}),
            });
          }
        },
        // TRANSPORT: the connection went away mid-command — see the ensureUp
        // path above. The `error` FRAME beside it is the other kind: the far
        // side answering about the command, which keeps FS classification.
        down: (err) => finish(1, { timedOut: false, spawnError: err.message, transportFailure: true }),
      });
      this.#conn.send(execFrame(id, this.remoteId, spec, opts, env, fileOp));
    });
  }

  // ── readFile / writeFile: the other two primitives ─────────────────

  async readFile(filePath: string): Promise<string> {
    requireAbsolute('readFile', 'path', filePath);
    const { data } = await this.#read(filePath, {});
    return data.toString('utf8');
  }

  async readFileBytes(filePath: string, { length }: { length?: number } = {}): Promise<Buffer> {
    requireAbsolute('readFileBytes', 'path', filePath);
    const { data } = await this.#read(filePath, length === undefined ? {} : { length });
    return data;
  }

  async writeFile(filePath: string, data: string, opts: WriteFileOptions = {}): Promise<void> {
    // THE ONE PLACE A STRING BECOMES BYTES, and it is here rather than deeper
    // because it is the only lossy step on this path: everything below carries
    // base64 of whatever Buffer it is handed.
    return this.#published(filePath, this.#writeBytes('writeFile', filePath, Buffer.from(data, 'utf8'), opts));
  }

  // THE BINARY-SAFE WRITE — the whole of it, and it needs nothing from a
  // provider. The wire already carries base64 of raw bytes in `data` frames;
  // the only thing that ever mangled a NUL or a 0xFF was cc's own
  // `Buffer.from(data, 'utf8')` on the way in.
  async writeFileBytes(filePath: string, data: Buffer, opts: WriteFileOptions = {}): Promise<void> {
    return this.#published(filePath, this.#writeBytes('writeFileBytes', filePath, data, opts));
  }

  async #writeBytes(op: string, filePath: string, buf: Buffer, opts: WriteFileOptions): Promise<void> {
    requireAbsolute(op, 'path', filePath);
    if (opts.atomic && opts.exclusive) {
      // Same refusal as LocalSystem: an atomic write ends in a rename, which
      // overwrites by definition, so the combination has no honest meaning.
      throw new Error(`${op}: atomic and exclusive are mutually exclusive`);
    }
    if (buf.length > MAX_FILE_BYTES) {
      throw new SystemError('EFBIG', `${op} '${filePath}': ${buf.length} bytes exceeds the ${MAX_FILE_BYTES}-byte protocol cap`);
    }
    await this.#request<void>('w', (id) => ({
      type: 'writeFile', id, ...this.#binding(), path: filePath,
      ...(opts.mode === undefined ? {} : { mode: opts.mode & 0o7777 }),
      ...(opts.atomic ? { atomic: true } : {}),
      ...(opts.exclusive ? { exclusive: true } : {}),
    }), (_id, f, resolve) => {
      if (f.type === 'writeFileResult') resolve();
    }, (id) => {
      let seq = 0;
      for (let at = 0; at < buf.length; at += CHUNK_BYTES) {
        this.#conn.send({
          type: 'data', id, seq: seq++,
          dataB64: buf.subarray(at, at + CHUNK_BYTES).toString('base64'),
        });
      }
      this.#conn.send({ type: 'end', id });
    });
  }

  async #read(filePath: string, range: { length?: number }): Promise<{ data: Buffer; stat: { size: number; mode: number; isBinary: boolean } }> {
    const chunks: Buffer[] = [];
    let meta: { size: number; mode: number; isBinary: boolean } | null = null;
    // THE FENCE ON WHAT CC KEEPS, which is a different question from the length
    // cc ASKS for. `length` is validated up front, but the accumulation below
    // happens in cc's own heap and a provider is not trusted to honour a bound
    // it was merely told — nor can it, for a file that grew since the stat. A
    // caller's own cap (the file bridge's 1 MB, say) protects the WORKER; this
    // protects the orchestrator, and every other session on it.
    const fence = Math.min(range.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES);
    let kept = 0;
    const data = await this.#request<Buffer>('r', (id) => ({
      type: 'readFile', id, ...this.#binding(), path: filePath, ...(range.length === undefined ? {} : { length: range.length }),
    }), (id, f, resolve, fail) => {
      if (f.type === 'readFileResult') {
        meta = {
          size: typeof f.size === 'number' ? f.size : 0,
          mode: typeof f.mode === 'number' ? f.mode : 0,
          isBinary: f.isBinary === true,
        };
      } else if (f.type === 'data') {
        const chunk = decodeData(f);
        kept += chunk.length;
        if (kept > fence) {
          // `close` tells the provider to stop; the refusal is what the caller
          // sees, because a clipped read reported as success is the failure this
          // whole taxonomy exists to avoid.
          this.#conn.send({ type: 'close', id });
          fail(new SystemError('EFBIG', `readFile '${filePath}': the provider sent more than ${fence} bytes`));
          return;
        }
        chunks.push(chunk);
      } else if (f.type === 'end') {
        resolve(Buffer.concat(chunks));
      }
    });
    return { data, stat: meta ?? { size: data.length, mode: 0, isBinary: false } };
  }

  // One request/response operation over the multiplexed channel. `onFrame`
  // resolves; an `error` frame rejects with its taxonomy code; a dead channel
  // rejects with ETRANSPORT.
  async #request<T>(
    prefix: string,
    open: (id: string) => ClientFrame,
    // `fail` is for an operation that must refuse on a frame the provider was
    // entitled to send — a payload past the consumer's own fence — as opposed to
    // an `error` frame, which #request answers itself. Both go through the same
    // `done()`, so the id is closed exactly once either way.
    onFrame: (id: string, f: AnyFrame, resolve: (v: T) => void, fail: (e: Error) => void) => void,
    afterOpen?: (id: string) => void,
  ): Promise<T> {
    const hs = await this.#conn.ensureUp();
    // The backstop again — see #exec. These two DO reject, so here it throws.
    if (this.remoteId !== null && !hs.capabilities.remotes) {
      throw new SystemError(
        'EUNSUPPORTED',
        `system '${this.id}' is served by ${hs.provider}, which does not support named remotes`,
      );
    }
    const id = this.#conn.nextId(prefix);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#conn.send({ type: 'close', id });
        this.#conn.close(id);
        fn();
      };
      // The same fence `exec` carries. readFile and writeFile have no
      // caller-supplied deadline anywhere in cc, so without this a provider
      // that answers nothing leaves them pending for ever.
      const timer = setTimeout(() => done(() => reject(new SystemError(
        'ETIMEDOUT',
        `the provider did not answer a '${prefix}' operation within ${this.#defaultOpTimeoutMs}ms`,
      ))), this.#defaultOpTimeoutMs);
      timer.unref?.();
      this.#conn.open(id, {
        frame: (f) => {
          if (f.type === 'error') {
            done(() => reject(new SystemError(
              isSystemErrorCode(f.code) ? f.code : 'EUNKNOWN',
              frameMessage(f),
              { exitCode: typeof f.exitCode === 'number' ? f.exitCode : null, stderr: typeof f.stderr === 'string' ? f.stderr : null },
            )));
            return;
          }
          onFrame(id, f, (v) => done(() => resolve(v)), (e) => done(() => reject(e)));
        },
        down: (err) => done(() => reject(err)),
      });
      this.#conn.send(open(id));
      afterOpen?.(id);
    });
  }

  // ── openTerminal: the pty exec (§5) ───────────────────────────────
  //
  // THE ONE OPERATION THE BACKSTOP DOES NOT BOUND FOR LIFE. Only the OPEN is
  // bounded — `exec` to `ptyStarted`, at the op ceiling. After that a terminal
  // lives until its owner closes it, its program exits, or the connection dies.
  //
  // CREDIT FLOW CONTROL keeps one flooding terminal from starving git on the
  // same pipe: the provider holds at most PTY_WINDOW_BYTES unacked, and cc acks
  // each chunk only once it has been handed to `onData` — never while paused.
  // cc ENFORCES the window too, since it is what bounds `held`: a provider past
  // it has its terminal closed and ended `failed` EPROTO.
  //
  // INPUT CREDIT is the same in the other direction: cc has at most
  // PTY_INPUT_WINDOW_BYTES of `input` uncredited, the provider grants
  // `inputAck` as the bytes are written into the terminal, and the rest of a
  // write waits in `pendingInput` — so a program that stops reading stops cc
  // sending, and `write` reports it. A grant past what cc sent is EPROTO, the
  // same way. A provider that never grants freezes the keyboard and nothing
  // else: cc never fails a terminal for missing credit.
  async openTerminal(spec: TerminalSpec, handlers: TerminalHandlers): Promise<Terminal> {
    validateTerminalSpec(spec);
    let hs: Handshake;
    try { hs = await this.#conn.ensureUp(); }
    catch (e) {
      throw new SystemError('ETRANSPORT',
        `openTerminal: system '${this.id}' cannot be reached: ${e instanceof Error ? e.message : String(e)}`);
    }
    // THE GATE: a provider without the capability never receives a pty exec or
    // any of its follow-on frames. One that predates `pty` would ignore the
    // field and run the program with no terminal.
    if (!hs.capabilities.pty) throw systemNoPty(this.id, hs.provider);
    // The remotes backstop, as in #exec.
    if (this.remoteId !== null && !hs.capabilities.remotes) {
      throw new SystemError('EUNSUPPORTED',
        `system '${this.id}' is served by ${hs.provider}, which does not support named remotes`);
    }
    if (spec.signal?.aborted) throw openCancelled();
    const release = this.#terminals.acquire(this.id);
    const id = this.#conn.nextId('t');
    return new Promise<Terminal>((resolve, reject) => {
      let started = false;
      // The id is closed, the slot released: nothing more goes on the wire.
      let wireDone = false;
      // `onExit` has been called.
      let reported = false;
      let paused = false;
      const held: Buffer[] = [];
      // Bytes received and not yet acked. cc has sent every ack it counts, so a
      // provider within its window can never put this above PTY_WINDOW_BYTES.
      let unacked = 0;
      // An end that arrived while paused, delivered after the held chunks.
      let pendingEnd: TerminalEnd | null = null;
      // Input not yet sent, and the credit to send it with.
      const pendingInput: Buffer[] = [];
      let inputCredit = PTY_INPUT_WINDOW_BYTES;
      const gauge = new InputGauge(() => { if (!reported) handlers.onDrain?.(); });

      const finishWire = (): void => {
        if (wireDone) return;
        wireDone = true;
        clearTimeout(timer);
        this.#conn.close(id);
        release();
        spec.signal?.removeEventListener('abort', onAbort);
      };
      const report = (e: TerminalEnd): void => {
        finishWire();
        if (reported) return;
        if (paused || held.length > 0) { pendingEnd = e; return; }
        reported = true;
        handlers.onExit(e);
      };
      const fail = (error: SystemError): void => {
        if (started) { report({ kind: 'failed', error }); return; }
        if (wireDone) return;
        finishWire();
        reject(error);
      };
      const deliver = (chunk: Buffer): void => {
        handlers.onData(chunk);
        unacked -= chunk.length;
        if (!wireDone) this.#conn.send({ type: 'ack', id, bytes: chunk.length });
      };
      const sendInput = (): void => {
        while (!wireDone && inputCredit > 0 && pendingInput.length > 0) {
          const head = pendingInput[0] as Buffer;
          const n = Math.min(head.length, CHUNK_BYTES, inputCredit);
          this.#conn.send({ type: 'input', id, dataB64: head.subarray(0, n).toString('base64') });
          inputCredit -= n;
          if (n === head.length) pendingInput.shift();
          else pendingInput[0] = head.subarray(n);
        }
      };
      // The provider broke a credit rule: its terminal is closed and ended
      // `failed` at once, paused or not, delivering nothing it held.
      const breach = (error: SystemError): void => {
        this.#conn.send({ type: 'close', id });
        if (!started) { fail(error); return; }
        finishWire();
        held.length = 0;
        pendingEnd = null;
        if (!reported) {
          reported = true;
          handlers.onExit({ kind: 'failed', error });
        }
      };

      const timer = setTimeout(() => {
        if (started || wireDone) return;
        this.#conn.send({ type: 'close', id });
        fail(new SystemError('ETIMEDOUT',
          `openTerminal: the provider did not start the terminal within ${this.#defaultOpTimeoutMs}ms`));
      }, this.#defaultOpTimeoutMs);
      timer.unref?.();

      const terminal: Terminal = {
        write: (data) => {
          if (wireDone) return true;
          const buf = toBuffer(data);
          if (buf.length > 0) pendingInput.push(buf);
          sendInput();
          return gauge.accept(buf.length);
        },
        resize: (cols, rows) => {
          assertDims('resize', cols, rows);
          if (!wireDone) this.#conn.send({ type: 'resize', id, cols, rows });
        },
        pause: () => { paused = true; },
        resume: () => {
          if (!paused) return;
          paused = false;
          while (!paused && held.length > 0) deliver(held.shift() as Buffer);
          if (!paused && pendingEnd !== null && !reported) {
            reported = true;
            handlers.onExit(pendingEnd);
          }
        },
        close: () => {
          if (reported) return;
          if (!wireDone) this.#conn.send({ type: 'close', id });
          finishWire();
          held.length = 0;
          reported = true;
          handlers.onExit({ kind: 'closed' });
        },
      };
      const onAbort = (): void => {
        if (started) { terminal.close(); return; }
        if (wireDone) return;
        this.#conn.send({ type: 'close', id });
        finishWire();
        reject(openCancelled());
      };
      spec.signal?.addEventListener('abort', onAbort, { once: true });

      this.#conn.open(id, {
        frame: (f) => {
          if (wireDone) return;
          if (f.type === 'ptyStarted') {
            if (started) return;
            started = true;
            clearTimeout(timer);
            resolve(terminal);
          } else if (f.type === 'stdout') {
            const chunk = decodeData(f);
            unacked += chunk.length;
            if (unacked > PTY_WINDOW_BYTES) {
              // What is held came from a provider that broke the contract, and
              // holding more is the unbounded growth the window exists to prevent.
              breach(new SystemError('EPROTO',
                `openTerminal: the provider sent ${unacked} unacked bytes, past the ${PTY_WINDOW_BYTES}-byte window`));
              return;
            }
            if (paused) held.push(chunk);
            else deliver(chunk);
          } else if (f.type === 'inputAck') {
            const uncredited = PTY_INPUT_WINDOW_BYTES - inputCredit;
            if (!Number.isInteger(f.bytes) || (f.bytes as number) <= 0 || (f.bytes as number) > uncredited) {
              breach(new SystemError('EPROTO',
                `openTerminal: the provider granted ${String(f.bytes)} bytes of input credit with ${uncredited} uncredited`));
              return;
            }
            inputCredit += f.bytes as number;
            gauge.written(f.bytes as number);
            sendInput();
          } else if (f.type === 'exit') {
            report({
              kind: 'exited',
              code: typeof f.code === 'number' ? f.code : null,
              signal: typeof f.signal === 'string' ? f.signal : null,
            });
          } else if (f.type === 'error') {
            fail(new SystemError(isSystemErrorCode(f.code) ? f.code : 'EUNKNOWN', `openTerminal: ${frameMessage(f)}`));
          }
        },
        // Before the start this rejects the open; after it, the terminal is lost.
        down: (err) => fail(err),
      });
      const env = spec.env && Object.keys(spec.env).length > 0 ? spec.env : undefined;
      this.#conn.send({
        type: 'exec', id, ...this.#binding(), cwd: spec.cwd,
        ...(spec.argv ? { argv: spec.argv } : {}),
        pty: { cols: spec.cols, rows: spec.rows, term: spec.term, ...(env ? { envOverlay: env } : {}) },
      });
    });
  }

  // ── Derived from exec (§4.6) ───────────────────────────────────────

  // `env LC_ALL=C` rather than a frame `env`: `env(1)` ADDS the variable to the
  // far side's own environment, where a frame `env` would replace it — so the
  // command keeps the target's PATH and toolchain and still produces the
  // untranslated strerror() text classifyStderr matches on.
  async #derive(what: string, argv: string[], cwd = '/', maxBufferBytes?: number, fileOp = true): Promise<ExecResult> {
    // Absolute paths only — the cwd is a placeholder, since the far side's
    // notion of "here" is not cc's.
    const r = await this.#exec({ argv: ['env', 'LC_ALL=C', ...argv] },
      { cwd, stdin: 'ignore', ...(maxBufferBytes === undefined ? {} : { maxBufferBytes }) }, null, fileOp);
    if (r.timedOut) {
      throw new SystemError('ETIMEDOUT', `${what}: no answer within ${this.#defaultOpTimeoutMs}ms`);
    }
    if (r.spawnError) {
      // A derived command that never started names its errno in the spawn
      // message rather than in strerror() text.
      // TRANSPORT FIRST, and never classified by text. `spawnError` carries the
      // dying provider's stderr TAIL, so a provider that dies of — or merely
      // logs — an errno would be read as the far side answering about the
      // operation: `realpath` would raise ENOENT and adoptProject would assert
      // TARGET_NOT_FOUND about a tree that was there all along, `mkdir` would
      // raise EEXIST and createProject would report a path as taken on a system
      // that is dead. The flag is set on this very result by the wire paths that
      // know which of them produced the failure; only the id-addressed `error`
      // frame — the far side genuinely answering — reaches the classifier.
      if (r.transportFailure) {
        throw new SystemError('ETRANSPORT', `${what}: ${r.spawnError}`, { exitCode: r.code, stderr: r.stderr });
      }
      // The far side's own code when it sent one; the message parse only when it
      // did not. For every code that predates this field the two agree — the
      // provider sends fsCode(e) and the classifier reads the same errno token
      // back out of the message — so this preserves behaviour and stops a
      // STRUCTURED code being re-derived from prose.
      throw new SystemError(
        r.spawnErrorCode ?? classifySpawnError(r.spawnError),
        `${what}: ${r.spawnError}`, { exitCode: r.code, stderr: r.stderr },
      );
    }
    return r;
  }

  async #deriveOk(what: string, argv: string[], fileOp = true): Promise<ExecResult> {
    const r = await this.#derive(what, argv, '/', undefined, fileOp);
    if (r.code !== 0) throw execFailure(what, r.code, r.stderr);
    return r;
  }

  async stat(p: string): Promise<SystemStat | null> {
    requireAbsolute('stat', 'path', p);
    // `-L` follows symlinks, matching fs.stat: a broken link is ENOENT on both.
    // `%f` is the RAW mode including the file-type bits, so `kind` is derived
    // from the same number fs.Stats.mode carries rather than from `%F`, whose
    // words are a locale away from changing.
    const r = await this.#derive(`stat '${p}'`, ['stat', '-L', '-c', '%f %s %.3Y', '--', p]);
    if (r.code !== 0) {
      // ABSENCE IS A VALUE, NOT AN ERROR — matching resolveProjectDir's
      // ENOENT→null contract. Every other failure throws, because reading a
      // broken installation as "no such file" turns one fixable fault into a
      // fleet of misses.
      const err = execFailure(`stat '${p}'`, r.code, r.stderr);
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const m = /^([0-9a-f]+) (\d+) (\d+(?:\.\d+)?)\s*$/.exec(r.stdout);
    if (!m) throw new SystemError('EUNKNOWN', `stat '${p}': unparseable output: ${JSON.stringify(r.stdout)}`, { exitCode: 0, stderr: r.stderr });
    const mode = parseInt(m[1], 16);
    return {
      kind: kindFromMode(mode),
      size: Number(m[2]),
      mode,
      mtimeMs: Math.round(Number(m[3]) * 1000),
    };
  }

  // ── Look-ups: a request where the provider offers it, else commands ──

  readonly #byCommand: Lookups = {
    lstat: (p) => this.#lstatByCommand(p),
    readDir: (p) => this.#readDirByCommand(p),
    readDirs: (reqs) => this.#readDirsByCommand(reqs),
  };

  readonly #byRequest: Lookups = {
    lstat: (p) => this.#lstatByRequest(p),
    readDir: (p) => this.#readDirByRequest(p),
    readDirs: (reqs) => this.#readDirsByRequest(reqs),
  };

  async #lookups(what: string): Promise<Lookups> {
    let hs: Handshake;
    try { hs = await this.#conn.ensureUp(); }
    catch (e) {
      throw new SystemError('ETRANSPORT', `${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return hs.capabilities.listEntries ? this.#byRequest : this.#byCommand;
  }

  async lstat(p: string): Promise<SystemLstat | null> {
    requireAbsolute('lstat', 'path', p);
    return (await this.#lookups(`lstat '${p}'`)).lstat(p);
  }

  async readDir(p: string): Promise<SystemDirent[]> {
    requireAbsolute('readDir', 'path', p);
    return (await this.#lookups(`readDir '${p}'`)).readDir(p);
  }

  async readDirs(reqs: readonly ReadDirsRequest[]): Promise<ReadDirsResult[]> {
    for (const r of reqs) requireAbsolute('readDirs', 'path', r.path);
    if (reqs.length === 0) return [];
    return (await this.#lookups(readDirsWhat(reqs))).readDirs(reqs);
  }

  // One `listEntries` exchange: an answer per path, in order.
  async #listEntries(
    what: string, paths: ListEntriesPath[], { maxEntries, maxBytes }: { maxEntries?: number; maxBytes?: number } = {},
  ): Promise<ListAnswer[]> {
    const reader = new ListEntriesReader(what, paths.length, maxBytes);
    return this.#request<ListAnswer[]>('q', (id) => ({
      type: 'listEntries', id, ...this.#binding(), paths, ...(maxEntries === undefined ? {} : { maxEntries }),
    }), (_id, f, resolve, fail) => {
      const bad = reader.push(f);
      if (bad) fail(bad);
      else if (f.type === 'end') resolve(reader.answers);
    });
  }

  async #lstatByRequest(p: string): Promise<SystemLstat | null> {
    const what = `lstat '${p}'`;
    const [answer] = await this.#listEntries(what, [{ path: p }]);
    return toLstat(answer, what);
  }

  // The trailing `/.` follows a link to a directory and refuses a file, as the
  // command's operand does.
  async #readDirByRequest(p: string): Promise<SystemDirent[]> {
    const what = `readDir '${p}'`;
    const [answer] = await this.#listEntries(what, [{ path: `${listOperand(p)}/.`, list: true }]);
    return toReadDir(answer, what);
  }

  async #readDirsByRequest(reqs: readonly ReadDirsRequest[]): Promise<ReadDirsResult[]> {
    const answers = await this.#listEntries(
      readDirsWhat(reqs),
      reqs.map((q) => q.statOnly ? { path: q.path } : { path: listOperand(q.path), list: true as const }),
      { maxEntries: READ_DIRS_MAX_ENTRIES, maxBytes: READ_DIRS_MAX_BYTES },
    );
    return toReadDirs(answers, reqs);
  }

  // `stat` FOLLOWS symlinks and therefore cannot report one; this is the
  // other question, and the union's remote tier asks it. `-P` is find's
  // DEFAULT, so `%y` of a symlink is `l` and `%l` is its target — kind, perms,
  // size, ms-precision mtime and the target in ONE round trip.
  async #lstatByCommand(p: string): Promise<SystemLstat | null> {
    const what = `lstat '${p}'`;
    const r = await this.#derive(what, ['find', p, '-maxdepth', '0', '-printf', `${FIND_FIELDS}\\n`]);
    if (r.code !== 0) {
      const err = execFailure(what, r.code, r.stderr);
      // ABSENCE IS A VALUE, and ENOTDIR is absence here: a non-directory
      // component means there is no entry at `p`. Every other failure throws,
      // because reading a broken installation as "no such file" turns one
      // fixable fault into a fleet of misses.
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
    // ONE record, so an embedded NEWLINE is unambiguous and only a TAB can
    // misalign the fields — unlike a listing, where both can.
    const fields = r.stdout.replace(/\n$/, '').split('\t');
    if (fields.length !== FIND_FIELD_COUNT) {
      throw new SystemError('EUNKNOWN', `${what}: unparseable output: ${JSON.stringify(r.stdout)}`, { exitCode: 0, stderr: r.stderr });
    }
    return parseFindFields(fields, what);
  }

  async #readDirByCommand(p: string): Promise<SystemDirent[]> {
    // The trailing `/.` is what makes a FILE report ENOTDIR rather than an
    // empty listing — `find <file> -mindepth 1` exits 0 with no output, which
    // would read as "an empty directory".
    //
    // NAME LAST, so the fields before it are positionally fixed; a name is the
    // one field that can contain anything.
    const r = await this.#derive(`readDir '${p}'`, ['find', `${listOperand(p)}/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', `${FIND_FIELDS}\\t%f\\n`]);
    if (r.code !== 0) throw execFailure(`readDir '${p}'`, r.code, r.stderr);
    return parseFindLines(r.stdout, p);
  }

  // ONE `exec` FOR THE WHOLE CHAIN (READ_DIRS_SCRIPT). Fenced at
  // READ_DIRS_MAX_BYTES, because its output scales with what it lists: past
  // the fence the call fails EFBIG rather than accumulate in cc.
  async #readDirsByCommand(reqs: readonly ReadDirsRequest[]): Promise<ReadDirsResult[]> {
    const what = readDirsWhat(reqs);
    const r = await this.#derive(what, [
      'sh', '-c', READ_DIRS_SCRIPT, 'sh', READ_DIRS_FIELDS, String(READ_DIRS_MAX_ENTRIES),
      ...reqs.map(q => q.statOnly ? `S${q.path}` : `L${listOperand(q.path)}`),
    ], '/', READ_DIRS_MAX_BYTES);
    if (r.outputOverflowed) {
      throw new SystemError('EFBIG', `${what}: output exceeded the ${READ_DIRS_MAX_BYTES}-byte fence`);
    }
    if (r.code !== 0) throw execFailure(what, r.code, r.stderr);
    return parseReadDirs(r.stdout, reqs, what);
  }

  async readlink(p: string): Promise<string> {
    requireAbsolute('readlink', 'path', p);
    // `-v` is what makes a failure SAY WHY: without it readlink exits 1 in
    // silence and every failure classifies EUNKNOWN.
    const r = await this.#deriveOk(`readlink '${p}'`, ['readlink', '-v', '--', p]);
    return r.stdout.replace(/\n$/, '');
  }

  async symlink(target: string, p: string): Promise<void> {
    // `target` is the link's CONTENTS, read on the far side — a relative one is
    // legal and cc does not resolve it, so only `p` is checked.
    requireAbsolute('symlink', 'path', p);
    return this.#published(p, this.#symlink(target, p));
  }

  async #symlink(target: string, p: string): Promise<void> {
    // `-f` REPLACES an existing entry; `-n` stops an existing
    // symlink-to-directory at `p` swallowing the new link inside it.
    //
    // `-T` IS WHAT STOPS A REAL DIRECTORY DOING THE SAME, and it is a
    // correctness fix rather than a hardening one: measured, `ln -sfn -- t d`
    // on a real directory `d` exits 0 having created `d/t`. That is a SUCCESS
    // REPORTED HAVING LANDED SOMEWHERE ELSE — through `systemSource.push` it
    // returned 'ok' with the link at a path nobody asked for, which is the
    // exact failure class this epic exists to close. `-T` refuses instead, as
    // `LocalSystem.symlink`'s `fs.unlink` already did.
    const what = `symlink '${p}'`;
    const r = await this.#derive(what, ['ln', '-sfnT', '--', target, p]);
    if (r.code === 0) return;
    // `ln`'s OWN wording for that refusal, translated HERE rather than in
    // `classifyStderr`: the table matches `strerror()` tails, which are stable
    // across tools, and this is a coreutils sentence with no errno in it. The
    // derivation that ran `ln` is the only place that knows what it means.
    if (/cannot overwrite directory/.test(r.stderr)) {
      throw new SystemError('EISDIR', `${what}: ${r.stderr.trim()}`, { exitCode: r.code, stderr: r.stderr });
    }
    throw execFailure(what, r.code, r.stderr);
  }

  async removeEntry(p: string): Promise<void> {
    requireAbsolute('removeEntry', 'path', p);
    return this.#published(p, this.#removeEntry(p));
  }

  async #removeEntry(p: string): Promise<void> {
    // `rm -d` IS THE ONE ROUND TRIP a stat-then-branch would make two: it
    // unlinks a file or a symlink, `rmdir`s an EMPTY directory, and refuses a
    // non-empty one — which is exactly the non-recursive contract, enforced by
    // the tool rather than by cc choosing a call.
    const what = `removeEntry '${p}'`;
    const r = await this.#derive(what, ['rm', '-d', '--', p]);
    if (r.code === 0) return;
    const err = execFailure(what, r.code, r.stderr);
    // ENOENT IS THE DECLARED INTENT ALREADY MET — "hold nothing at `p`". Not
    // `-f`, which would also swallow ENOTEMPTY's sibling failures.
    if (err.code === 'ENOENT') return;
    throw err;
  }

  async realpath(p: string): Promise<string> {
    requireAbsolute('realpath', 'path', p);
    // `-e` requires every component to exist, matching fs.realpath — the
    // default would happily canonicalise a path that is not there.
    const r = await this.#deriveOk(`realpath '${p}'`, ['realpath', '-e', '--', p]);
    return r.stdout.replace(/\n$/, '');
  }

  async mkdir(p: string, { recursive = false }: { recursive?: boolean } = {}): Promise<void> {
    requireAbsolute('mkdir', 'path', p);
    await this.#published(p, this.#deriveOk(`mkdir '${p}'`, recursive ? ['mkdir', '-p', '--', p] : ['mkdir', '--', p]));
  }

  async removeTree(p: string): Promise<void> {
    requireAbsolute('removeTree', 'path', p);
    // Not marked: `rm -rf` has no short bound.
    await this.#published(p, this.#deriveOk(`removeTree '${p}'`, ['rm', '-rf', '--', p], false));
  }

  async unlink(p: string): Promise<void> {
    requireAbsolute('unlink', 'path', p);
    // ONE directory entry, never followed and never recursed.
    await this.#published(p, this.#deriveOk(`unlink '${p}'`, ['unlink', '--', p]));
  }

  async chmod(p: string, mode: number): Promise<void> {
    requireAbsolute('chmod', 'path', p);
    // Callers pass a mode read back from stat, which carries the file-type
    // bits; chmod(1) wants permission bits only.
    const octal = (mode & 0o7777).toString(8).padStart(4, '0');
    await this.#published(p, this.#deriveOk(`chmod '${p}'`, ['chmod', octal, '--', p]));
  }

  // The `remoteId` field for a request frame, or nothing when this handle is
  // bound to the provider's default target. Spread rather than set so an
  // unbound handle's frames stay byte-identical to what cc sent before remotes
  // existed.
  #binding(): { remoteId?: string } {
    return this.remoteId === null ? {} : { remoteId: this.remoteId };
  }

  // ── ShellHost: what ProviderShell needs and nothing more ───────────

  get capabilities(): Capabilities {
    return this.#conn.handshake?.capabilities ?? NO_CAPABILITIES;
  }

  // THE ONE IMPLEMENTOR of ShellHost, which is why `completeMarker` lives on
  // ShellExecOptions and not on the shared ExecOptions (src/systems/providerShell.ts).
  execOneShot(spec: ExecSpec, opts: ShellExecOptions): Promise<ExecResult> {
    requireAbsolute('exec', 'cwd', opts.cwd);
    return this.#exec(spec, opts, opts.env ?? null);
  }

  // A redirected shell on this system: one framed `exec` per command. A TEST
  // SEAM — production builds its own in src/systems/toolRedirect.ts — and
  // deliberately NOT memoised, since a ProviderShell is now config-only and a
  // memo silently ignored a second call's `cwd`.
  shell(opts: { cwd: string } & Partial<{ commandTimeoutMs: number; maxOutputBytes: number }>): ProviderShell {
    return new ProviderShell(this, opts);
  }
}

// Has a COMPLETE, VALID closing sentinel line arrived on this stream?
//
// THE RULES ARE THE PARSER'S OWN, and it applies all three rather than a prefix
// of them, because A SETTLE THE PARSER THEN REJECTS IS WORSE THAN NO SETTLE AT
// ALL: `#runOneShot` would throw `ESHELLGONE` on a command that succeeded, which
// reintroduces the settle-then-reject defect class at the very seam that
// removes it.
//   * the marker only counts at the START of a line — a command that echoes it
//     mid-line is output, not a boundary;
//   * only once that line has ENDED, because the tail decides what it is;
//   * and only if that TAIL matches — `closingTailMatches`, the shared rule
//     `parseFramedStderr` and `FramedStreamFilter` also call, over the same
//     pattern constant `parseFramedStdout` reads for its capture groups, so the
//     four readers of the rule cannot drift apart
//     (src/systems/shellFraming.ts).
// A line that fails the tail is a forgery, so scanning CONTINUES past it exactly
// as the parser's own loop does; stopping there would hide a real frame arriving
// behind it.
//
// The needle carries the leading newline the framing always injects, so the
// buffer never has to remember whether it sits at a line start.
//
// MEMORY: bounded, but no longer by the needle alone — it holds a candidate
// sentinel LINE while that line is still arriving, so the bound is the longest
// MARKER-OPENED line rather than one needle. Everything before the live
// candidate, and everything already ruled out, is dropped on every push, and
// each byte is scanned once, so total output size does not enter it.
//
// THAT LINE IS ITSELF UNBOUNDED IN THE ABSTRACT, and what bounds it is the
// caller's `maxBufferBytes` fence, not this class: past the fence the collector
// stops feeding `onChunk` at all. Every redirected command carries one
// (src/systems/toolRedirect.ts), and ExecOutputCollector is retaining the same
// bytes beside it regardless — so this adds no exposure a caller did not already
// have. A caller that passes a marker and NO fence is unbounded here for the
// same reason it is unbounded there.
class ClosingLineScan {
  readonly #needle: string;
  readonly #kind: 'out' | 'err';
  #buf = '';
  #seen = false;

  constructor(marker: string, kind: 'out' | 'err') {
    this.#needle = `\n${marker}`;
    this.#kind = kind;
  }

  get seen(): boolean { return this.#seen; }

  push(text: string): void {
    if (this.#seen) return;
    this.#buf += text;
    let from = 0;
    for (;;) {
      const at = this.#buf.indexOf(this.#needle, from);
      if (at === -1) {
        // Nothing from `from` on matched, so a future match can only start where
        // fewer than a needle's worth of characters remain.
        this.#buf = this.#buf.slice(Math.max(from, this.#buf.length - this.#needle.length + 1, 0));
        return;
      }
      const nl = this.#buf.indexOf('\n', at + this.#needle.length);
      // The line is still arriving: keep it whole, and nothing before it.
      if (nl === -1) { this.#buf = this.#buf.slice(at); return; }
      if (closingTailMatches(this.#kind, this.#buf.slice(at + this.#needle.length, nl))) {
        this.#seen = true;
        this.#buf = '';
        return;
      }
      // A forgery. Resume AT its terminating newline, NOT past it: this needle
      // begins with the newline, so a real frame whose only opener is the
      // forgery's terminator starts exactly there. Stepping over it loses that
      // frame outright and the command settles at the abandon timer instead.
      //
      // WHERE THAT SHAPE COMES FROM, since it is not the common one: between two
      // sentinels the FRAMING emitted, the newline is always doubled
      // (`frameCommand` prefixes one to each), and `nl + 1` would do there — a
      // mutation prover measured exactly that. It is a command's OWN output that
      // glues, by ending with an unterminated line-start forgery, which then
      // shares the single newline the framing injects before the real sentinel.
      // Nonce-gated, so this is defence in depth on the footing
      // src/systems/shellFraming.ts's out-of-scope note describes — and it is a
      // property of `frameCommand`, in another file, which is what
      // tests/systems-shell-framing.test.mjs pins on both sides.
      //
      // THE PARSERS RESUME AT `nl + 1` AND ARE RIGHT TO: they search for the bare
      // marker and test the preceding byte separately, so a shared newline costs
      // them nothing. The difference is this needle, not a disagreement about the
      // rule. Either index terminates — `nl >= at + needle.length > at >= from`,
      // so `from` strictly increases — and they cost the same, so the one that
      // handles both shapes is free.
      from = nl;
    }
  }
}

function execFrame(
  id: string, remoteId: string | null, spec: ExecSpec, opts: ExecOptions, env: NodeJS.ProcessEnv | null,
  fileOp: boolean,
): ClientFrame {
  return {
    type: 'exec', id, ...(remoteId === null ? {} : { remoteId }), cwd: opts.cwd,
    ...('shell' in spec ? { shell: spec.shell } : { argv: spec.argv }),
    ...(env ? { env: stringEnv(env) } : {}),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    ...(opts.killGraceMs === undefined ? {} : { killGraceMs: opts.killGraceMs }),
    ...(opts.stdin === 'ignore' ? { stdin: 'ignore' as const } : {}),
    ...(fileOp ? { fileOp: true as const } : {}),
  };
}

// process.env carries `string | undefined`; the wire carries strings. An unset
// var is ABSENT, which is what spawn does with it too.
function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

function decodeData(f: AnyFrame): Buffer {
  return Buffer.from(typeof f.dataB64 === 'string' ? f.dataB64 : '', 'base64');
}

// Whether a handle can be asked for its provider's remote list. Structural, in
// the style of `isRedirectable` (src/systems/toolRedirect.ts), rather than a
// member of `System`: enumeration is a question about a provider, and the
// in-process `local` System has none.
export function canListRemotes(sys: System): sys is System & Pick<ProviderSystem, 'listRemotes'> {
  return typeof (sys as Partial<Pick<ProviderSystem, 'listRemotes'>>).listRemotes === 'function';
}

function frameMessage(f: AnyFrame): string {
  return typeof f.message === 'string' ? f.message : `provider error (${String(f.code)})`;
}

function readDirsWhat(reqs: readonly ReadDirsRequest[]): string {
  return `readDirs ${JSON.stringify(reqs.map(r => r.path))}`;
}

// `/` + `/.` is `//.`, and POSIX lets a leading `//` mean something else.
const listOperand = (p: string): string => (p === '/' ? '/.' : p);

const FIND_TYPES: Record<string, SystemEntryKind> = { f: 'file', d: 'dir', l: 'symlink' };

// THE ONE `-printf` BOTH `lstat` AND `readDir` ARE BUILT ON, so the two cannot
// drift into reporting different fields for the same entry. `readDir` appends
// `\t%f`; nothing else may reorder it, because the parser is positional.
//
//   %y kind letter · %m permission bits, octal · %s size · %T@ mtime,
//   seconds.nanoseconds · %l symlink target (empty for every other kind)
const FIND_FIELDS = '%y\\t%m\\t%s\\t%T@\\t%l';
const FIND_FIELD_COUNT = 5;

// `%m` IS PERMISSION BITS ALONE, so the type bits are reconstructed from the
// kind — see `typeBitsFor`. A caller reading `mode` must not have to know which
// derivation produced it.
function parseFindFields(f: string[], what: string): SystemLstat {
  const kind = FIND_TYPES[f[0]] ?? 'other';
  const perm = parseInt(f[1], 8);
  const size = Number(f[2]);
  // TWO INTEGERS, NOT A FLOAT. `msFromFindStamp` is the same derivation
  // `LocalSystem` reaches from its own exact nanoseconds — see msFromNanos for
  // the half-millisecond disagreement that made "exactly comparable" false.
  const mtimeMs = msFromFindStamp(f[3]);
  if (!Number.isFinite(perm) || !Number.isFinite(size) || mtimeMs === null) {
    throw new SystemError('EUNKNOWN', `${what}: unparseable entry ${JSON.stringify(f.join('\t'))}`);
  }
  return {
    kind,
    size,
    mode: perm | typeBitsFor(kind),
    mtimeMs,
    // `%l` is empty for anything that is not a link, and an empty link target
    // is not a thing — so the kind decides, not the emptiness.
    target: kind === 'symlink' ? f[4] : null,
  };
}

// THE `readDirs` DERIVATION. Records are NUL-terminated, and the two fields
// that can hold any byte but NUL — the symlink target and the name — are each
// a record of their own, so a tab or a newline in either is carried exactly
// (where `readDir`'s line format must refuse them).
//
//   per entry      `%y\t%m\t%s\t%T@` NUL `%l` NUL `%f` NUL
//   per request    `#r` · the path's own entry, if `find` could stat it ·
//                  `#s<exit>` NUL `<stderr>` NUL · then, for a listed real
//                  directory only, either `#o` (over the entry fence) or its
//                  entries followed by `#l<exit>` NUL `<stderr>` NUL
//
// A marker can only stand where an entry's first record would, and that record
// always opens with `find`'s kind letter, never `#`. `$1` is the `-printf`
// format, `$2` the entry fence, and each further argument a request: `L` or
// `S` (stat only) followed by the path. Each `find`'s stdout goes straight to
// fd 3 (the script's stdout) while its stderr is captured for its marker.
const READ_DIRS_FIELDS = '%y\\t%m\\t%s\\t%T@\\0%l\\0%f\\0';
const READ_DIRS_SCRIPT = [
  'F=$1; M=$2; shift 2; exec 3>&1',
  'for a do',
  '  p=${a#?}',
  "  printf '#r\\0'",
  '  e=$(find "$p" -maxdepth 0 -printf "$F" 2>&1 >&3); r=$?',
  "  printf '#s%s\\0%s\\0' \"$r\" \"$e\"",
  '  case $a in L*) ;; *) continue ;; esac',
  '  [ "$r" = 0 ] && [ -d "$p" ] && [ ! -L "$p" ] || continue',
  '  n=$(find "$p/." -mindepth 1 -maxdepth 1 -printf . 2>/dev/null | wc -c)',
  "  if [ \"$n\" -gt \"$M\" ]; then printf '#o\\0'; continue; fi",
  '  e=$(find "$p/." -mindepth 1 -maxdepth 1 -printf "$F" 2>&1 >&3); r=$?',
  "  printf '#l%s\\0%s\\0' \"$r\" \"$e\"",
  'done',
].join('\n');

export function parseReadDirs(stdout: string, reqs: readonly ReadDirsRequest[], what: string): ReadDirsResult[] {
  const t = stdout.split('\0');
  let i = 0;
  const bad = (why: string): SystemError => new SystemError('EUNKNOWN', `${what}: unparseable output — ${why}`);
  const entry = (): SystemDirent => {
    if (i + 2 >= t.length) throw bad('a truncated entry');
    const fixed = t[i].split('\t');
    if (fixed.length !== FIND_FIELD_COUNT - 1) throw bad(`entry ${JSON.stringify(t[i])}`);
    const out = { name: t[i + 2], ...parseFindFields([...fixed, t[i + 1]], what) };
    i += 3;
    return out;
  };
  const marker = (tag: string): { code: number; stderr: string } => {
    if (!t[i]?.startsWith(tag) || i + 1 >= t.length) throw bad(`expected ${tag} at record ${i}`);
    const code = Number(t[i].slice(tag.length));
    const stderr = t[i + 1];
    i += 2;
    return { code, stderr };
  };
  const failure = (p: string, m: { code: number; stderr: string }) => execFailure(`readDirs '${p}'`, m.code, m.stderr).code;
  const out: ReadDirsResult[] = [];
  for (const { path: p, statOnly } of reqs) {
    if (t[i] !== '#r') throw bad(`expected #r at record ${i}`);
    i++;
    const self = t[i]?.startsWith('#') ? null : entry();
    const s = marker('#s');
    // The listing block is present exactly when the script listed (or fenced)
    // a real directory: the next record is then not the next request's `#r`
    // nor the closing empty record.
    let listing: { entries: SystemDirent[]; end: { code: number; stderr: string } } | 'over-fence' | null = null;
    if (i < t.length - 1 && t[i] !== '#r') {
      if (t[i] === '#o') { listing = 'over-fence'; i++; }
      else {
        const entries: SystemDirent[] = [];
        while (i < t.length - 1 && !t[i].startsWith('#')) entries.push(entry());
        listing = { entries, end: marker('#l') };
      }
    }
    if (s.code !== 0 || self === null) {
      const code = s.code !== 0 ? failure(p, s) : 'EUNKNOWN';
      const absent = code === 'ENOENT' || code === 'ENOTDIR';
      if (statOnly) out.push(absent ? { path: p, status: 'stat-only', stat: null } : { path: p, status: 'unreadable', code });
      else out.push(absent ? { path: p, status: 'absent' } : { path: p, status: 'unreadable', code });
      continue;
    }
    const st: SystemLstat = { kind: self.kind, size: self.size, mode: self.mode, mtimeMs: self.mtimeMs, target: self.target };
    if (statOnly) { out.push({ path: p, status: 'stat-only', stat: st }); continue; }
    if (st.kind !== 'dir') { out.push({ path: p, status: 'notdir', self: st }); continue; }
    // A DIRECTORY THE SCRIPT DID NOT LIST changed kind between its two looks;
    // nothing is known about its children.
    if (listing === null) { out.push({ path: p, status: 'unreadable', code: 'EUNKNOWN' }); continue; }
    if (listing === 'over-fence') { out.push({ path: p, status: 'over-fence', self: st }); continue; }
    if (listing.end.code !== 0) { out.push({ path: p, status: 'unreadable', code: failure(p, listing.end) }); continue; }
    out.push({ path: p, status: 'ok', self: st, entries: listing.entries });
  }
  if (i !== t.length - 1 || t[i] !== '') throw bad(`${t.length - 1 - i} records past the last request`);
  return out;
}

// `find -printf '<FIND_FIELDS>\t%f\n'` output. A name or a symlink target
// containing a TAB produces too many fields and one containing a NEWLINE
// produces too few; either is an ERROR, never a silent skip, because a listing
// that quietly drops an entry is indistinguishable from one that does not have
// it.
//
// TWO GUARDS, BECAUSE THE FIELD COUNT ALONE HAS A HOLE — and it is the worst
// kind, a SILENT MIS-NAMING rather than a dropped entry. A name whose LAST
// character is a newline emits `…\tname\n` followed by the record's own `\n`,
// so the split yields a well-formed six-field line for `name` plus an EMPTY
// element. Skipping empties turned a file called `"name\n"` into one called
// `"name"` — colliding with a real sibling of that name, in exactly the class
// the rule exists for.
//
// `find` terminates every record, so a clean listing splits to exactly ONE
// trailing empty element and no other. An empty anywhere else is a name that
// ended in a newline, which is what the second guard says.
export function parseFindLines(stdout: string, dir: string): SystemDirent[] {
  const what = `readDir '${dir}'`;
  const out: SystemDirent[] = [];
  const lines = stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') {
      if (i === lines.length - 1) continue;   // the terminator of the last record
      throw new SystemError('EUNKNOWN', `${what}: unparseable listing — an entry name ends in a newline, which cannot be told from the name without it`);
    }
    const fields = line.split('\t');
    if (fields.length !== FIND_FIELD_COUNT + 1) {
      throw new SystemError('EUNKNOWN', `${what}: unparseable entry ${JSON.stringify(line)} — a name or symlink target containing a tab or a newline cannot be listed`);
    }
    out.push({ name: fields[FIND_FIELD_COUNT], ...parseFindFields(fields, what) });
  }
  return out;
}
