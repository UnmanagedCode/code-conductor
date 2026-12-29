// Waits until one prompted session has really finished, and judges its final
// message: the loop behind the headless run's root (src/headless/runner.ts) and
// the agents of a background program (src/codeMode/runAgents.ts).
//
// "Finished" is InstanceManager.isTreeQuiescent held for IDLE_DRAIN_SETTLE_MS.
// Nothing here ends the session: the caller maps the outcome and decides.

import { IDLE_DRAIN_SETTLE_MS } from './idleSubscriptions.ts';
import { reconstructMessages } from './mcp/messageReconstruction.ts';
import { schemaRetryPrompt } from './headless/fragment.ts';
import { capSchemaErrors, checkStructuredOutput, type StructuredOutput } from './headless/structured.ts';
import type { InstanceLike, InstanceManagerLike, InstanceSummary } from './instanceTypes.ts';
import { errMsg } from '../shared/basics.ts';

export type SessionOutcome =
  // `value` is the parsed final message under a schema, else null.
  | { kind: 'completed'; text: string | null; value: unknown }
  | { kind: 'schema_mismatch'; errors: string[]; retries: number }
  | { kind: 'turn_error' }
  | { kind: 'interrupted' }
  // `detail` is `exitDetail`'s.
  | { kind: 'exited'; status: string; detail: string }
  | { kind: 'send_failed'; message: string };

export interface SessionWatchInput {
  instances: InstanceManagerLike;
  inst: InstanceLike;
  // Sends a schema re-prompt to the session.
  send(text: string): Promise<unknown>;
  structured?: StructuredOutput;
  // A stop requested during the last turn is `interrupted`. Without it such a
  // turn is judged as the CLI reported it.
  failOnStop?: boolean;
  // While true nothing is judged; call `evaluate` when it turns false.
  paused?: () => boolean;
}

export interface SessionWatch {
  // Never rejects; pending for good once `stop` is called first.
  outcome: Promise<SessionOutcome>;
  evaluate(): void;
  stop(): void;
}

// The session's last top-level assistant text, or null. `except` is a text to
// pass over: the CLI also writes a failed turn's error as a message.
export function lastText(inst: InstanceLike, except: string | null = null): string | null {
  const skip = except?.trim() ?? '';
  const msgs = reconstructMessages(inst.ringSnapshot(), false).filter((m) => m.text.trim() !== '' && m.text.trim() !== skip);
  return msgs.at(-1)?.text ?? null;
}

// How the session's process ended, as a parenthesis with a leading space, or ''
// when no cause is recorded (a commanded exit).
export function exitDetail(instances: Pick<InstanceManagerLike, 'exitCauseFor'>, sessionId: string): string {
  const cause = instances.exitCauseFor(sessionId);
  return cause ? ` (code ${cause.code}, signal ${cause.signal}${cause.stderrTail ? `; stderr: ${cause.stderrTail.trim()}` : ''})` : '';
}

// Start it before the session's first prompt; a session with no turn behind it is not finished.
export function watchSession({ instances, inst, send, structured, failOnStop = false, paused = () => false }: SessionWatchInput): SessionWatch {
  let over = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  // Schema re-prompts sent so far; `awaitingRetryTurn` holds from a re-prompt's send until the tree is next seen busy.
  let retriesUsed = 0;
  let awaitingRetryTurn = false;
  let resolveOutcome!: (o: SessionOutcome) => void;
  const outcome = new Promise<SessionOutcome>((r) => { resolveOutcome = r; });

  const clearSettle = () => { if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; } };

  function stop(): void {
    over = true;
    clearSettle();
    instances.off('status', onStatus);
    instances.off('subscription_changed', evaluate);
  }

  function finish(o: SessionOutcome): void {
    if (over) return;
    stop();
    resolveOutcome(o);
  }

  function evaluate(): void {
    if (over) return;
    if (!instances.isTreeQuiescent(inst.id)) { clearSettle(); awaitingRetryTurn = false; return; }
    settleTimer ??= setTimeout(onSettle, IDLE_DRAIN_SETTLE_MS);
  }

  function onSettle(): void {
    settleTimer = null;
    if (over || paused() || !instances.isTreeQuiescent(inst.id)) return;
    // A re-prompt was sent but its turn has not begun: nothing new to judge.
    if (awaitingRetryTurn) return;
    // Before the error check: the CLI reports an interrupted turn as an errored one.
    if (failOnStop && inst.stopRequestedThisTurn) { finish({ kind: 'interrupted' }); return; }
    if (inst.summary().lastTurnError === true) { finish({ kind: 'turn_error' }); return; }
    const text = lastText(inst);
    if (!structured) { finish({ kind: 'completed', text, value: null }); return; }
    const check = checkStructuredOutput(structured.schema, text);
    if (check.ok) { finish({ kind: 'completed', text, value: check.value }); return; }
    const errors = capSchemaErrors(check.errors);
    if (retriesUsed < structured.retries) retrySchema(structured, errors);
    else finish({ kind: 'schema_mismatch', errors, retries: structured.retries });
  }

  // Sends the schema re-prompt. The flag is set before the send: the send's own
  // status event may re-arm the settle timer.
  function retrySchema(s: StructuredOutput, errors: string[]): void {
    retriesUsed += 1;
    awaitingRetryTurn = true;
    send(schemaRetryPrompt(errors, retriesUsed, s.retries, s.schema))
      .catch((e: unknown) => { finish({ kind: 'send_failed', message: errMsg(e) }); });
  }

  function died(status: string): void {
    finish({ kind: 'exited', status, detail: inst.sessionId ? exitDetail(instances, inst.sessionId) : '' });
  }

  function onStatus(s: InstanceSummary): void {
    if (s.id === inst.id && (s.status === 'exited' || s.status === 'crashed')) { died(s.status); return; }
    evaluate();
  }

  instances.on('status', onStatus);
  instances.on('subscription_changed', evaluate);
  if (inst.status === 'exited' || inst.status === 'crashed') died(inst.status);
  return { outcome, evaluate, stop };
}
