import { spawn, execFile } from 'node:child_process';
import http from 'node:http';
import { allocatePort, tcpOpen } from './ports.ts';
import { killProcessGroup, GROUP_OUTPUT_CAP } from '../groupedCommand.ts';
import type { PluginBackend } from './manifest.ts';
import { hostPlatform, type Platform } from '../platform/index.ts';
import { openBackendLog, readLogTail, rotateBackendLog, type BackendLogPaths } from './backendLog.ts';

// Plugin child-process supervisor — a port of code-hub's src/runner.js.
// Each child is the manifest's blocking `backend.start` command spawned in
// its OWN process group (detached ⇒ pgid === pid) with $PORT injected, so
// children survive the conductor's self-respawn (adopt-don't-drain) and a
// stop can kill the whole tree via the group. The child's stdout and stderr are
// ONE append-mode log file cc opens (src/plugins/backendLog.ts) and passes as
// fds 1 and 2 — never a pipe cc holds, so an adopted child keeps writing the
// same file after the spawning cc is gone. Readiness (`readyWhen`) and the crash
// tail are read back from that file. NOT InstanceManager — plugin
// children speak plain HTTP, not the claude stream-json protocol.

const GRACE_MS = 3000;        // SIGTERM → SIGKILL grace period
const READY_TIMEOUT_MS = 30000;
const OUTPUT_CAP = GROUP_OUTPUT_CAP; // per-plugin crash-tail
const EADDRINUSE_RETRIES = 3;
const SPAWN_SETTLE_MS = 400;  // window to catch a fast EADDRINUSE crash before committing to this attempt's port
const HEAD_SHA_TIMEOUT_MS = 5000;

export type ChildStatus = 'starting' | 'ready' | 'crashed' | 'exited';

interface ChildRecord {
  proc: ReturnType<typeof spawn>;
  pgid: number;
  status: ChildStatus;
  error: string | null;
  output: string;
  // Byte offset in the log where THIS attempt's output begins: an EADDRINUSE
  // retry appends to the same file, and must not read the failed attempt's lines.
  logOffset: number;
  startedAt: string;
  stopRequested: boolean;
  // Settles once the child's exit (or spawn error) has been handled, onExit included.
  exited: Promise<void>;
  markExited: () => void;
}

export interface ChildRuntime {
  status: ChildStatus;
  error: string | null;
  output: string;
}

export interface SupervisorStartInput {
  id: string;
  manifest: { backend: PluginBackend };
  cwd: string;
  env?: Record<string, string>;
  // The backend's stdout+stderr file, and where the previous run's goes.
  log: BackendLogPaths;
  // Abandons the start: no spawn after it fires, and a child already spawned is
  // stopped at once (start() then rejects).
  signal?: AbortSignal;
}

// Every observed exit of a spawned child, whatever settled it: the durable
// exit-history feed (a stopped child and an EADDRINUSE retry included).
export interface ChildExitInfo {
  pid: number;
  startedAt: string;
  code: number | null;
  signal: string | null;
  at: string;
  stopRequested: boolean;
}

export interface StartedChild {
  pid: number;
  pgid: number;
  port: number;
  startedAt: string;
  gitHead: string | null;
}

