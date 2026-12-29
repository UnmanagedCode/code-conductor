// The redirected shell: a sequence of commands with real exit codes and a real
// cwd, carried over `exec`.
//
// There is no shell OPERATION in the protocol. ONE `exec` PER COMMAND, of a
// script cc frames itself (src/systems/shellFraming.ts), so no shell state
// carries into the next command, as with a LOCAL Bash call.
//
// WHAT SETTLES A COMMAND is cc's OWN closing sentinel, not the provider's `exit`
// frame, which a `cmd &` job holding the command's stdout pipe can keep from
// ever arriving; cc then sends `detach`, so the background job survives
// (docs/systems-shell-framing.md).
//
// NOTHING SERIALISES. N commands of one session are N independent processes, as
// in a local fan-out.
//
// CAPTURE, NOT CARRY. `ShellResult.cwd` reports where the command ENDED, but it
// is never fed into the next command, which always starts at the cwd this shell
// was configured with. src/systems/toolRedirect.ts turns the difference into
// the notice a worker reads, so a discarded `cd` is visible instead of silent.

import { SystemError, classifySpawnError } from './protocol.ts';
import {
  FramedStreamFilter, frameCommand, newNonce, parseFramedStderr, parseFramedStdout, sentinelFor,
} from './shellFraming.ts';
import type { ExecOptions, ExecResult, ExecSpec } from './system.ts';

// Live output, per stream, as it arrives. A caller that passes these gets the
// SAME bytes it would have read from the result at the end — FramedStreamFilter
// is what guarantees that — only sooner, and with the framing and the login
// shell's own banner already removed.
export interface ShellStreamSink {
  onOut?: (text: string) => void;
  onErr?: (text: string) => void;
}

// What ONE COMMAND may say beyond what any `exec` may, and the reason it is
// HERE and not on the shared `ExecOptions`.
//
// `completeMarker` changes WHAT SETTLES THE CALL: with it, the exec resolves the
// moment the marker has been seen on both streams, whether or not the far side
// ever reports the command's exit. On `ExecOptions` it would be accepted, and
// silently ignored, by `LocalSystem.exec`. `ShellHost` has exactly one
// implementor (ProviderSystem), so here it cannot be ignored.
export interface ShellExecOptions extends ExecOptions {
  // A string whose appearance at the START of a COMPLETE line, on stdout AND on
  // stderr, means the command's output is over. cc's own framing sentinel is
  // the only value: it is an exact boundary, not a heuristic, so no grace timer
  // is needed to decide the output has ended.
  completeMarker?: string;
}

// What the shell needs from a system, and nothing more — so it can be driven by
// a fake in tests without a provider process. ONE METHOD, and it is also what
// toolRedirect.ts's `isRedirectable` duck-types on.
export interface ShellHost {
  execOneShot(spec: ExecSpec, opts: ShellExecOptions): Promise<ExecResult>;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  code: number;
  // WHERE THE COMMAND ENDED, read back from the shell itself and never parsed
  // out of the command. A `cd` inside a function, a `pushd`, a symlinked path —
  // the shell's own answer is the only one that is right. It is a REPORT, not a
  // hand-off: nothing feeds it into the next command.
  cwd: string;
}

// THE CLI's OWN CEILING for one Bash call. cc's sits ABOVE it rather than being
// tied to it: two timers armed on the same nominal value made which framing the
// agent got at the deadline a coin flip (card 2026-0305 §1). 600_000 is the
// built-in Bash tool's documented max — the same number src/mcp/handlers.ts
// clamps `project_bash` to — and 120_000 is its default, which cc used to tie
// this constant to.
const BASH_TOOL_MAX_TIMEOUT_MS = 600_000;

// Extra time cc keeps a command past the DOCUMENTED max above, so that for any
// tool timeout up to it the caller's own timer expires first. A tool timeout
// ABOVE that max is unmeasured: if the CLI honours one, cc would kill a command
// the CLI is still waiting on, and ORCH_SHELL_COMMAND_TIMEOUT_MS restores the
// ordering. Same value and reason as providerSystem.ts's EXEC_TIMEOUT_SLACK_MS,
// not shared because providerSystem.ts imports THIS module.
const SHELL_TIMEOUT_SLACK_MS = 5_000;

