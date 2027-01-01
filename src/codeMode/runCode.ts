// The `run_code` tool: an agent-written async function body, run in a Node
// child process whose `cc` object calls back into this server as the calling
// session — so every call it makes goes through the same runTool gate as a
// direct call. And `cancel_run`, which stops one running in the background. The
// contract is docs/code-mode.md.

import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { InstanceLike, InstanceManagerLike } from '../instanceTypes.ts';
import { localSystem } from '../systems/registry.ts';
import { LOCAL_SYSTEM_ID } from '../systems/localSystem.ts';
import type { ExecOptions, ExecResult } from '../systems/system.ts';
import { dualResult, textPayload, utf8Prefix, type DualResult } from '../toolContent.ts';
import type { CodeModeCtx, RunCodeMember } from './ctx.ts';
import {
  RUN_LOGS_CAP, PROGRESS_HEARTBEAT_MS, PROGRESS_MIN_INTERVAL_MS, clampRunCodeTimeoutMs,
} from './limits.ts';
import { startProgressPump, type ProgressPump } from './progressPump.ts';
import { literalPaths, checkPaths } from './precheck.ts';
import { RUN_URL_ENV, RUN_TOKEN_ENV, RUN_MEMBERS_ENV, REMOTE_SESSION_ARG } from './runtimeApi.ts';
import { capOutcome, type RunOutcome } from './runs.ts';

const RUNTIME_PATH = fileURLToPath(new URL('./runtime.ts', import.meta.url));

// A plan-mode session is read-only. The Node permission model gives its child
// the same: reads, and no writes, child processes, workers, addons or WASI. The
// child's calls back into cc are network, which a Node that gates it needs
// `--allow-net` for (a flag an older Node rejects at startup, so it is added
// only when this Node knows it).
export function childArgv(planMode: boolean, knowsAllowNet = process.allowedNodeEnvironmentFlags.has('--allow-net')): string[] {
  const flags = planMode
    ? ['--permission', '--allow-fs-read=*', ...(knowsAllowNet ? ['--allow-net'] : [])]
    : [];
  return [process.execPath, ...flags, RUNTIME_PATH];
}

export function onAnotherSystem(inst: InstanceLike): boolean {
  return inst.transcriptPlace.system !== LOCAL_SYSTEM_ID;
}

export interface RunCodeCtx extends CodeModeCtx {
  instances?: InstanceManagerLike | null;
  callerId?: string | null;
}

// One finished run: the metadata block's fields and the two texts, each within
// its cap (limits.ts).
export interface RunReport {
  meta: Record<string, unknown>;
  result: string | null;
  logs: string;
}

// The report from the process's exit and what it delivered. `cancelled` is an
// aborted run: its caller went away, or `cancel_run`.
export function runReport(r: ExecResult, deliveredRaw: RunOutcome | undefined, cancelled: boolean): RunReport {
  const delivered = deliveredRaw && capOutcome(deliveredRaw);
  const logs = utf8Prefix(r.output, RUN_LOGS_CAP);
  // One flag, two causes: a cap cut the logs, or a background process held the
  // output open after the program exited, so later output was not read.
  const logsTruncated = r.truncated || r.outputMayBeIncomplete === true || logs.length < r.output.length;
  const killed = r.timedOut || cancelled;
  const meta: Record<string, unknown> = {
    exitCode: killed || r.spawnError ? null : r.code,
    timedOut: r.timedOut,
    truncated: delivered?.truncated ?? false,
    durationMs: r.durationMs,
  };
  if (delivered && delivered.result !== null && delivered.resultKind) meta.resultKind = delivered.resultKind;
  if (delivered?.truncated) meta.resultChars = delivered.resultChars;
  if (logsTruncated) meta.logsTruncated = true;
  if (delivered?.error) meta.error = delivered.error;
  else if (r.spawnError) meta.error = { name: 'SpawnError', message: r.spawnError };
  else if (cancelled) meta.error = { name: 'Cancelled', message: 'the run was cancelled before it finished', code: 'RUN_CANCELLED' };
  else if (!delivered && !r.timedOut) {
    meta.error = { name: 'NoResult', message: `the process exited (code ${r.code}) before the function returned` };
  }
  return { meta, result: delivered?.result ?? null, logs };
}

