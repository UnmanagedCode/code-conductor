// The headless run: spawn one New-conductor root, give it the prompt, answer
// the root's own asks with no person present, and resolve once the root and its
// whole owned tree are quiescent (InstanceManager.isTreeQuiescent) for the
// settle window. Workers and section leads keep routing their asks to their
// owners; only the root is watched. Nothing is torn down here: the entry writes
// the result and exits, leaving state as a normal cc death leaves it.

import { newConductorSpawnBody } from '../../shared/newConductor.ts';
import { spawnFromBody } from '../spawnRequest.ts';
import { flushCostWrites, getSessionStats } from '../costTracking.ts';
import { lastText, watchSession, type SessionOutcome, type SessionWatch } from '../sessionWatch.ts';
import { headlessFragment, structuredOutputFragment } from './fragment.ts';
import type { StructuredOutput } from './structured.ts';
import { forceInterrupt, rootAskAnswerer } from './rootPolicy.ts';
import { EXIT_CODES, signalExitCode, type HeadlessReason, type HeadlessResult } from './result.ts';
import type { HeadlessMode } from './args.ts';
import { isDeadStatus } from '../instanceStatus.ts';
import type { InstanceLike, InstanceManagerLike, InstanceSummary } from '../instanceTypes.ts';
import { errMsg } from '../../shared/basics.ts';

const SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