// THE PER-COMMAND CEILING: the longest a command may run.
//
// ENFORCED BY THE PROVIDER: it leaves cc as the `exec` frame's `timeoutMs`. If
// the call is still unsettled EXEC_TIMEOUT_SLACK_MS after that, with no exit
// reported, ProviderSystem's abandon timer ends it. Raise this ceiling for
// legitimately longer background work — a LOCAL background Bash has no deadline
// at all — or to restore the ordering against a tool timeout above the
// documented max (SHELL_TIMEOUT_SLACK_MS).
//
// EXPORTED so a test can pin the value and the derivation without waiting either
// out. `commandTimeoutMs` below is only a test seam, so this env var is all a
// deployment has.
export const DEFAULT_COMMAND_TIMEOUT_MS =
  Number(process.env.ORCH_SHELL_COMMAND_TIMEOUT_MS) || BASH_TOOL_MAX_TIMEOUT_MS + SHELL_TIMEOUT_SLACK_MS;

// Everything a caller can say about one command. `signal` cancels THIS call.
//
// NO RUN BOUND HERE, DELIBERATELY: the ceiling is cc's and a caller cannot move
// it. At the tool's own `timeout` the CLI DETACHES the forwarder rather than
// killing it (measured), so mirroring that number here killed the command just
// as the agent was handed a pointer to its still-arriving output. The kill that
// does come — an interrupt, or a stopped background task — closes the socket,
// which is the cancellation channel and needs no number.
export interface ShellRunOptions extends ShellStreamSink {
  signal?: AbortSignal;
}

function cancelled(): SystemError {
  return new SystemError('ECANCELLED', 'the command was cancelled by its caller');
}

function overflowed(limit: number | undefined): SystemError {
  return new SystemError('EFBIG', `output exceeded the ${limit}-byte limit — the command was killed`);
}

export class ProviderShell {
  readonly #host: ShellHost;
  readonly #commandTimeoutMs: number;
  readonly #maxOutputBytes: number | undefined;

  // FIXED, and `readonly` says so. Every command starts here; where the last one
  // ENDED is reported in its own `ShellResult.cwd` and fed to nothing.
  readonly #cwd: string;

  constructor(host: ShellHost, opts: {
    cwd: string; commandTimeoutMs?: number;
    // A FENCE on one command's total output in BYTES, not a truncation: past it the
    // command is killed and the call FAILS. cc accumulates a framed command's
    // bytes in its own heap — the parser's first-match-wins rule is about the
    // whole stream — so without a bound one runaway command takes the
    // orchestrator, and every other session on it, down with it. Omitted means
    // unbounded, which is only safe for a caller that controls the command.
    maxOutputBytes?: number;
  }) {
    this.#host = host;
    this.#cwd = opts.cwd;
    this.#commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#maxOutputBytes = opts.maxOutputBytes;
  }

  async run(command: string, { onOut, onErr, signal }: ShellRunOptions = {}): Promise<ShellResult> {
    const sink: ShellStreamSink = { ...(onOut ? { onOut } : {}), ...(onErr ? { onErr } : {}) };
    return this.#runOneShot(command, this.#commandTimeoutMs, sink, signal);
  }

  // ── One framed exec per command ────────────────────────────────────

