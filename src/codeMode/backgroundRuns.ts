// The background run_code programs: one record per run, from its start until
// the wake that reports it is sent or can no longer be. `owes` is the one
// "waiting on a run" fact. The wake itself is the idle-wake hub's
// (src/idleSubscriptions.ts), which takes the run's id as `deliver`'s target.
// Contract: docs/code-mode.md → Background runs.

import { randomBytes } from 'node:crypto';
import { JOB_TITLE_MAX } from '../backgroundJobs.ts';
import { humanizeDuration } from '../duration.ts';
import { trunc } from '../textRender.ts';
import type { BackgroundRun } from '../../shared/wireRows.ts';
import type { InstanceLike } from '../instanceTypes.ts';
import type { KillSignal, Platform } from '../platform/platform.ts';
import type { RunningCli } from '../resumeManifest.ts';
import type { RunReport } from './runCode.ts';

// Why a run was stopped before its program ended: `cancel_run`, the user, or its
// caller's process ending.
export type RunCancelReason = 'cancelled' | 'stopped-by-user' | 'session-ended';

// What one wake reports about a run.
export interface RunWake extends RunReport {
  title: string;
  cancelReason: RunCancelReason | null;
}

interface RunRecord extends BackgroundRun {
  callerInstanceId: string;
  sessionId: string;
  cancelReason: RunCancelReason | null;
  controller: AbortController;
  pid: number | null;
  // The pid's start-time token (Platform.processStartTime), null until read.
  start: string | null;
  // The caller left the registry, so nobody is left to report the end to.
  dropped: boolean;
  settled: Promise<void>;
}

export interface BackgroundRunsDeps {
  platform: Platform;
  deliver(callerInstanceId: string, runId: string, run: RunWake): void;
  // A run started, ended or was closed, or its process became identifiable.
  onChange(runId: string): void;
  // The run's `cc.agent` workers (src/codeMode/runAgents.ts): it may start some
  // from here on, and later all of them are stopped and retired.
  openAgents(runId: string): void;
  endAgents(runId: string): Promise<void>;
}

export interface BackgroundRunStart {
  inst: Pick<InstanceLike, 'id' | 'sessionId'>;
  title: string;
  timeoutMs: number;
  execute(opts: { runId: string; signal: AbortSignal; onSpawn: (pid: number) => void }): Promise<RunReport>;
}

export class BackgroundRuns {
  readonly #deps: BackgroundRunsDeps;
  readonly #records = new Map<string, RunRecord>();