export interface SignalSource {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  off(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export interface RunHeadlessInput {
  instances: InstanceManagerLike;
  prompt: string;
  mode: HeadlessMode;
  clock?: { now(): number };
  signals?: SignalSource;
  // Handed the run's handle synchronously, before the spawn starts.
  expose?: (handle: RunHandle) => void;
  // Handed the root synchronously once it is spawned, before its first prompt.
  onRoot?: (root: InstanceLike) => void;
  // `--json-schema`: the root submits its result against it before the run completes.
  structured?: StructuredOutput;
}

// The root's session facts so far: null until the root is spawned.
export interface RunFacts {
  sessionId: string | null;
  text: string | null;
  durationMs: number;
}

// What the entry's catch-all reads (src/headless/entry.ts) to keep a result's
// session facts, and the first signal's cost read (null until a signal).
export interface RunHandle {
  facts(): RunFacts | null;
  signalCostRead(): Promise<number | null> | null;
  // Stop listening (signals, manager events) without resolving: the entry has
  // written a result of its own.
  detach(): void;
  // End the run as a conductor_error naming `error` (the stream's cap or
  // failure, a closed stdout); a no-op once the run is ending.
  fail(error: string): void;
}

export function runHeadless({ instances, prompt, mode, clock = Date, signals = process, expose, onRoot, structured }: RunHeadlessInput): Promise<HeadlessResult> {
  const t0 = clock.now();
  // The root plus its spawned tree, from costs.jsonl (claude-backend turns
  // only). Best-effort: a failed read costs the result its costUsd, nothing
  // else, and is logged once per run however many reads fail.
  let costWarned = false;
  const rolledCost = async (r: InstanceLike | null): Promise<number | null> => {
    const sid = r?.sessionId;
    if (!sid) return null;
    try {
      await flushCostWrites();
      return (await getSessionStats(sid)).rolled.cost_usd;
    } catch (e) {
      if (!costWarned) console.warn(`headless: reading the run's cost failed, costUsd is null: ${errMsg(e)}`);
      costWarned = true;
      return null;
    }
  };
  let root: InstanceLike | null = null;
  let ending = false;
  let delivered = false;
  // Judges when the root is done (src/sessionWatch.ts); set when it spawns.
  let watch: SessionWatch | null = null;
  // The root's asks, answered with no person present (src/headless/rootPolicy.ts); set when it spawns.
  let answerAsk: ((s: InstanceSummary) => void) | null = null;
  let structuredValue: unknown = null;
  let signalled: NodeJS.Signals | null = null;
  // The cost as read when the first signal arrived, once that read finished — what a second signal reports.
  let firstSignalCost: number | null = null;
  let firstSignalRead: Promise<number | null> | null = null;
  let resolveResult!: (r: HeadlessResult) => void;
  const result = new Promise<HeadlessResult>((r) => { resolveResult = r; });

  const snapshot = (reason: HeadlessReason, exitCode: number, error: string | null, costUsd: number | null): HeadlessResult => ({
    reason,
    exitCode,
    sessionId: root?.sessionId ?? null,
    text: root ? lastText(root) : null,
    costUsd,
    durationMs: root ? clock.now() - t0 : null,
    error,
    structured: reason === 'completed' ? structuredValue : null,
  });

  function detach(): void {
    watch?.stop();
    instances.off('status', onStatus);
    for (const s of SIGNALS) signals.off(s, onSignal);
  }

  const deliver = (r: HeadlessResult) => {
    if (delivered) return;
    delivered = true;
    detach();
    resolveResult(r);
  };

  // Anything the runner's own async paths throw: the run still ends, as a
  // signal if one was seen.
  const failRun = (e: unknown) => {
    ending = true;
    const error = `the headless run failed: ${errMsg(e)}`;
    if (signalled) deliver(snapshot('signal', signalExitCode(signalled), `interrupted by ${signalled}; then ${error}`, firstSignalCost));
    else deliver(snapshot('conductor_error', EXIT_CODES.conductor_error, error, null));
  };

  // The one terminal path for everything but a repeated signal.
  const end = async (reason: Exclude<HeadlessReason, 'signal'>, error: string | null) => {
    if (ending) return;
    ending = true;
    watch?.stop();
    deliver(snapshot(reason, EXIT_CODES[reason], error, await rolledCost(root)));
  };

  // The result each outcome of the root's watch is.
  function onOutcome(o: SessionOutcome): Promise<void> {
    switch (o.kind) {
      case 'completed':
        structuredValue = o.value;
        return end('completed', null);
      case 'schema_mismatch':
        return end('schema_mismatch', `the root conductor submitted no output matching the schema after ${o.retries} ${o.retries === 1 ? 'retry' : 'retries'}: ${o.errors.join('; ')}`);
      case 'send_failed':
        return end('conductor_error', `re-prompting the root conductor failed: ${o.message}`);
      case 'exited':
        return end('conductor_error', `the root conductor ${o.status} before the run completed${o.detail}`);
      // `interrupted` needs `failOnStop`, which this watch does not set.
      case 'interrupted':
      case 'turn_error':
        return end('conductor_error', "the root conductor's last turn ended in an error");
    }
  }

  function onStatus(s: InstanceSummary): void {
    if (!root || ending || s.id !== root.id || isDeadStatus(s.status)) return;
    answerAsk?.(s);
  }

  function onSignal(signal: NodeJS.Signals): void {
    const exitCode = signalExitCode(signal);
    const error = `interrupted by ${signal}`;
    // A second signal, or one landing while the run is already ending: now.
    if (ending) { deliver(snapshot('signal', exitCode, error, firstSignalCost)); return; }
    ending = true;
    signalled = signal;
    watch?.stop();
    const r = root;
    firstSignalRead = rolledCost(r).then((c) => { firstSignalCost = c; return c; });
    void (async () => {
      if (r) await forceInterrupt(r);
      deliver(snapshot('signal', exitCode, error, await rolledCost(r)));
    })().catch(failRun);
  }

  for (const s of SIGNALS) signals.on(s, onSignal);
  expose?.({
    facts: () => (root ? { sessionId: root.sessionId ?? null, text: lastText(root), durationMs: clock.now() - t0 } : null),
    signalCostRead: () => firstSignalRead,
    detach,
    fail: (error) => { end('conductor_error', error).catch(failRun); },
  });

  void (async () => {
    let spawned: InstanceLike;
    try {
      spawned = await spawnFromBody(instances, {
        ...newConductorSpawnBody(mode),
        ...(mode === 'plan' ? { autoApprovePlan: true } : {}),
      }, { outputSchema: structured?.schema });
    } catch (e) {
      await end('conductor_error', `spawning the root conductor failed: ${errMsg(e)}`);
      return;
    }
    if (ending) return;
    root = spawned;
    const send = (text: string) => spawned.promptOrQueueSteer(text, [], { author: 'human' });
    answerAsk = rootAskAnswerer(spawned, (message) => { end('conductor_error', message).catch(failRun); });
    onRoot?.(spawned);
    instances.on('status', onStatus);
    watch = watchSession({ instances, inst: spawned, send, schemaRetries: structured?.retries });
    watch.outcome.then(onOutcome).catch(failRun);
    if (isDeadStatus(spawned.status)) return;
    try {
      await send(`${headlessFragment(!!structured)}\n\n${prompt}${structured ? `\n\n${structuredOutputFragment()}` : ''}`);
    } catch (e) {
      await end('conductor_error', `prompting the root conductor failed: ${errMsg(e)}`);
      return;
    }
    watch.evaluate();
  })().catch(failRun);

  return result;
}
