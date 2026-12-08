// The redirection policy for one worker session on a remote system: which tool
// call crosses to the system, which is refused, and what the worker is told.
//
// THE ONE INVARIANT, and everything here is in service of it: THE BOUNDARY IS
// CONSISTENT. Every tool that can observe or mutate the system's tree is either
// fully redirected or refused by name. A half-redirected boundary — a path
// visible from one side and not the other — is measurably the worst outcome
// available: against a clean boundary a worker does the task and notices
// nothing, and against a leaky one it burns exploratory calls, distrusts its
// own tool results and reports the environment as broken. That is not a
// hypothesis; it was reproduced on demand by leaking.
//
// So the three tool families are handled, and nothing is left to fall through:
//   Bash          — REWRITTEN into a local forwarder that runs the command on
//                   the system as its own `exec`, one per command
//                   (src/systems/bashForwarder.ts). Nothing outlives a command,
//                   so no command's state reaches any later one and there is
//                   nothing to keep one agent's commands apart from another's.
//                   EXCEPT a command naming one of the CLI's own host-only
//                   output dirs, which is REFUSED and pointed at Read — see
//                   #guardBash.
//   Read/Write/    — HOOKED, AND FOR ONE REASON ONLY: to REFUSE a path the
//   Edit/Notebook    union does not serve to this session. The CLI runs inside
//                    a chroot onto the union, so at an allowed path it opens
//                    the system's own bytes at the system's own path — nothing
//                    to translate, fetch or write back, and no second spelling
//                    for a path to have. What the hook adds is the sentence a
//                    worker reads instead of an -ENOENT: the decision comes
//                    from the shared tier table (classifyForTool,
//                    src/systems/fuse/tierTable.ts) and NEVER from probing the
//                    filesystem. ONE exception rides on top of the table:
//                    Read (only) of the session's own `tool-results/` dirs —
//                    see #classifyFile.
//   Glob/Grep     — removed from the tool registry by the injected settings
//                   (src/settings.ts) AND refused here by name. A marked CLI's
//                   `Grep` spawns an UNMARKED `rg`, which the union routes as a
//                   stranger — so it would search the wrong side and return
//                   silently wrong results rather than failing.
//
// WHAT "EVERY TOOL" MEANS ABOVE, and the one carve-out, because the invariant
// otherwise claims a completeness the code does not have.
//
// The set is closed against a MEASUREMENT, not against the CLI's documentation.
// The measurement is DATA, not a number quoted here:
// tests/fixtures/cli-tool-registry.measured.json carries the argv, the
// `--settings` JSON and the full tool lists verbatim, and
// tests/systems-cli-contract.real.test.mjs pins it under RUN_CLI_CONTRACT=1.
// Its result: the tools that can observe or mutate the tree are exactly `Bash`
// and the four in FILE_TOOLS — no `LS`, no `Glob`, no `Grep`, no `MultiEdit`,
// no `NotebookRead`.
//
// WHAT MAKES THAT ARGV THE RIGHT ONE: the argv is read off
// `Instance._spawnArgv` of a REAL redirected worker rather than reconstructed,
// so it includes `--permission-prompt-tool stdio` and cc's own `--settings`.
// `stdio` CHANGES THE PROFILE — it un-strips the interactive tools, 30 with it
// against 27 without — so a probe run on the four format flags alone measures a
// different session than cc ships and cannot answer this question at all. The
// deny-off control is in the same fixture: removing `permissions.deny` as the
// only variable leaves the list identical, so `Glob`/`Grep` are absent by
// PROFILE and not by cc's denial.
//
// SO `LS` IS A DELIBERATE CARVE-OUT, not an oversight: it is named in
// src/settings.ts's list of ungated read tools, it is in neither FILE_TOOLS nor
// REDIRECT_PRE_TOOL_MATCHER, and `preToolUse` falls THROUGH to allow for it. On
// the measured CLI that fall-through is unreachable because the tool does not
// exist. IF IT RETURNS, it is a boundary hole and not a cosmetic one: an `LS` of
// an excluded path answers a bare -ENOENT — exactly what the refusal wording
// below exists to stop a worker reading as "absent" — and a listing additionally
// discloses the shape of a subtree whose `Read` is refused. The gated case above
// goes red when that happens; the fix is to add it to FILE_TOOLS with its
// MEASURED argument name, which is not in the fixture and must not be guessed.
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

// A System cc can run one command on. Every non-local system is one
// (registry.ts resolves a non-local id to a ProviderSystem); the type says so
// structurally rather than naming the class, so a test can drive this with a
// fake host.
//
// THE PROBE IS `execOneShot`, and the choice is load-bearing in both
// directions: it is declared on ProviderSystem and NOT on the base `System`
// interface, so a bare System (LocalSystem) is correctly refused while every
// provider-backed one is accepted. Re-basing it on `exec` — which `System` does
// have — would make every local project look redirectable
// src/instances.ts reads this to refuse
// 501 WORKER_SESSIONS_NEED_A_SHELL.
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

