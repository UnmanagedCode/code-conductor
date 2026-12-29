// The redirection policy for one worker session on a remote system: which tool
// call crosses to the system, which is refused, and what the worker is told.
//
// THE ONE INVARIANT: THE BOUNDARY IS CONSISTENT. Every tool that can observe or
// mutate the system's tree is fully redirected or refused by name. A
// half-redirected boundary is the worst outcome: a worker comes to distrust its
// own tool results and reports the environment as broken.
//
// How each tool is handled:
//   Bash          — REWRITTEN into a local forwarder that runs the command on
//                   the system as its own `exec`, one per command
//                   (src/systems/bashForwarder.ts), so no command's state reaches
//                   a later one. A command naming one of the CLI's host-only
//                   output dirs is REFUSED instead (#guardBash).
//   Read/Write/   — HOOKED, never rewritten: the CLI runs inside a chroot onto
//   Edit/Notebook   the union, so at an allowed path it opens the system's own
//                   bytes at the system's own path. A path the union does not
//                   serve to this session is REFUSED with a sentence instead of
//                   an -ENOENT, decided by the shared tier table
//                   (classifyForTool, src/systems/fuse/tierTable.ts) and NEVER
//                   by probing the filesystem. #classifyFile holds the one
//                   exception, for the session's own `tool-results/` dirs.
//   Glob/Grep     — denied by the injected settings (src/settings.ts) AND
//                   refused here by name; see UNREDIRECTABLE_TOOLS. The
//                   measured CLI has neither, with or without that denial.
//
// THE SET OF TOOLS IS CLOSED AGAINST A MEASUREMENT of the CLI's tool registry,
// not its documentation: tests/fixtures/cli-tool-registry.measured.json, pinned
// by tests/systems-cli-contract.real.test.mjs under RUN_CLI_CONTRACT=1. Its
// result: the only tools that can observe or mutate the tree are `Bash` and
// those in FILE_TOOLS.
//
// SO `LS` IS A DELIBERATE CARVE-OUT: it is in neither FILE_TOOLS nor
// REDIRECT_PRE_TOOL_MATCHER, and `preToolUse` falls THROUGH to allow for it,
// which is unreachable because the measured CLI has no such tool. IF IT
// RETURNS, it is a boundary hole: an `LS` of an excluded path answers a bare
// -ENOENT, which a worker reads as "absent", and a listing discloses the shape
// of a subtree whose `Read` is refused. The gated test goes red then; the fix
// is to add it to FILE_TOOLS with its MEASURED argument name, which is not in
// the fixture and must not be guessed.
//
// This module is composition and policy only. The shell framing lives in
// src/systems/providerShell.ts, and the deny surface below.

import path from 'node:path';
import { withinPosix } from './mirror.ts';
import { ProviderShell, type ShellHost } from './providerShell.ts';
import type { System } from './system.ts';
import { classifyForTool, type TierEntry } from './fuse/tierTable.ts';
import { refusalFor, refusesTool } from './fuse/faultRefusals.ts';
import type { Fault } from './fuse/control.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import { errMsg, shQuote } from '../../shared/basics.ts';

// A System cc can run one command on, typed structurally rather than by class
// name so that a test can drive this with a fake host.
//
// THE PROBE IS `execOneShot`: it is declared on ProviderSystem and NOT on the
// base `System` interface, so LocalSystem is refused while every
// provider-backed system is accepted. Probing `exec`, which `System` does have,
// would make every local project look redirectable. src/instances.ts reads this
// to refuse 501 WORKER_SESSIONS_NEED_A_SHELL.
export type RedirectableSystem = System & ShellHost;

export function isRedirectable(sys: System): sys is RedirectableSystem {
  return typeof (sys as Partial<ShellHost>).execOneShot === 'function';
}

export interface RedirectDecision {
  decision: 'allow' | 'deny';
  reason?: string;
  // Present only for Bash. REPLACES the tool input, so it carries every field
  // the original had.
  updatedInput?: Record<string, unknown>;
}