// Factory (not module state) so each plugin host — and each test — gets an
// isolated child table. Options beyond onExit exist only for test speed and
// determinism: `_spawn` lets a test stand in a child that settles on
// `process.nextTick`, so the settle-window branch under test is decided by
// ORDERING rather than by racing a real `bash -lc node` boot against a wall
// clock (see docs/testing.md on the 400 ms window). `_afterSpawn` runs once per
// spawned child, after it is in the child table and stoppable through the start's
// signal — the window a test parks a start in. `_headShaTimeoutMs` bounds
// `git rev-parse HEAD` per start.
export function createSupervisor({
  onExit,
  onChildExit,
  _allocatePort = allocatePort,
  _readyTimeoutMs = READY_TIMEOUT_MS,
  _settleMs = SPAWN_SETTLE_MS,
  _spawn = spawn,
  _afterSpawn,
  _headShaTimeoutMs = HEAD_SHA_TIMEOUT_MS,
  platform = hostPlatform,
}: {
  onExit?: (id: string, runtime: ChildRuntime) => void;
  onChildExit?: (id: string, info: ChildExitInfo) => void;
  _allocatePort?: () => Promise<number>;
  _readyTimeoutMs?: number;
  _settleMs?: number;
  _spawn?: typeof spawn;
  _afterSpawn?: (id: string, pid: number) => void | Promise<void>;
  _headShaTimeoutMs?: number;
  platform?: Platform;
} = {}) {
  // id → { proc, pgid, status, error, output }. Children adopted after a
  // conductor restart have no entry here (their exit events went with the old
  // process; they keep appending to the same log file); the registry tracks
  // those via the persisted runtime record only.
  const children = new Map<string, ChildRecord>();

  function runtime(id: string): ChildRuntime | null {
    const c = children.get(id);
    if (!c) return null;
    return { status: c.status, error: c.error, output: c.output };
  }

  // Re-read this attempt's output from the log file. Everything the child wrote
  // is in the file by the time it exits, so there is no stream-drain race.
  async function refreshOutput(c: ChildRecord, log: BackendLogPaths): Promise<string> {
    try { c.output = (await readLogTail(log.current, OUTPUT_CAP, c.logOffset)).text; }
    catch (e) { console.warn(`[plugins] could not read ${log.current}: ${(e as Error).message}`); }
    return c.output;
  }

  function settle(c: ChildRecord, status: ChildStatus, error: string | null = null): void {
    if (c.status !== 'starting') return;
    c.status = status;
    c.error = error;
  }

  async function spawnChild({ id, manifest, cwd, env, log, signal }: SupervisorStartInput, port: number): Promise<ChildRecord> {
    const { command, args, options } = platform.commandFor({ shell: manifest.backend.start });
    // An outer cc's CONDUCTOR_MCP_URL / CONDUCTOR_URL and session identity
    // (this server running as some cc's worker) must never reach a plugin: only
    // the URLs `env` names are this server's, and a backend serves many
    // sessions — it learns its caller from the forwarded `caller.sessionId`.
    const {
      CONDUCTOR_MCP_URL: _outerMcp, CONDUCTOR_URL: _outerUrl,
      CC_SESSION_ID: _outerSid, CC_SESSION_KIND: _outerKind,
      ...inherited
    } = process.env;
    const fh = await openBackendLog(log.current);
    let c: ChildRecord;
    try {
      const logOffset = (await fh.stat()).size;
      throwIfAborted(id, signal);
      const proc = _spawn(command, args, {
        ...options,
        ...platform.spawnOptions('daemon'),
        cwd,
        env: { ...inherited, ...env, PORT: String(port), CONDUCTOR_PLUGIN_ID: id },
        stdio: ['ignore', fh.fd, fh.fd],
      });
      let markExited = () => {};
      const exited = new Promise<void>(resolve => { markExited = resolve; });
      c = {
        proc, pgid: proc.pid ?? 0, status: 'starting', error: null, output: '',
        logOffset, startedAt: new Date().toISOString(), stopRequested: false, exited, markExited,
      };
      // Listeners go on in the same tick as the spawn: a child that exits at once
      // must not do so before anyone listens, which the awaited close below allows.
      attachExitHandlers(c, id, log);
    } finally {
      // spawn duplicated the descriptor synchronously; cc's copy is closed so
      // cc holds nothing the child writes into.
      await fh.close();
    }
    return c;
  }

  function attachExitHandlers(c: ChildRecord, id: string, log: BackendLogPaths): void {
    const { proc } = c;
    proc.on('exit', async (code, signal) => {
      const at = new Date().toISOString();
      await refreshOutput(c, log);
      // Exit before readiness = crash; after = the plugin stopped on its own.
      if (c.status === 'starting') settle(c, 'crashed', `start command exited (code=${code}, signal=${signal})\n${c.output.slice(-2000)}`);
      else if (c.status === 'ready') { c.status = 'exited'; c.error = `exited (code=${code}, signal=${signal})`; }
      onChildExit?.(id, { pid: proc.pid ?? 0, startedAt: c.startedAt, code, signal, at, stopRequested: c.stopRequested });
      if (children.get(id) === c) onExit?.(id, { status: c.status, error: c.error, output: c.output });
      c.markExited();
    });
    proc.on('error', (e) => {
      settle(c, 'crashed', e.message);
      if (children.get(id) === c) onExit?.(id, { status: c.status, error: c.error, output: c.output });
      c.markExited();
    });
  }

  // Resolve once the child settles (crashes), `ms` elapses or the start is
  // abandoned, whichever first — only used to decide whether an early death was
  // an EADDRINUSE race worth retrying on a new port.
  function raceSettle(c: ChildRecord, ms: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + ms;
    return new Promise((resolve) => {
      const tick = () => {
        if (c.status !== 'starting' || Date.now() >= deadline || signal?.aborted) return resolve();
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  // Spawn + return the record to persist; readiness runs in the background
  // and updates the in-memory runtime status. If the fresh child dies almost
  // immediately with EADDRINUSE (the allocated port got claimed before this
  // bind), retry on a new port a bounded number of times.
  //
  // `signal` owns the whole call: checked before every spawn, and from the
  // moment a child exists until start() returns, its firing stops that child.
  // Every wait in here is bounded and ends early on it, so an abandoned start
  // settles promptly — the caller's next start waits for exactly that.
  async function start(input: SupervisorStartInput): Promise<StartedChild> {
    const { id, signal } = input;
    // Once per start, not per EADDRINUSE attempt: a retry appends to the same run's log.
    await rotateBackendLog(input.log);
    throwIfAborted(id, signal);
    let port = await _allocatePort();
    for (let attempt = 1; ; attempt++) {
      throwIfAborted(id, signal);
      const c = await spawnChild(input, port);
      children.set(id, c);
      const stopChild = () => { if (children.get(id) === c) stop({ id, pgid: c.pgid }); };
      if (signal?.aborted) stopChild();
      else signal?.addEventListener('abort', stopChild, { once: true });
      try {
        const started = await settleChild(input, c, port, attempt);
        if (started === 'retry') { port = await _allocatePort(); continue; }
        return started;
      } finally {
        signal?.removeEventListener('abort', stopChild);
      }
    }
  }

  // The rest of one spawn attempt: the settle window, readiness in the
  // background, the checkout's HEAD.
  async function settleChild(input: SupervisorStartInput, c: ChildRecord, port: number, attempt: number): Promise<StartedChild | 'retry'> {
    const { id, manifest, cwd, log, signal } = input;
    if (_afterSpawn) await _afterSpawn(id, c.proc.pid ?? 0);
    throwIfAborted(id, signal);
    await raceSettle(c, _settleMs, signal);
    throwIfAborted(id, signal);

    const isPortRace = c.status === 'crashed' && /EADDRINUSE/.test(c.error ?? '');
    if (isPortRace && attempt <= EADDRINUSE_RETRIES) {
      console.error(`[plugins] ${id}: port ${port} was claimed before bind (attempt ${attempt}/${EADDRINUSE_RETRIES}) — retrying on a new port`);
      return 'retry';
    }
    if (isPortRace) {
      console.error(`[plugins] ${id}: still hitting EADDRINUSE after ${EADDRINUSE_RETRIES} retries — giving up`);
    }

    if (c.status === 'starting') {
      detectReady(manifest, port, c, log).then(
        () => settle(c, 'ready'),
        // Only `readyWhen` reads the log while polling: refresh here so a child that
        // stayed alive but never became healthy still reports what it printed.
        async (e) => {
          await refreshOutput(c, log);
          settle(c, 'crashed', `${(e as Error).message}\n${c.output.slice(-2000)}`);
        },
      );
    }
    const gitHead = await headSha(cwd, platform, { signal, timeoutMs: _headShaTimeoutMs });
    throwIfAborted(id, signal);
    return { pid: c.proc.pid ?? 0, pgid: c.proc.pid ?? 0, port, startedAt: c.startedAt, gitHead };
  }

  // ONE poll for all three readiness modes — the branch picks the predicate,
  // not the loop. Single-sourcing the loop is what single-sources the abort
  // below: there is no per-branch cancellation to forget.
  function detectReady(manifest: { backend: PluginBackend }, port: number, c: ChildRecord, log: BackendLogPaths): Promise<void> {
    const { readyWhen, healthPath } = manifest.backend;
    const re = readyWhen ? new RegExp(readyWhen) : null;
    const pred = re ? async () => re.test(await refreshOutput(c, log))
      : healthPath ? () => httpOk(port, healthPath)
      : () => tcpOpen(port);
    // A child that dies before readiness ends the probing — the deadline is NOT
    // the only exit. Without this, a crash after the settle window leaves up to
    // `_readyTimeoutMs` of HTTP GETs / connects aimed at a port this child
    // never owned and `allocatePort()` may already have reissued. The predicate
    // is `settle()`'s own guard, so liveness has exactly one authority.
    return poll(pred, { abort: () => c.status !== 'starting' });
  }

  function poll(pred: () => boolean | Promise<boolean>, { timeoutMs = _readyTimeoutMs, intervalMs = 200, abort }: { timeoutMs?: number; intervalMs?: number; abort?: () => boolean } = {}): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const tick = async () => {
        if (abort?.()) return reject(new Error('child exited before readiness'));
        let ok = false;
        try { ok = await pred(); } catch { ok = false; }
        if (ok) return resolve();
        if (Date.now() >= deadline) return reject(new Error('readiness not confirmed within timeout'));
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }

  // Kill the process group: SIGTERM, then SIGKILL after a grace period. Only
  // needs the pgid, so it also works for adopted children with no `children`
  // entry. The grace is far longer than the one-shot default — a plugin backend
  // is an HTTP server that deserves time to drain, not a script to cut off.
  function stop({ id, pgid }: { id: string; pgid: number }): void {
    const c = children.get(id);
    if (c) c.stopRequested = true; // the exit event that follows carries it
    children.delete(id);
    killProcessGroup(pgid, { graceMs: GRACE_MS, platform });
  }

  // The current child's exit, settled once it has been handled (onExit
  // included); null when cc spawned no child under this id or stopped it.
  function exited(id: string): Promise<void> | null {
    return children.get(id)?.exited ?? null;
  }

  return { start, stop, runtime, exited };
}

// Any HTTP response counts — "the server answered", not "2xx".
export function httpOk(port: number, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path, timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode != null);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function throwIfAborted(id: string, signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error(`start of '${id}' was abandoned`);
}

// HEAD sha of the checkout the child was started from (staleness display).
// Null on any failure — a plugin dir need not be a git repo — including the
// timeout and `signal`: a start never waits on git without bound.
export function headSha(
  cwd: string, platform: Platform,
  { signal, timeoutMs = HEAD_SHA_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', 'HEAD'], { ...platform.spawnOptions('child'), timeout: timeoutMs, signal }, (err, stdout) => {
      resolve(err ? null : stdout.trim());
    });
  });
}