// Where a forwarded command's output goes AS IT ARRIVES. The route hands one of
// these to `runForwarded` and turns each call into a frame on the open HTTP
// response, which the forwarder replays onto its own stdout/stderr — so the
// worker sees a long command's output while it is still running instead of at
// exit.
//
// The three are separate rather than one interleaved callback because the
// forwarder has to write each to a different file descriptor, and because the
// notice has to be separable from the command's own stderr rather than mixed
// into it.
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

// STILL REFUSED BY NAME under the chroot, and this is not a leftover.
// `permissions.deny` already asks the CLI to remove these (src/settings.ts) and
// measurably does on the profiles where they exist at all — but that is
// undocumented surface, and the invariant it protects is the one the whole
// feature rests on.
//
// A marked CLI's `Grep` spawns an UNMARKED `rg`, which the union routes by the
// caller rule as a stranger — so it would search the wrong side and return
// silently wrong results rather than failing. Re-enabling them needs mark
// inheritance, which is measured CLOSED: cc's plumbing IS the worker's process
// subtree, so no ancestry cut separates them.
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

  // WHAT `close()` PULLS. There is no shell process to close any more, so
  // teardown needs its own lever on the commands still running: this is aborted,
  // and every command combines it with its caller's own signal. Without it a
  // command survives its session and runs to completion on someone else's
  // machine with nobody left to read the result — measured, and reachable in
  // production on any provider without `persistentShell`.
  //
  // REPLACED ON EVERY close(), NOT ABORTED ONCE, and this is load-bearing:
  // `close()` is NOT terminal for a redirect. Instance exit and DELETE never
  // touch it again, but a REWIND/RESPAWN also calls it — the CLI's prefix is
  // rewritten, so whatever was running belongs to a conversation the worker no
  // longer has — and the SAME redirect then serves the next turn. A single
  // controller left aborted makes every later command fail ECANCELLED the
  // instant it is issued.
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

  // A COMMAND NAMING ONE OF THE CLI'S HOST-ONLY OUTPUT DIRS, refused before it
  // is forwarded. The CLI writes those files on cc's host and cites their paths
  // to the worker; forwarded, the command would act on a different path on the
  // system. Read reaches them, so the refusal says so.
  //
  // BEST-EFFORT, A SUBSTRING MATCH ON THE COMMAND AS THE MODEL WROTE IT. It
  // misses a path the command never spells out: a shell expansion (`$VAR/…`,
  // `~`, a glob or brace that splits the prefix, quote-splitting, a backslash
  // escape or line continuation), a relative path after a `cd`, an alternate
  // spelling (`//`, `/./`, a symlinked parent) and a path assembled at runtime.
  // Other sessions' dirs are not matched on purpose: Read cannot serve them
  // either. A prefix that only appears inside an `echo`, a comment or a commit
  // message is refused too — rare, and the refusal says how to proceed.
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
    // THE TOOL'S OWN `timeout` IS NOT FORWARDED, and cc needs it for nothing.
    //
    // AT THE TOOL TIMEOUT THE CLI DETACHES, IT DOES NOT KILL, and hands the
    // agent a background task — measured at CLI 2.1.258, for a rewritten
    // forwarder command and for the same command left un-rewritten alike, and
    // whether its output was flowing or silent. The
    // command keeps running, bounded by cc's ceiling, which is why that ceiling
    // sits above the documented max rather than at it. What the CLI DOES kill
    // the forwarder for — an interrupt, or a background task the worker stops —
    // closes the socket, and that is cc's cancellation channel; it carries no
    // number either.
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

  // Returns the note to attach to the tool result, or null. A note is the ONLY
  // channel available: a tool result cannot be substituted, only annotated, so
  // cc can say where a write landed but can never rewrite a `/app` path inside
  // a command's output into its local counterpart.
  // WHAT IT REPORTS: a reconcile that failed AFTER the tool already returned
  // success. The union writes through, so there is nothing to push here — but
  // the push cc issues from the daemon's `flush` can refuse, and
  // `additionalContext` is the only channel that can put that in front of the
  // worker IN BAND rather than in a log (hookBroker.ts already emits it).
  //
  // `Read` is deliberately outside the matcher (REDIRECT_POST_TOOL_MATCHER,
  // src/settings.ts): a read-only open pushes nothing, so it can report
  // nothing.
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

  // Run one command on the system. Called by the forwarder's HTTP request.
  //
  // EVERY COMMAND OF A SESSION GENUINELY OVERLAPS EVERY OTHER — nothing
  // serialises. That holds because the layers below are multiplexed, which was
  // measured rather than assumed: each `exec` owns its own never-reused id on
  // the connection, every frame is routed by that id BEFORE any decoder sees the
  // bytes, and each command owns its own parser — so two commands' bytes never
  // enter one parser even though a single read from the provider was observed
  // carrying frames for both. The per-command nonce defends something else
  // (forgery within one stream) and is not what makes this safe.
  //
  // WHAT BOUNDS cc's HEAP WITH N IN FLIGHT: the output
  // fence below is PER COMMAND, so the exposure is `N × maxOutputBytes`. N is
  // whatever the CLI's own Bash concurrency is — realistically 1-10, since the
  // model issues Bash calls one turn at a time and a wide fan-out is a handful
  // of subagents each issuing one — i.e. 8 MiB to 80 MiB. It is UNBOUNDED IN
  // PRINCIPLE and small in practice, and it is strictly better than what it
  // replaced: the old ceiling was `17 × fence` (the main agent plus the
  // 16-subagent cap), ~136 MiB, and cc had no say in it either.
  //
  // NEVER REJECTS. Every failure — a command that destroyed its own framing, a
  // dead provider, a deadline — comes back as a non-zero exit with the reason on
  // stderr, because that is the channel the worker actually reads. A rejected
  // HTTP request would reach it as an opaque forwarder crash instead.
  async runForwarded(command: string, { signal, sink }: { signal?: AbortSignal; sink?: ForwardSink } = {}): Promise<ForwardedResult> {
    let notice: string | null = null;
    // TWO REASONS A COMMAND STOPS, relayed into the one signal `exec` takes.
    // Declared OUT here rather than inside the try, because the `finally` is
    // what detaches them and it has to reach them however the call ended.
    // The caller's is the socket closing — the CLI kills the forwarder when the
    // worker interrupts or stops a background task, and that is cc's only signal
    // that the worker no longer wants THIS command. It reaches the far side as a
    // `close` on this command's own `exec` id, so nothing else is disturbed. The
    // session's own teardown is the other, and it reaches every command at once.
    //
    // A PER-CALL CONTROLLER WITH EXPLICIT REMOVAL, and NOT `AbortSignal.any`.
    // `any` retains per-call state on the LONGEST-LIVED input for as long as
    // that input lives, which here is the session controller: measured on node
    // v24.18.0, heapUsed climbed linearly with the number of commands a session
    // had ever run, while this shape and a bare per-call signal both stayed
    // flat. The `removeEventListener` in the `finally` is what makes it flat —
    // the identical shape WITHOUT it grows just as `any` does, measured.
    //
    // WHAT IS AUDITABLE AND WHAT IS NOT, because the two halves differ and an
    // earlier wording here claimed neither was:
    //   * THE RELAY BELOW IS AUDITABLE. It is an ordinary `addEventListener`, so
    //     `getEventListeners(sig, 'abort')` reads 1 while it is attached and 0
    //     once the `finally` removes it — and deleting that removal is caught by
    //     a test, not only by a heap profile
    //     (tests/systems-tool-redirect.test.mjs).
    //   * `any` IS NOT. It attaches through internals `getEventListeners` does
    //     not enumerate: it reads 0 on a signal with a thousand live combined
    //     signals hanging off it. So the `any`-versus-manual COMPARISON is the
    //     part that can only be a heap measurement, and that measurement is what
    //     this comment records.
    // MEASURE WITH THE EVENT-NAME FORM EITHER WAY. The no-name form,
    // `getEventListeners(sig)`, reads 0 for all three cases above, so a reader
    // reaching for it measures 0/0/0 and concludes this comment miscounts.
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

  // THE CWD-RESET PARITY NOTICE, and the only thing standing between a
  // redirected agent and a `cd` that silently vanishes. Every command runs in
  // its own shell, so a `cd` reaches nothing after it — exactly as it does
  // LOCALLY, where the CLI's own harness announces the same thing (measured on
  // CLI 2.1.258, which prints its own `Shell cwd was reset to <root>` line;
  // cc's wording is its own and claims no byte-identity with it).
  //
  // ONLY WHEN THE COMMAND ACTUALLY MOVED, matching local's silence: a notice on
  // every command is noise, and noise is itself a divergence from a local
  // session, where nothing is said unless the cwd moved.
  //
  // NO DOUBLE EMISSION. The CLI emits its own line only when ITS OWN shell's cwd
  // moved; a subshell's `cd` and a child process's `chdir` both leave it silent
  // (measured). The forwarder is exactly that shape — a child the CLI's shell
  // spawns — so cc's notice is the only one a worker sees.
  //
  // THE COMPARISON IS BYTE-EXACT, and a real transport can break the silence
  // half on that alone. The sentinel reports the shell's own `$PWD`, so a
  // provider whose interpreter canonicalises it — a symlinked project root, or
  // anything with `pwd -P` semantics — returns a path that never equals
  // `systemPath` and every command gets a notice, which is the noise divergence
  // this guard exists to avoid. The reference provider passes `cwd` through
  // unchanged, so no test here can see it.
  //
  // ADVERTISING CANNOT FIX IT, so do not reach for the mirror advertisement: the
  // comparison is against `systemPath`, the REGISTERED spelling, which no
  // advertisement changes — and a `mirrorRoot` that does not contain the
  // registered project path is refused MIRROR_ROOT_EXCLUDES_PROJECT outright, so
  // advertising a differing canonical root is refused rather than effective. A
  // provider whose interpreter canonicalises `$PWD` should serve its targets at
  // already-canonical paths, so the registered spelling and the shell's answer
  // agree.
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