export function assembleResult(r: ExecResult, deliveredRaw: RunOutcome | undefined, cancelled: boolean): DualResult {
  const { meta, result, logs } = runReport(r, deliveredRaw, cancelled);
  return dualResult({ result, logs, ...meta }, () => textPayload(meta, [result ?? '', logs]));
}

function refusal(code: string, reason: string, extra: Record<string, unknown> = {}) {
  return { ok: false, code, reason, ...extra };
}

// Why a program of this caller cannot use `cc.agent`, or null. Asked before the
// program runs, and by the run-agent route for a call the pre-check cannot see.
export function agentRefusal({ tools, callerKind }: Pick<CodeModeCtx, 'tools' | 'callerKind'>, background: boolean): { code: string; reason: string } | null {
  if (!tools?.some(t => t.name === 'spawn_instance')) {
    return { code: 'TOOL_UNAVAILABLE_TO_CALLER', reason: `cc.agent starts a worker, and spawn_instance is not offered to ${callerKind ?? 'this'} sessions.` };
  }
  if (!background) {
    return { code: 'AGENT_NEEDS_BACKGROUND', reason: 'cc.agent would hold your turn until the worker finishes. Pass `background: true`.' };
  }
  return null;
}

// The live session a call of `tool` came from.
function callerOf(ctx: RunCodeCtx, tool: string): { instances: InstanceManagerLike; callerId: string; inst: InstanceLike } {
  const { instances, callerId } = ctx;
  if (!instances) throw new Error('orchestrator has no InstanceManager');
  if (!callerId) {
    throw new Error(
      'caller identity missing — call the MCP URL as `/mcp/<sessionId>`. ' +
      `${tool} runs as the calling session, so it only works for a code-conductor-managed instance.`,
    );
  }
  const inst = instances.liveForSession(callerId);
  if (!inst) throw new Error(`session ${callerId} is not live`);
  return { instances, callerId, inst };
}

export async function cancelRun({ runId }: { runId: string }, ctx: RunCodeCtx) {
  const { instances, inst } = callerOf(ctx, 'cancel_run');
  if (instances.backgroundRuns.cancel(runId, inst.id, 'cancelled')) return { runId, cancelling: true };
  const active = instances.backgroundRuns.listFor(inst.id).filter(r => r.state === 'running').map(({ runId, title }) => ({ runId, title }));
  return refusal('RUN_UNKNOWN',
    `no running background program of this session has the id '${runId}'` +
    (active.length ? ` — running: ${active.map(r => r.runId).join(', ')}` : ' — none is running'),
    { active });
}

