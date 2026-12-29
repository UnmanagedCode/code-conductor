// The workers a background program starts with `cc.agent`: one task per call,
// from its place in the queue until its worker is retired. At most `limit`
// workers are live at once, across all programs, and none outlives its program
// (`endRun`). Contract: docs/code-mode.md → Agents.

import { MAX_TITLE_LEN } from '../sessionTitleText.ts';
import { askFactsOfEvent } from '../awaitingUser.ts';
import { checkSchema } from '../jsonSchemaSubset.ts';
import { DEFAULT_JSON_SCHEMA_RETRIES } from '../headless/args.ts';
import { structuredOutputFragment } from '../headless/fragment.ts';
import { askAnswerer } from '../headless/rootPolicy.ts';
import type { JsonSchema } from '../headless/structured.ts';
import { CONDUCT_PROJECT_NAME } from '../systems/registry.ts';
import { exitDetail, lastText, watchSession, type SessionOutcome, type SessionWatch } from '../sessionWatch.ts';
import type { Actor, InstanceLike, InstanceManagerLike } from '../instanceTypes.ts';
import type { UiEvent } from '../../shared/uiEvent.ts';
import { errMsg, isRecord } from '../../shared/basics.ts';
import { RUN_AGENTS_MAX, clampAgentTimeoutMs, describeDuration } from './limits.ts';
import type { AgentFailure, AgentReply } from './runtimeApi.ts';

export type SpawnResult = { sessionId: string } | { code: string; reason: string };

export interface AgentStart {
  runId: string;
  // The public sessionId of the session that started the program.
  callerId: string;
  prompt: string;
  // `cc.agent`'s options: spawn_instance's arguments plus schema, label and timeoutMs.
  opts: Record<string, unknown>;
  // Starts the worker through spawn_instance's gate. `signal` aborts when the task
  // is stopped, and a spawn not yet begun is then not made.
  spawn(args: Record<string, unknown>, signal: AbortSignal): Promise<SpawnResult>;
  // Aborts when the program no longer waits for this agent.
  signal: AbortSignal;
}

type Cause = Pick<AgentFailure, 'code' | 'message'> & Partial<Pick<AgentFailure, 'schemaErrors' | 'apiStatus'>>;

interface AgentTask extends AgentStart {
  label: string | null;
  schema: JsonSchema | undefined;
  timeoutMs: number;
  // Why the task was stopped from outside; the first cause wins.
  cause: Cause | null;
  stopper: AbortController;
  watch: SessionWatch | null;
  // Resolves the call's reply. Called once the worker is retired.
  reply(r: AgentReply): void;
  done: Promise<AgentReply>;
}

interface AgentRun { ending: boolean; tasks: Set<AgentTask> }

const RUN_ENDING: Cause = { code: 'RUN_CANCELLED', message: 'the program is ending' };
const USAGE_LIMIT: Cause = { code: 'AGENT_USAGE_LIMIT', message: 'the usage limit was reached; nothing can be sent until it resets' };

// The reason `prompt` and `opts` cannot be run, or null.
function inputFault(prompt: string, opts: Record<string, unknown>): string | null {
  if (prompt.trim() === '') return 'the prompt is empty';
  if (opts.mode === 'plan') return "mode 'plan' is not possible: an agent has nobody to approve its plan";
  if (opts.resume !== undefined) return 'resume is not possible: an agent is a new worker, retired when it finishes';
  if (opts.project === CONDUCT_PROJECT_NAME) return `project '${CONDUCT_PROJECT_NAME}' is not possible: an agent cannot be a section lead`;
  if (opts.label !== undefined && typeof opts.label !== 'string') return 'label must be a string';
  if (opts.schema !== undefined) {
    try { checkSchema(opts.schema); } catch (e) { return `schema is outside the supported subset: ${errMsg(e)}`; }
  }
  return null;
}

// spawn_instance's arguments for an agent: the caller's, over the defaults.
function spawnArgs({ schema: _schema, label: _label, timeoutMs: _timeoutMs, ...args }: Record<string, unknown>, label: string | null): Record<string, unknown> {
  const placed = args.playbook !== undefined || args.stage !== undefined || args.provenance !== undefined;
  return {
    mode: 'bypassPermissions',
    ...(label ? { title: label.slice(0, MAX_TITLE_LEN) } : {}),
    ...(placed ? {} : { playbook: 'freeform', stage: 'freeform' }),
    ...args,
  };
}

// The error of the session's last turn: the CLI's own text and the provider's status.
function lastTurnError(inst: InstanceLike): { text: string | null; status: number | null } {
  const end = inst.ringSnapshot().findLast((ev) => ev.kind === 'turn_end');
  return end?.kind === 'turn_end' ? { text: end.errorText ?? null, status: end.apiErrorStatus ?? null } : { text: null, status: null };
}