export interface ForwardedResult {
  stdout: string;
  stderr: string;
  code: number;
  // Non-null when the command ended somewhere other than the project root, and
  // its `cd` is therefore about to be discarded. See #cwdNotice.
  notice: string | null;
}

// Where a forwarded command's output goes AS IT ARRIVES, so the worker sees a
// long command's output while it is still running. The route turns each call
// into a frame on the open HTTP response, which the forwarder replays.
//
// The calls are separate because the forwarder writes stdout and stderr to
// different file descriptors, and because the notice has to be separable from
// the command's own stderr.
export interface ForwardSink {
  notice(text: string): void;
  out(text: string): void;
  err(text: string): void;
}

// The tools whose file_path this module owns. NotebookEdit carries its path
// under a different key, which is the only reason the map is not a set.
//
// EXPORTED so a test can enumerate it rather than transcribe it: the refusals
// below have to cover every entry, and a fifth tool added here must fail that
// test instead of quietly escaping the boundary.
export const FILE_TOOLS: Record<string, string> = {
  Read: 'file_path', Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path',
};

// REFUSED BY NAME even though `permissions.deny` (src/settings.ts) already asks
// the CLI to remove them, because the CLI's tool profile is undocumented
// surface.
//
// A marked CLI's `Grep` spawns an UNMARKED `rg`, which the union routes as a
// stranger, so it would search the wrong side and return silently wrong results
// rather than failing. Re-enabling them needs mark inheritance, which is
// measured CLOSED: cc's plumbing IS the worker's process subtree, so no
// ancestry cut separates them.
const UNREDIRECTABLE_TOOLS = new Set(['Glob', 'Grep']);