export async function runCode(
  { code, timeoutMs, description, background }: { code: string; timeoutMs?: number; description?: string; background?: boolean },
  ctx: RunCodeCtx,
) {
  if (ctx.run) {
    return refusal('SCRIPT_NESTED', 'run_code cannot be called from inside a run_code program — call the tool directly from the program with cc.<tool>(args)');
  }
  const { instances, callerId, inst } = callerOf(ctx, 'run_code');
  const names = new Set([...(ctx.tools ?? []).map(t => t.name), ...(ctx.textOnlyTools?.keys() ?? [])]);
  const paths = literalPaths(code);
  const members = ctx.runCodeMembers ?? new Map<string, readonly RunCodeMember[]>();
  const memberNames = new Map([...members].map(([id, ms]) => [id, new Set(ms.map(m => m.name))] as const));
  const unknown = checkPaths(paths, names, memberNames);
  // Paths that are tools, just not this caller's: known once barred names count.
  const stillUnknown = new Set(checkPaths(paths, new Set([...names, ...(ctx.barredTools?.keys() ?? [])]), memberNames).map(u => u.path));
  const notTools = unknown.filter(u => stillUnknown.has(u.path));
  if (notTools.length > 0) {
    return refusal('TOOL_UNKNOWN',
      `the program calls ${notTools.map(u => u.path).join(', ')}, which ${notTools.length === 1 ? 'is not a tool' : 'are not tools'} — nothing ran. ` +
      'Look names up with `return await cc.describe_tools({query})`.',
      { unknown: notTools });
  }
  const barred = unknown.filter(u => !stillUnknown.has(u.path));
  if (barred.length > 0) {
    return refusal('TOOL_UNAVAILABLE_TO_CALLER',
      `the program calls ${barred.map(u => u.path).join(', ')}, which ${barred.length === 1 ? 'is a tool' : 'are tools'} not offered to ${ctx.callerKind ?? 'this'} sessions — nothing ran.`,
      { unavailable: barred.map(u => u.path) });
  }
  if (paths.some(p => p.segments[0] === 'agent')) {
    const refused = agentRefusal(ctx, background === true);
    if (refused) return refusal(refused.code, `${refused.reason} Nothing ran.`);
  }
  if (!ctx.runs || !ctx.selfUrl) throw new Error('run_code: the MCP router did not provide the run channel');
  const { runs, selfUrl } = ctx;

  // One run of the program, from its token's mint to its revocation: a token
  // lives exactly as long as its process.
  const execute = async (
    signal: AbortSignal | undefined, limitMs: number,
    { progress, onSpawn, runId }: Pick<CodeModeCtx, 'progress'> & Pick<ExecOptions, 'onSpawn'> & { runId?: string },
  ) => {
    let token: string | null = null;
    let pump: ProgressPump | null = null;
    let result: ExecResult;
    let delivered: RunOutcome | undefined;
    try {
      token = runs.open(callerId, runId);
      const live = pump = progress
        ? startProgressPump({
          emit: progress,
          heartbeatMs: ctx.codeModeTiming?.heartbeatMs ?? PROGRESS_HEARTBEAT_MS,
          minIntervalMs: ctx.codeModeTiming?.minIntervalMs ?? PROGRESS_MIN_INTERVAL_MS,
        })
        : null;
      // The program runs on this machine, where a checkout on another System is not.
      const remote = onAnotherSystem(inst);
      const argv = [...childArgv(inst.mode === 'plan'), ...(remote ? [REMOTE_SESSION_ARG] : [])];
      result = await localSystem().exec({ argv }, {
        cwd: remote ? os.tmpdir() : inst.cwd,
        timeoutMs: limitMs,
        stdin: Buffer.from(code),
        headCapBytes: RUN_LOGS_CAP,
        signal,
        envOverlay: {
          [RUN_URL_ENV]: `${selfUrl}/${encodeURIComponent(callerId)}`,
          [RUN_TOKEN_ENV]: token,
          // Names only; schemas travel on the child's lookup.
          [RUN_MEMBERS_ENV]: JSON.stringify(Object.fromEntries([...memberNames].map(([id, ns]) => [id, [...ns]]))),
        },
        onChunk: live ? (text) => live.onOutput(text) : undefined,
        onSpawn,
      });
    } finally {
      pump?.stop();
      if (token !== null) delivered = runs.close(token);
    }
    return { result, delivered, cancelled: signal?.aborted === true };
  };

  if (background) {
    const limitMs = clampRunCodeTimeoutMs(timeoutMs, true);
    const { runId } = instances.backgroundRuns.start({
      inst, title: description || code, timeoutMs: limitMs,
      execute: async ({ runId, signal, onSpawn }) => {
        const { result, delivered, cancelled } = await execute(signal, limitMs, { onSpawn, runId });
        return runReport(result, delivered, cancelled);
      },
    });
    return {
      runId, background: true, timeoutMs: limitMs,
      note: 'The program is running. End your turn when you have nothing else to do: one message brings you its result and logs when it ends. cancel_run stops it.',
    };
  }

  const { result, delivered, cancelled } = await execute(ctx.signal, clampRunCodeTimeoutMs(timeoutMs), { progress: ctx.progress });
  return assembleResult(result, delivered, cancelled);
}