export class RunAgents {
  limit = RUN_AGENTS_MAX;
  readonly #instances: InstanceManagerLike;
  readonly #runs = new Map<string, AgentRun>();
  // One line for every program, first in first out.
  readonly #queue: AgentTask[] = [];
  #live = 0;
  #suspended = false;

  constructor(instances: InstanceManagerLike) { this.#instances = instances; }

  openRun(runId: string): void { this.#runs.set(runId, { ending: false, tasks: new Set() }); }

  // Never rejects. Resolves once the worker is retired, or was never started.
  start(input: AgentStart): Promise<AgentReply> {
    const { runId, prompt, opts, signal } = input;
    const label = typeof opts.label === 'string' && opts.label.trim() !== '' ? opts.label.trim() : null;
    const fault = inputFault(prompt, opts);
    if (fault) return Promise.resolve(failed({ code: 'ARGS_INVALID', message: fault }, label));
    const run = this.#runs.get(runId);
    if (!run || run.ending || signal.aborted) return Promise.resolve(failed(RUN_ENDING, label));
    let reply!: (r: AgentReply) => void;
    const done = new Promise<AgentReply>((r) => { reply = r; });
    const task: AgentTask = {
      ...input, label, schema: opts.schema as JsonSchema | undefined, timeoutMs: clampAgentTimeoutMs(opts.timeoutMs),
      cause: null, stopper: new AbortController(), watch: null, reply, done,
    };
    run.tasks.add(task);
    void done.then(() => { run.tasks.delete(task); });
    signal.addEventListener('abort', () => { this.#stop(task, RUN_ENDING); }, { once: true });
    this.#queue.push(task);
    this.#admit();
    return done;
  }

  // Stops every agent of the program, queued ones included, and resolves once
  // their workers are retired. Never rejects; a second call waits for the same end.
  async endRun(runId: string): Promise<void> {
    const run = this.#runs.get(runId);
    if (!run) return;
    run.ending = true;
    const tasks = [...run.tasks];
    for (const task of tasks) this.#stop(task, RUN_ENDING);
    await Promise.all(tasks.map((t) => t.done));
    this.#runs.delete(runId);
  }

  // A usage-limit stop was routed: nothing re-drives an agent, so each one in the
  // stopped session trees fails now.
  usageLimitReached(): void {
    for (const run of this.#runs.values()) {
      for (const task of [...run.tasks]) {
        const caller = this.#instances.anyForSession(task.callerId);
        if (caller && this.#instances._inUsageWindowFlow(caller)) this.#stop(task, USAGE_LIMIT);
      }
    }
  }

  // While a restart is being prepared nothing starts and no finished turn is
  // judged: the restart itself stops the turns.
  suspend(): void { this.#suspended = true; }

  resume(): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    for (const run of this.#runs.values()) for (const task of run.tasks) task.watch?.evaluate();
    this.#admit();
  }

  #stop(task: AgentTask, cause: Cause): void {
    if (task.cause) return;
    task.cause = cause;
    task.stopper.abort();
    const at = this.#queue.indexOf(task);
    if (at < 0) return;
    this.#queue.splice(at, 1);
    task.reply(failed(cause, task.label));
  }

  #admit(): void {
    while (!this.#suspended && this.#live < this.limit) {
      const task = this.#queue.shift();
      if (!task) return;
      this.#live += 1;
      void this.#run(task)
        .catch((e: unknown): AgentReply => {
          console.error(`run agents: ${task.runId}: an agent failed unexpectedly:`, e);
          return failed({ code: 'INTERNAL', message: errMsg(e) }, task.label);
        })
        .then((r) => {
          this.#live -= 1;
          task.reply(r);
          this.#admit();
        });
    }
  }

  async #run(task: AgentTask): Promise<AgentReply> {
    const { callerId, label } = task;
    if (this.#instances.anyForSession(callerId)?.summary().overageActive) return failed(USAGE_LIMIT, label);
    const timer = setTimeout(() => {
      this.#stop(task, { code: 'AGENT_TIMEOUT', message: `not finished after ${describeDuration(task.timeoutMs)}` });
    }, task.timeoutMs);
    try {
      const spawned = await task.spawn(spawnArgs(task.opts, label), task.stopper.signal);
      if ('code' in spawned) return failed(task.cause ?? { code: spawned.code, message: spawned.reason }, label);
      const inst = this.#instances.anyForSession(spawned.sessionId);
      if (!inst) return failed(task.cause ?? { code: 'AGENT_EXITED', message: `its process ended${exitDetail(this.#instances, spawned.sessionId)}` }, label, spawned.sessionId);
      try {
        return await this.#drive(task, inst);
      } finally {
        await this.#retire(inst, { type: 'conductor', sessionId: callerId });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // Prompts the worker and waits for its outcome or the task's stop, whichever is first.
  async #drive(task: AgentTask, inst: InstanceLike): Promise<AgentReply> {
    const { schema, stopper: { signal } } = task;
    // Stopped while its worker started: nothing is sent.
    if (signal.aborted) return this.#replyFor(task, inst, null);
    // A worker's own backend can put its session tree under a limit its caller
    // was free of. A send would then be queued and start no turn.
    const send = async (text: string): Promise<void> => {
      if (inst.summary().overageActive) throw new Error(USAGE_LIMIT.message);
      await inst.promptOrQueueSteer(text, [], { author: 'conductor', actor: { type: 'conductor', sessionId: task.callerId } });
    };
    const watch = task.watch = watchSession({
      instances: this.#instances, inst, send, failOnStop: true, paused: () => this.#suspended,
      ...(schema ? { structured: { schema, retries: DEFAULT_JSON_SCHEMA_RETRIES } } : {}),
    });
    const stopAnswering = this.#answerAsks(task, inst);
    try {
      const stopped = new Promise<null>((r) => { signal.addEventListener('abort', () => r(null), { once: true }); });
      const sent = send(schema ? `${task.prompt}\n\n${structuredOutputFragment(schema)}` : task.prompt)
        .then(() => { watch.evaluate(); return watch.outcome; }, (e: unknown): SessionOutcome => ({ kind: 'send_failed', message: errMsg(e) }));
      return this.#replyFor(task, inst, await Promise.race([stopped, sent, watch.outcome]));
    } finally {
      watch.stop();
      stopAnswering();
    }
  }

  // Its reply, read before the worker is retired. A null outcome is a stopped task.
  #replyFor(task: AgentTask, inst: InstanceLike, outcome: SessionOutcome | null): AgentReply {
    if (outcome?.kind === 'completed') return { ok: true, value: task.schema ? outcome.value : outcome.text ?? '' };
    const { text, status } = lastTurnError(inst);
    const cause = (): Cause => {
      if (!outcome) {
        const jobs = inst.backgroundJobs.map((j) => `"${j.title}"`);
        const cause = task.cause ?? RUN_ENDING;
        return cause.code === 'AGENT_TIMEOUT' && jobs.length > 0
          ? { ...cause, message: `${cause.message}; still running in the background: ${jobs.join(', ')}` } : cause;
      }
      if (outcome.kind !== 'exited' && inst.summary().overageActive) return USAGE_LIMIT;
      switch (outcome.kind) {
        case 'schema_mismatch': return {
          code: 'AGENT_SCHEMA_MISMATCH', schemaErrors: outcome.errors,
          message: `the final message did not match the schema after ${outcome.retries} retries: ${outcome.errors.join('; ')}`,
        };
        case 'turn_error': return { code: 'AGENT_TURN_ERROR', message: text ?? 'its last turn ended in an error', ...(status === null ? {} : { apiStatus: status }) };
        case 'interrupted': return { code: 'AGENT_INTERRUPTED', message: 'its turn was stopped and nobody prompted it again' };
        case 'exited': return { code: 'AGENT_EXITED', message: `its process ended before it finished${outcome.detail}` };
        case 'send_failed': return { code: 'AGENT_PROMPT_FAILED', message: `prompting it failed: ${outcome.message}` };
      }
    };
    return failed(cause(), task.label, inst.sessionId, lastText(inst, text));
  }

  // An agent's questions and plans get the no-person answers. Read off its events:
  // a conducted session's summary never says it is waiting on the user.
  #answerAsks(task: AgentTask, inst: InstanceLike): () => void {
    const answer = askAnswerer(inst, 'conductor', (message) => { this.#stop(task, { code: 'AGENT_PROMPT_FAILED', message }); });
    const answered = new Set<string>();
    const onEvent = (ev: UiEvent | null, replayed?: boolean): void => {
      if (!ev || replayed) return;
      for (const fact of askFactsOfEvent(ev)) {
        if (fact.t !== 'toolAsk') continue;
        if (fact.toolUseId) {
          if (answered.has(fact.toolUseId)) continue;
          answered.add(fact.toolUseId);
        }
        answer(fact.kind);
      }
    };
    inst.on('event', onEvent);
    return () => { inst.off('event', onEvent); };
  }

  async #retire(inst: InstanceLike, actor: Actor): Promise<void> {
    try { await this.#instances.remove(inst.id, { actor }); }
    catch (e) {
      // Already gone: it exited, or the user removed it.
      if (isRecord(e) && e.statusCode === 404) return;
      console.error(`run agents: retiring ${inst.sessionId} failed:`, e);
    }
  }
}

// The message opens with who failed: an uncaught error keeps only its name,
// message and code.
function failed(cause: Cause, label: string | null, sessionId: string | null = null, output: string | null = null): AgentReply {
  const who = [label === null ? null : `"${label}"`, sessionId === null ? null : `(${sessionId})`].filter(Boolean).join(' ');
  return { ok: false, error: { ...cause, message: `agent${who ? ` ${who}` : ''}: ${cause.message}`, output, sessionId, label } };
}