// THE OUTPUT FENCE for one redirected command, and the reason the redirected
// Bash cannot be the one `exec` path with no bound.
//
// cc accumulates a framed command's bytes in its own heap while the command
// runs, so `head -c 40M /dev/zero | base64` — a plausible accident, not an
// attack — was measured taking cc's server heap from 29MB to 822MB and would
// take EVERY session on the host with it. A fence turns that into one command's
// named failure. 8 MiB is far above any output a model can usefully read and
// far below what threatens the process.
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// What ends a path token in a shell command, for #guardBash.
const TOKEN_END = /[\s'"`;|&<>()]/;

// THE BOUND ON H (`SessionRedirectOptions.revalidate`): how long a file tool's
// PreToolUse waits for its chain to be re-learned before it allows the tool
// anyway, having staled everything the session knows so the walk asks again.
export const REVALIDATE_TIMEOUT_MS = 1000;

const FORWARDER = path.join(path.dirname(new URL(import.meta.url).pathname), 'bashForwarder.ts');

export interface SessionRedirectOptions {
  system: RedirectableSystem;
  systemId: string;
  // The project's — or worktree's — root ON the system, which under the chroot
  // is also the CLI's own working directory. The shell's cwd, and the tree the
  // out-of-boundary refusal names.
  systemPath: string;
  forwarderUrl: string;
  emit: (ev: UiEvent) => void;
  // THE tier/deny artifact for this session — the SAME array the FUSE plan
  // renders its pins file from (src/instances.ts builds it once). Identity, not
  // equality: see FusePlanInput.tiers.
  tiers: readonly TierEntry[];
  // The advertisement's own two fields, which the refusals name.
  exclude: readonly string[];
  mirrorRoot: string;
  shellCommandTimeoutMs?: number;
  maxOutputBytes?: number;
  // THE PER-PATH FAULT SURFACE, read from the session's control server
  // (src/systems/fuse/control.ts). Optional because a redirected session
  // without a union mount — the in-process launcher's — has no control server
  // at all, and there is then no fault to report.
  faultAt?: (p: string) => Fault | null;
  settle?: (p: string) => Promise<void>;
  // THIS SESSION'S OWN BASH JUST SETTLED, so everything the session's union
  // knows about the remote is stale (`ControlServer.invalidateAll`). Called on
  // every outcome, before the result is returned — and, with the reason, when
  // `revalidate` could not finish. Optional for the same reason as the pair
  // above.
  invalidateKnowledge?: (why?: string) => void;
  // H: re-learn what the union serves on `p`'s ancestor chain before a file
  // tool touches it (`ControlServer.revalidate`). Awaited for at most
  // REVALIDATE_TIMEOUT_MS; past that, or on a failure, the tool is allowed and
  // `invalidateKnowledge` stales everything instead. Optional for the same
  // reason as the pair above.
  revalidate?: (p: string) => Promise<void>;
  // THE CLI'S OWN OUTPUT FILES, written on cc's host while Bash runs on the
  // system. Required, not optional: every production redirect has both, and an
  // optional pair would let a construction site skip the guard silently.
  //
  // THIS session's tmp root — the CLI's CLAUDE_CODE_TMPDIR, where a backgrounded
  // or timed-out Bash command's `.output` lands.
  sessionTmpDir: string;
  // THIS session's own `tool-results/` dirs, one per backing id in its live
  // segments (`Instance._segments`), read on every call: the id is minted at
  // launch and rotates on /clear, renew and prune, and history carried across a
  // rotation still cites the older dirs.
  ownToolResultDirs: () => readonly string[];
}

export class SessionRedirect {
  readonly systemId: string;
  // The project's path on its system — which, under the chroot, is ALSO the
  // CLI's own working directory. There is no second spelling any more.
  readonly systemPath: string;

  // PUBLIC, and deliberately: criterion 15 is an IDENTITY claim — the array the
  // hook decides from is the same object the pins file was rendered from — and
  // an identity claim that cannot be read cannot be asserted.
  readonly tiers: readonly TierEntry[];

  readonly #system: RedirectableSystem;
  readonly #exclude: readonly string[];
  readonly #mirrorRoot: string;
  readonly #forwarderUrl: string;
  readonly #shellCommandTimeoutMs: number | undefined;
  readonly #maxOutputBytes: number;
  readonly #faultAt: ((p: string) => Fault | null) | undefined;
  readonly #settle: ((p: string) => Promise<void>) | undefined;
  readonly #invalidateKnowledge: ((why?: string) => void) | undefined;
  readonly #revalidate: ((p: string) => Promise<void>) | undefined;
  readonly #sessionTmpDir: string;
  readonly #ownToolResultDirs: () => readonly string[];

  // ONE for the whole session, built on first use. It holds configuration only —
  // the project root, the fence, the ceiling — because no command's state
  // reaches any later command, so there is nothing left for a per-agent one to
  // keep apart.
  #shell: ProviderShell | null = null;

  // WHAT `close()` PULLS. There is no shell process, so this is aborted to stop
  // the commands still running: every command combines it with its caller's own
  // signal. Without it, on any provider without `persistentShell`, a command
  // outlives its session and runs to completion on the system with nobody left
  // to read the result.
  //
  // REPLACED ON EVERY close(), NOT ABORTED ONCE: `close()` is NOT terminal for
  // a redirect. A REWIND/RESPAWN calls it too, and the SAME redirect then
  // serves the next turn, so a controller left aborted makes every later
  // command fail ECANCELLED the instant it is issued.
  #abort = new AbortController();

  constructor(opts: SessionRedirectOptions) {
    this.systemId = opts.systemId;
    this.systemPath = opts.systemPath;
    this.#system = opts.system;
    this.tiers = opts.tiers;
    this.#exclude = opts.exclude;
    this.#mirrorRoot = opts.mirrorRoot;
    this.#forwarderUrl = opts.forwarderUrl;
    this.#shellCommandTimeoutMs = opts.shellCommandTimeoutMs;
    this.#maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#faultAt = opts.faultAt;
    this.#settle = opts.settle;
    this.#invalidateKnowledge = opts.invalidateKnowledge;
    this.#revalidate = opts.revalidate;
    this.#sessionTmpDir = opts.sessionTmpDir;
    this.#ownToolResultDirs = opts.ownToolResultDirs;
  }

  // ── PreToolUse ─────────────────────────────────────────────────────

  async preToolUse(
    toolName: string,
    toolInput: Record<string, unknown>,
  ): Promise<RedirectDecision> {
    if (UNREDIRECTABLE_TOOLS.has(toolName)) {
      return {
        decision: 'deny',
        reason: `${toolName} searches the orchestrator's filesystem, not system '${this.systemId}' where this `
          + `project's files are. Use \`find\` or \`grep\` through Bash, which runs there.`,
      };
    }
    if (toolName === 'Bash') return this.#guardBash(toolInput) ?? this.#redirectBash(toolInput);
    // ONE BRANCH, and no pull, no push, no path map and no mirror probe behind
    // it. A file has ONE spelling whichever tool names it, so the only question
    // left is whether the union serves that path to this session — which the
    // tier table answers, in memory.
    const key = FILE_TOOLS[toolName];
    if (key !== undefined) {
      // H STARTS FIRST, so its one round trip runs while the in-memory checks
      // below decide; a path the union does not serve asks the source nothing
      // (`ControlServer.revalidate`), so a refused path costs no call.
      const p = toolInput[key];
      // A synchronous throw is a failure like a rejection: it reaches the same
      // fallback rather than rejecting the hook.
      let h: Promise<void> | undefined;
      try { h = typeof p === 'string' && path.isAbsolute(p) ? this.#revalidate?.(p) : undefined; }
      catch (e) { h = Promise.reject(e); }
      // A refusal does not wait for it, and its outcome is nobody's to report.
      h?.catch(() => {});
      const verdict = this.#classifyFile(toolName, key, toolInput);
      if (verdict.decision === 'allow' && h !== undefined) await this.#awaitRevalidate(h, p as string);
      return verdict;
    }
    return { decision: 'allow' };
  }

  // THE BOUNDED WAIT. Past REVALIDATE_TIMEOUT_MS, or when H failed, the tool is
  // allowed regardless — and everything the session knows is staled first, so
  // the walk the tool's own syscalls make asks the source again: slower, still
  // exact. An answer that arrives later was issued before that invalidation and
  // is discarded by K.
  async #awaitRevalidate(h: Promise<void>, p: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), REVALIDATE_TIMEOUT_MS); });
    try {
      const outcome = await Promise.race([h.then(() => 'done' as const), late]);
      if (outcome === 'late') {
        this.#invalidateKnowledge?.(`revalidating '${p}' took longer than ${REVALIDATE_TIMEOUT_MS}ms`);
      }
    } catch (e) {
      this.#invalidateKnowledge?.(`revalidating '${p}' failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  #classifyFile(toolName: string, key: string, toolInput: Record<string, unknown>): RedirectDecision {
    const p = toolInput[key];
    // REFUSED, not passed through. The CLI was measured resolving every file
    // path to an absolute one before the hook fires, so this is unreachable
    // today — but a relative path cannot be classified at all: the tier table is
    // a longest-prefix rule over ABSOLUTE paths, so a relative one would match
    // nothing and be refused as "outside the mirror root", which is a sentence
    // about the wrong thing. cc does not get to guess which machine a relative
    // path means, and the invariant should not rest on an undocumented CLI
    // behaviour staying put.
    if (typeof p !== 'string' || !path.isAbsolute(p)) {
      return {
        decision: 'deny',
        reason: `cc: ${toolName} needs an absolute path on a project hosted on system `
          + `'${this.systemId}' — ${JSON.stringify(p)} could name a file on either machine. `
          + `Use a path under ${this.systemPath}.`,
      };
    }
    const verdict = classifyForTool(this.tiers, {
      exclude: this.#exclude, mirrorRoot: this.#mirrorRoot,
      systemId: this.systemId, systemPath: this.systemPath,
    }, p);
    // THE ONE ALLOW THE TABLE CANNOT DECLARE: Read of this session's own spilled
    // tool results, which the CLI cites in the result and which sit under the
    // config dir's localRoot deny. The table is built at create, before the
    // backing id that names the dir exists. Read only — the CLI owns the files,
    // and the dir sits inside the config dir that holds the credentials.
    //
    // It overrides a `host-pinned` deny and nothing else, so the tier gate still
    // runs first. `withinPosix` normalises `..`, so a traversal out of an own
    // dir is not within it.
    if (verdict.decision === 'deny' && verdict.class === 'host-pinned' && toolName === 'Read'
      && this.#ownToolResultDirs().some(d => withinPosix(p, d) !== null)) {
      return { decision: 'allow' };
    }
    if (verdict.decision === 'deny') return { decision: 'deny', reason: verdict.reason };
    // THE FAULT SURFACE IS SECOND, AND THAT ORDERING IS A RULING, NOT A STYLE
    // CHOICE. The tier gate is the owner's most important property; a surface
    // consulted ahead of it is a bypass route by construction, whatever it
    // returns today. It costs nothing here: a fault only exists for a path
    // written through the union, which is project tier, which the gate allows.
    //
    // NOTE THE RETURN TYPE. These denials carry no `class`, because
    // `ToolDenyClass` stays FOUR — this local shape absorbs them, and a reader
    // counting the tier wordings still counts four.
    const fault = this.#faultAt?.(p);
    if (fault && refusesTool(fault, toolName)) {
      return { decision: 'deny', reason: refusalFor(fault, p, this.systemId) };
    }
    return { decision: 'allow' };
  }

  // A COMMAND NAMING ONE OF THE CLI'S HOST-ONLY OUTPUT DIRS is refused before
  // it is forwarded: the CLI writes those files on cc's host and cites their
  // paths to the worker, so forwarded, the command would act on a different
  // path on the system.
  //
  // BEST-EFFORT, A SUBSTRING MATCH ON THE COMMAND AS THE MODEL WROTE IT: a path
  // the command never spells out is missed, and a prefix that appears only
  // inside an `echo` or a comment is refused too. docs/components/systems.md →
  // "The host-only output guard" lists the deliberate misses. Other sessions'
  // dirs are not matched on purpose: Read cannot serve them either.
  #guardBash(toolInput: Record<string, unknown>): RedirectDecision | null {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (!command) return null;
    const prefixes: Array<{ prefix: string; why: string }> = [
      { prefix: this.#sessionTmpDir,
        why: "this session's tmp dir, where the CLI writes a backgrounded or timed-out Bash command's output" },
      ...this.#ownToolResultDirs().map(prefix => ({ prefix,
        why: 'where the CLI saves a tool result too large to show inline' })),
    ];
    for (const { prefix, why } of prefixes) {
      for (let at = command.indexOf(prefix); at !== -1; at = command.indexOf(prefix, at + 1)) {
        const end = at + prefix.length;
        // A COMPONENT BOUNDARY, so `…/inst-1` does not claim `…/inst-10`.
        if (end < command.length && !TOKEN_END.test(command[end]) && command[end] !== '/') continue;
        let tokenEnd = end;
        while (tokenEnd < command.length && !TOKEN_END.test(command[tokenEnd])) tokenEnd++;
        const token = command.slice(at, tokenEnd);
        return {
          decision: 'deny',
          reason: `cc did not send this command to system '${this.systemId}': it names '${token}', which is `
            + `under '${prefix}' — ${why}. That directory is on the ORCHESTRATOR's machine; Bash runs on `
            + `system '${this.systemId}', where cc does not put it, so the command would act on a different `
            + `path there. This is cc refusing the command, NOT the file being absent. Use the Read tool on `
            + `'${token}' instead — it reaches the file; pass offset and limit to page through a large one.`,
        };
      }
    }
    return null;
  }

  #redirectBash(toolInput: Record<string, unknown>): RedirectDecision {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (!command) return { decision: 'allow' };
    // THE TOOL'S OWN `timeout` IS NOT FORWARDED. At that timeout the CLI
    // DETACHES the forwarder rather than killing it (measured at CLI 2.1.258),
    // and the command keeps running until cc's ceiling; see `ShellRunOptions`
    // in src/systems/providerShell.ts.
    const argv = [
      shQuote(process.execPath), shQuote(FORWARDER),
      '--url', shQuote(this.#forwarderUrl),
      '--', shQuote(command),
    ];
    // Spread the original: `updatedInput` REPLACES the tool input, so a field
    // dropped here is a field the tool never sees.
    return { decision: 'allow', updatedInput: { ...toolInput, command: argv.join(' ') } };
  }

  // ── PostToolUse ────────────────────────────────────────────────────

  // Returns the note to attach to the tool result, or null. It reports a
  // reconcile that failed AFTER the tool already returned success: a tool
  // result cannot be substituted, only annotated, and `additionalContext`
  // (src/hookBroker.ts) is what puts the failure in front of the worker rather
  // than in a log.
  //
  // `Read` is deliberately outside REDIRECT_POST_TOOL_MATCHER
  // (src/settings.ts): a read-only open pushes nothing.
  async postToolUse(toolName: string, toolInput: Record<string, unknown>, _toolResponse: unknown): Promise<string | null> {
    const key = FILE_TOOLS[toolName];
    if (key === undefined) return null;
    const p = toolInput[key];
    if (typeof p !== 'string' || !path.isAbsolute(p)) return null;
    // THE AWAIT IS THE CRITERION. The push is issued from the daemon's `flush`
    // and answered to `close(2)`, so by the time a tool returns the outcome is
    // usually known — but a `release` backstop, or a frame still queued behind
    // another for the same path, can land after it. `settle` awaits the path's
    // in-flight entry so the note below reports a settled state rather than a
    // racing one.
    await this.#settle?.(p);
    const fault = this.#faultAt?.(p);
    return fault ? refusalFor(fault, p, this.systemId) : null;
  }

  // ── The forwarded command ──────────────────────────────────────────

  // Run one command on the system, for the forwarder's HTTP request. Commands
  // of a session overlap freely and the output fence is PER COMMAND;
  // docs/components/systems.md → "Concurrency is now unbounded by cc" and "What
  // bounds cc's heap" say why that is safe and what it costs.
  //
  // NEVER REJECTS. Every failure — a command that destroyed its own framing, a
  // dead provider, a deadline — comes back as a non-zero exit with the reason
  // on stderr, because that is the channel the worker actually reads. A
  // rejected HTTP request would reach it as an opaque forwarder crash instead.
  async runForwarded(command: string, { signal, sink }: { signal?: AbortSignal; sink?: ForwardSink } = {}): Promise<ForwardedResult> {
    let notice: string | null = null;
    // TWO REASONS A COMMAND STOPS, relayed into the one signal `exec` takes:
    // the caller's signal (the forwarder's socket closing) and this session's
    // own teardown. Declared outside the `try` so that the `finally` can detach
    // them.
    //
    // A PER-CALL CONTROLLER WITH EXPLICIT REMOVAL, and NOT `AbortSignal.any`,
    // which retains per-call state on the LONGEST-LIVED input, here the session
    // controller: measured on node v24.18.0, heapUsed climbed linearly with the
    // number of commands a session had run. This shape grows the same way
    // without the `removeEventListener` in the `finally`. A test catches a
    // dropped removal through `getEventListeners(sig, 'abort')`
    // (tests/systems-tool-redirect.test.mjs); `any` attaches through internals
    // that call does not show, so comparing the two takes a heap measurement.
    const call = new AbortController();
    const relay = () => call.abort();
    const sources = signal ? [signal, this.#abort.signal] : [this.#abort.signal];
    for (const s of sources) {
      if (s.aborted) call.abort();
      else s.addEventListener('abort', relay, { once: true });
    }
    try {
      const shell = this.#ensureShell();
      const r = await shell.run(command, {
        signal: call.signal,
        ...(sink ? { onOut: (t: string) => sink.out(t), onErr: (t: string) => sink.err(t) } : {}),
      });
      // LAST, after the command has settled: where it ended cannot be known
      // before then, so it arrives after the command's own output rather than
      // ahead of it.
      notice = this.#cwdNotice(r.cwd);
      if (notice) sink?.notice(notice);
      return { stdout: r.stdout, stderr: r.stderr, code: r.code, notice };
    } catch (e) {
      // Through the SINK as well: the route has already streamed and will not
      // write the aggregate, so a diagnostic that only landed in the return
      // value would reach the worker as an empty result.
      const stderr = `cc: ${errMsg(e)}\n`;
      sink?.err(stderr);
      return { stdout: '', stderr, code: 1, notice };
    } finally {
      // However the command ended. `{once:true}` already detaches a listener
      // that FIRED; this is for the ordinary case, where neither source ever
      // fires and the session controller would otherwise hold one per command
      // for the life of the session.
      for (const s of sources) s.removeEventListener('abort', relay);
      // HOWEVER IT ENDED — a failed or aborted command may still have changed
      // the tree — and BEFORE the result is returned, so the worker's next
      // lookup after reading it is a miss rather than a pre-command answer.
      this.#invalidateKnowledge?.();
    }
  }

  // The session's shell, built on first use.
  #ensureShell(): ProviderShell {
    if (this.#shell) return this.#shell;
    this.#shell = new ProviderShell(this.#system, {
      // THE PROJECT, never the mirror root: a wide mirror must not start every
      // command at `/`.
      cwd: this.systemPath,
      maxOutputBytes: this.#maxOutputBytes,
      ...(this.#shellCommandTimeoutMs === undefined ? {} : { commandTimeoutMs: this.#shellCommandTimeoutMs }),
    });
    return this.#shell;
  }

  // THE NOTICE THAT KEEPS A DISCARDED `cd` FROM VANISHING SILENTLY: every
  // command runs in its own shell. ONLY WHEN THE COMMAND MOVED, because a local
  // session says nothing otherwise. The CLI's own `Shell cwd was reset` line
  // does not double it (docs/components/systems.md → "What a worker is told
  // when its `cd` is discarded").
  //
  // THE COMPARISON IS BYTE-EXACT: a provider whose interpreter canonicalises
  // `$PWD` (a symlinked project root, `pwd -P` semantics) gives every command a
  // notice, and the reference provider passes `cwd` through unchanged, so no
  // test here can see it. Advertising a canonical `mirrorRoot` cannot fix it:
  // the comparison is against the REGISTERED `systemPath`, and a root that does
  // not contain that path is refused MIRROR_ROOT_EXCLUDES_PROJECT. Such a
  // provider should serve its targets at already-canonical paths.
  #cwdNotice(endedAt: string): string | null {
    if (!endedAt || endedAt === this.systemPath) return null;
    return `[cc] the command ended in ${endedAt}; the next command starts at ${this.systemPath} `
      + `on system '${this.systemId}', because each command runs in its own shell.`;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  // Stop everything this session has running ON THE SYSTEM, not merely abandon
  // it, and drop the shell. Called on instance exit, kill AND on a
  // rewind/respawn — see #abort above for why the controller is replaced rather
  // than left aborted. Idempotent: a second call aborts a controller with
  // nothing attached to it.
  async close(): Promise<void> {
    this.#abort.abort();
    this.#abort = new AbortController();
    this.#shell = null;
  }
}
