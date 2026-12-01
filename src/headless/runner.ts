// The headless run: spawn one New-conductor root, give it the prompt, answer
// the root's own asks with no person present, and resolve once the root and its
// whole owned tree are quiescent (InstanceManager.isTreeQuiescent) for the
// settle window. Workers and section leads keep routing their asks to their
// owners; only the root is watched. Nothing is torn down here: the entry writes
// the result and exits, leaving state as a normal cc death leaves it.

import { newConductorSpawnBody } from '../../shared/newConductor.ts';
import { spawnFromBody } from '../spawnRequest.ts';
import { IDLE_DRAIN_SETTLE_MS } from '../idleSubscriptions.ts';
import { flushCostWrites, getSessionStats } from '../costTracking.ts';
import { reconstructMessages } from '../mcp/messageReconstruction.ts';
import { HEADLESS_FRAGMENT, schemaRetryPrompt, structuredOutputFragment } from './fragment.ts';
import { capSchemaErrors, checkStructuredOutput, type StructuredOutput } from './structured.ts';
import { forceInterrupt, rootAskAnswerer } from './rootPolicy.ts';
import { EXIT_CODES, signalExitCode, type HeadlessReason, type HeadlessResult } from './result.ts';
import type { HeadlessMode } from './args.ts';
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
  // `--json-schema`: the root's final message is checked against it before the run completes.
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

// The root's last top-level assistant text, or null.
function lastText(root: InstanceLike): string | null {
  const msgs = reconstructMessages(root.ringSnapshot(), false).filter((m) => m.text.trim() !== '');
  return msgs.at(-1)?.text ?? null;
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
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  // The root's asks, answered with no person present (src/headless/rootPolicy.ts); set when it spawns.
  let answerAsk: ((s: InstanceSummary) => void) | null = null;
  // Schema re-prompts sent so far; `awaitingRetryTurn` holds from a re-prompt's send until the tree is next seen busy.
  let retriesUsed = 0;
  let awaitingRetryTurn = false;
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

  const clearSettle = () => { if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; } };

  function detach(): void {
    clearSettle();
    instances.off('status', onStatus);
    instances.off('subscription_changed', evaluate);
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
    clearSettle();
    deliver(snapshot(reason, EXIT_CODES[reason], error, await rolledCost(root)));
  };

  function evaluate(): void {
    if (!root || ending) return;
    if (!instances.isTreeQuiescent(root.id)) { clearSettle(); awaitingRetryTurn = false; return; }
    settleTimer ??= setTimeout(onSettle, IDLE_DRAIN_SETTLE_MS);
  }

  function onSettle(): void {
    settleTimer = null;
    if (!root || ending || !instances.isTreeQuiescent(root.id)) return;
    // A re-prompt was sent but its turn has not begun: nothing new to judge.
    if (awaitingRetryTurn) return;
    if (root.summary().lastTurnError === true) {
      end('conductor_error', "the root conductor's last turn ended in an error").catch(failRun);
      return;
    }
    if (structured) {
      const check = checkStructuredOutput(structured.schema, lastText(root));
      if (!check.ok) {
        const errors = capSchemaErrors(check.errors);
        if (retriesUsed < structured.retries) { retrySchema(root, structured, errors); return; }
        end('schema_mismatch', `the root conductor's last message did not match --json-schema after ${structured.retries} ${structured.retries === 1 ? 'retry' : 'retries'}: ${errors.join('; ')}`).catch(failRun);
        return;
      }
      structuredValue = check.value;
    }
    end('completed', null).catch(failRun);
  }

  // Sends the schema re-prompt. The flag is set before the send: the send's own
  // status event may re-arm the settle timer.
  function retrySchema(r: InstanceLike, s: StructuredOutput, errors: string[]): void {
    retriesUsed += 1;
    awaitingRetryTurn = true;
    r.promptOrQueueSteer(schemaRetryPrompt(errors, retriesUsed, s.retries, s.schema), [], { author: 'human' })
      .catch((e: unknown) => end('conductor_error', `re-prompting the root conductor failed: ${errMsg(e)}`))
      .catch(failRun);
  }

  function rootDied(status: string): void {
    const cause = root?.sessionId ? instances.exitCauseFor(root.sessionId) : null;
    const detail = cause ? ` (code ${cause.code}, signal ${cause.signal}${cause.stderrTail ? `; stderr: ${cause.stderrTail.trim()}` : ''})` : '';
    end('conductor_error', `the root conductor ${status} before the run completed${detail}`).catch(failRun);
  }

  function onStatus(s: InstanceSummary): void {
    if (!root || ending) return;
    if (s.id === root.id) {
      if (s.status === 'exited' || s.status === 'crashed') { rootDied(s.status); return; }
      answerAsk?.(s);
    }
    evaluate();
  }

  function onSignal(signal: NodeJS.Signals): void {
    const exitCode = signalExitCode(signal);
    const error = `interrupted by ${signal}`;
    // A second signal, or one landing while the run is already ending: now.
    if (ending) { deliver(snapshot('signal', exitCode, error, firstSignalCost)); return; }
    ending = true;
    signalled = signal;
    clearSettle();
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
      });
    } catch (e) {
      await end('conductor_error', `spawning the root conductor failed: ${errMsg(e)}`);
      return;
    }
    if (ending) return;
    root = spawned;
    answerAsk = rootAskAnswerer(spawned, (message) => { end('conductor_error', message).catch(failRun); });
    onRoot?.(spawned);
    instances.on('status', onStatus);
    instances.on('subscription_changed', evaluate);
    if (spawned.status === 'exited' || spawned.status === 'crashed') { rootDied(spawned.status); return; }
    try {
      await spawned.promptOrQueueSteer(`${HEADLESS_FRAGMENT}\n\n${prompt}${structured ? `\n\n${structuredOutputFragment(structured.schema)}` : ''}`, [], { author: 'human' });
    } catch (e) {
      await end('conductor_error', `prompting the root conductor failed: ${errMsg(e)}`);
      return;
    }
    evaluate();
  })().catch(failRun);

  return result;
}