  async #runOneShot(command: string, deadline: number, sink: ShellStreamSink, signal?: AbortSignal): Promise<ShellResult> {
    const nonce = newNonce();
    // Live output rides `exec`'s own streaming hook through the SAME filters the
    // buffered result is parsed with, so the two can never disagree about what
    // the command printed.
    const filters = { out: new FramedStreamFilter(nonce, 'out'), err: new FramedStreamFilter(nonce, 'err') };
    // THE LAST CHECK before the command crosses: nothing cancelled is handed to
    // the far side. Everything between here and the call below is synchronous,
    // so an abort that has ALREADY landed is seen here. THE ORDINARY INTERRUPT
    // arrives while `exec` is awaited, so it is the re-check below that sees it,
    // not this check (measured, card 2026-0328 §1, §4).
    if (signal?.aborted) throw cancelled();
    const r = await this.#host.execOneShot(
      { shell: frameCommand(nonce, command) },
      {
        // NO `env`: the command runs in the environment of the machine it
        // runs on, exactly as a local Bash call runs in this machine's.
        cwd: this.#cwd, timeoutMs: deadline, stdin: 'ignore',
        // WHERE THE COMMAND'S OUTPUT ENDS, and therefore where the call
        // settles — see the header. The same value both parsers below read.
        completeMarker: sentinelFor(nonce),
        // THE FENCE, through the accounting `exec` already owns
        // (ExecOutputCollector).
        ...(this.#maxOutputBytes === undefined ? {} : { maxBufferBytes: this.#maxOutputBytes }),
        // CANCELLATION. An abort reaches the far side through `exec` itself —
        // without it the command runs to completion on someone else's machine,
        // bounded only by the deadline, with nobody left to read the result.
        ...(signal ? { signal } : {}),
        ...((sink.onOut || sink.onErr) ? {
          onChunk: (text: string, which: 'out' | 'err') => {
            const safe = filters[which].push(text);
            if (safe) (which === 'out' ? sink.onOut : sink.onErr)?.(safe);
          },
        } : {}),
      },
    );
    // Checked FIRST: a cancelled command's exec was killed, so it also looks
    // timed-out or unframed, and reporting either of those would describe the
    // consequence instead of the cause.
    if (signal?.aborted) {
      // NO RESET REASON. A cancelled command's `exec` was killed and nothing was
      // shared for anyone to have lost, so telling the NEXT command "the shell
      // was restarted, your exports are gone" would be an R5-class false
      // statement about state it never had. With the queue gone this is
      // reachable on the ordinary interrupt path (card 2026-0312 §2 D-b).
      flushFilters(filters, sink);
      throw cancelled();
    }
    if (r.outputOverflowed) {
      flushFilters(filters, sink);
      throw overflowed(this.#maxOutputBytes);
    }
    if (r.timedOut) {
      flushFilters(filters, sink);
      // NOTHING IS RESET — the command was killed, and no state was shared for
      // the next one to have lost.
      //
      // TWO BOUNDS, AND THE MESSAGE NAMES THE ONE THAT FIRED. `deadline` is what
      // the PROVIDER was given and is what it kills at; `abandonedAfterMs` is
      // cc's own wait for a provider that reported nothing, which is LONGER by
      // the slack. Naming the ceiling in both cases told a worker it had waited
      // a time it had not (card 2026-0318 §5.3). Neither branch carries a
      // literal — both read the value from whichever timer produced them.
      throw new SystemError('ETIMEDOUT', r.abandonedAfterMs === undefined
        ? `the command was still running after ${deadline}ms, cc's per-command ceiling`
        : `cc gave up after ${r.abandonedAfterMs}ms: the system's provider never reported the command's exit`);
    }
    if (r.spawnError) {
      // The shell itself never started — a cwd deleted under the project is the
      // reachable case. That is ENOENT, and saying so beats reporting it as
      // "the command ended the shell", which is not what happened.
      // Same rule as ProviderSystem's #derive and runGit: a transport failure is
      // never classified by its text, because that text is the dying provider's
      // own stderr tail.
      if (r.transportFailure) {
        throw new SystemError('ETRANSPORT', `the shell could not start: ${r.spawnError}`, { exitCode: r.code, stderr: r.stderr });
      }
      throw new SystemError(classifySpawnError(r.spawnError), `the shell could not start: ${r.spawnError}`, { exitCode: r.code, stderr: r.stderr });
    }
    const out = parseFramedStdout(r.stdout, nonce);
    const err = parseFramedStderr(r.stderr, nonce);
    if (!out || !err) {
      // The command printed something before it took the shell with it, and no
      // frame survived to carry it in the result.
      flushFilters(filters, sink);
      // No sentinel and the shell is already gone: the command took the shell
      // with it (an `exit`, or a syntax error that never reached the framing).
      throw new SystemError(
        'ESHELLGONE',
        `the command ended the shell before it could be framed (exit ${r.code})`,
        { exitCode: r.code, stderr: r.stderr },
      );
    }
    // CAPTURED, NEVER CARRIED: this is where the command ENDED, and it is fed
    // to nothing — the next command starts at `#cwd` like this one did.
    return { stdout: out.text, stderr: err.text, code: out.code, cwd: out.cwd || this.#cwd };
  }
}

function flushFilters(
  filters: { out: FramedStreamFilter; err: FramedStreamFilter },
  sink: ShellStreamSink,
): void {
  for (const which of ['out', 'err'] as const) {
    const to = which === 'out' ? sink.onOut : sink.onErr;
    if (!to) continue;
    const rest = filters[which].flush();
    if (rest) to(rest);
  }
}