  constructor(deps: BackgroundRunsDeps) { this.#deps = deps; }

  start({ inst, title, timeoutMs, execute }: BackgroundRunStart): BackgroundRun {
    const rec: RunRecord = {
      runId: `run-${randomBytes(4).toString('hex')}`,
      callerInstanceId: inst.id,
      sessionId: inst.sessionId ?? inst.id,
      title: trunc(title, JOB_TITLE_MAX),
      startedAt: Date.now(),
      timeoutMs,
      state: 'running',
      cancelReason: null,
      controller: new AbortController(),
      pid: null,
      start: null,
      dropped: false,
      settled: Promise.resolve(),
    };
    this.#records.set(rec.runId, rec);
    this.#deps.openAgents(rec.runId);
    rec.settled = execute({ runId: rec.runId, signal: rec.controller.signal, onSpawn: (pid) => this.#spawned(rec, pid) })
      .catch((e: unknown): RunReport => ({
        meta: { exitCode: null, timedOut: false, error: { name: 'InternalError', message: e instanceof Error ? e.message : String(e) } },
        result: null,
        logs: '',
      }))
      .then((report) => this.#ended(rec, report));
    this.#deps.onChange(rec.runId);
    return publicRow(rec);
  }

  // Any run of this caller whose wake is still to come: one running, or one
  // ended with its wake not yet sent.
  owes(instanceId: string): boolean {
    for (const rec of this.#records.values()) if (rec.callerInstanceId === instanceId) return true;
    return false;
  }

  listFor(instanceId: string): BackgroundRun[] {
    return [...this.#records.values()].filter(r => r.callerInstanceId === instanceId).map(publicRow);
  }

  // Stops a running program of this caller; its end is reported by the same
  // wake as any other. False for an ended, unknown or foreign run.
  cancel(runId: string, instanceId: string, reason: 'cancelled' | 'stopped-by-user'): boolean {
    const rec = this.#records.get(runId);
    if (!rec || rec.callerInstanceId !== instanceId || rec.state !== 'running') return false;
    this.#abort(rec, reason);
    return true;
  }

  // The caller's process ended for good. Its runs' wakes stay owed: a
  // persistent session that is respawned still gets them.
  callerEnded(instanceId: string): void {
    for (const rec of this.#running(instanceId)) this.#abort(rec, 'session-ended');
  }

  // The caller left the registry.
  drop(instanceId: string): void {
    for (const rec of [...this.#records.values()]) {
      if (rec.callerInstanceId !== instanceId) continue;
      if (rec.state === 'ended') { this.#records.delete(rec.runId); continue; }
      rec.dropped = true;
      this.#abort(rec, 'session-ended');
    }
  }

  // The hub sent the run's wake, or found that it never can.
  close(runId: string): void {
    if (this.#records.delete(runId)) this.#deps.onChange(runId);
  }

  // Signals every running program's group at once, for a stop that blocks the
  // event loop and so never reaches the abort path's own SIGKILL timer.
  signalAll(signal: KillSignal): void {
    for (const rec of this.#running()) {
      if (rec.pid === null) continue;
      try { this.#deps.platform.killGroup(rec.pid, signal); } catch { /* already gone */ }
    }
  }

  cliRows(): RunningCli[] {
    const group = this.#deps.platform.spawnOptions('group').detached === true;
    return this.#running().flatMap(rec => rec.pid === null ? [] : [{ sessionId: rec.sessionId, pid: rec.pid, start: rec.start, group }]);
  }

  // Stops every run without a wake, and resolves once their processes and
  // agents are gone, those of a run that has just ended included.
  async shutdown(): Promise<void> {
    const all = [...this.#records.values()];
    for (const rec of all) {
      rec.dropped = true;
      if (rec.state === 'running') this.#abort(rec, 'session-ended');
    }
    await Promise.all(all.map(rec => rec.settled));
  }

  #running(instanceId?: string): RunRecord[] {
    return [...this.#records.values()]
      .filter(r => r.state === 'running' && (instanceId === undefined || r.callerInstanceId === instanceId));
  }

  #abort(rec: RunRecord, reason: RunCancelReason): void {
    rec.cancelReason ??= reason;
    rec.controller.abort();
    void this.#deps.endAgents(rec.runId);
  }

  #spawned(rec: RunRecord, pid: number): void {
    rec.pid = pid;
    this.#deps.platform.processStartTime(pid).then((start) => {
      if (rec.state !== 'running') return;
      rec.start = start;
      this.#deps.onChange(rec.runId);
    }, () => { /* without a start time the boot's orphan reap leaves the process running */ });
  }

  // The process is gone. `ended` comes first, so a later cancel cannot relabel
  // the run; the report comes last, so no agent of the run is left when it arrives.
  async #ended(rec: RunRecord, report: RunReport): Promise<void> {
    rec.state = 'ended';
    await this.#deps.endAgents(rec.runId);
    if (rec.dropped) {
      this.#records.delete(rec.runId);
    } else if (this.#records.has(rec.runId)) {
      this.#deps.deliver(rec.callerInstanceId, rec.runId, { ...report, title: rec.title, cancelReason: rec.cancelReason });
    }
    this.#deps.onChange(rec.runId);
  }
}

// One run as a session row's line shows it.
export function runLine({ runId, title, startedAt, timeoutMs, state }: BackgroundRun, now: number): string {
  return `${runId} "${title}" — ` + (state === 'running'
    ? `running ${humanizeDuration(now - startedAt)}, limit ${humanizeDuration(timeoutMs)}`
    : 'ended, its report is on its way');
}

function publicRow({ runId, title, startedAt, timeoutMs, state }: RunRecord): BackgroundRun {
  return { runId, title, startedAt, timeoutMs, state };
}
