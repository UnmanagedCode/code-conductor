// The one path by which an MCP tool sends to a worker: findSendTarget, then
// deliver. A tool does its own work between the two calls.

import { getInst, type SoftRefusal } from './sessionLookup.ts';
import { TEXT_LIMITS } from './limits.ts';
import type { McpCtx } from './handlers.ts';
import type { InstanceLike } from '../instanceTypes.ts';
import type { OutsidePromptFields } from '../promptAuthor.ts';
import type { PromptAuthor } from '../../shared/uiEvent.ts';

// The `noCallback` result field of a call to a session outside the caller's tree.
export const NO_CALLBACK = 'You will not be woken when this session\'s turn ends: it is not in your tree. '
  + 'A conductor the user handed it to can take it over with adopt_session.';

// Record the caller's OWNERSHIP of the target, so the wake the turn arms goes
// to the conductor that drove it. Call it BEFORE the send: the arm happens
// synchronously inside prompt() → _setStatus('turn'), so a later record is too
// late for that turn. True when the target is outside the caller's tree, so the
// result must say that no wake will come.
//
// A failure to record (e.g. the caller died in between) must never turn a
// successful prompt-send into an error.
// `idleTimeoutSeconds` is the MCP param, in whole seconds; everything below
// this call is ms.
function noteOwnership({ instances, callerId }: McpCtx, sessionId: string, idleTimeoutSeconds?: number): boolean {
  if (!callerId) return false;            // anonymous /mcp — a UI/REST-shaped call
  if (callerId === sessionId) return false; // a session cannot wait on its own turn
  if (!instances) return false;           // unreachable (getInst threw)
  try {
    return !instances.noteDispatch(callerId, sessionId, idleTimeoutSeconds == null ? undefined : idleTimeoutSeconds * 1000);
  } catch { return false; /* soft: a lost wake must not fail the send */ }
}

// The conductor sends' `humanPrompts` and `pluginPrompts` result fields: the
// user's and plugins' prompts into the target that the caller's next wake about
// it will report — the send joined or follows a turn one of them started. Read
// just before the send.
function outsidePromptsFields(
  { instances, callerId, limits = TEXT_LIMITS }: McpCtx, inst: InstanceLike,
): OutsidePromptFields {
  const callerInstanceId = callerId ? instances?.liveForSession(callerId)?.id ?? null : null;
  return instances?.pendingOutsidePrompts(inst.id, callerInstanceId, limits.humanPromptQuote) ?? {};
}

// A non-root conductor (a section lead) is attributed to itself; with no caller
// the actor is left empty, which leaves Instance.prompt's root fallback.
function senderActor(callerId: string | null | undefined): { actor?: { type: 'conductor'; sessionId: string } } {
  return callerId ? { actor: { type: 'conductor', sessionId: callerId } } : {};
}

function switchingModelRefusal(sessionId: string, inst: InstanceLike) {
  const switching = inst.transition.switchPair!;
  const crossed = switching.fromBackend !== switching.toBackend;
  const what = crossed
    ? `${switching.from} on ${switching.fromBackend} → ${switching.to} on ${switching.toBackend}`
    : `${switching.from} → ${switching.to}`;
  return { ok: false as const, code: 'SESSION_SWITCHING_MODEL', sessionId, from: switching.from, to: switching.to,
    fromBackend: switching.fromBackend, toBackend: switching.toBackend,
    reason: `session is restarting to switch model ${what}; no prompt was sent — retry once it is idle.` };
}

// The session is being switched or rewritten.
function rewriteRefusal(inst: InstanceLike | null | undefined, sessionId: string): SoftRefusal | null {
  const held = inst?.transition.blockedBy('prompt');
  if (!held) return null;
  if (held === 'model-switch') return switchingModelRefusal(sessionId, inst!);
  return { ok: false, code: 'SESSION_ROTATING', sessionId,
    reason: 'the session is being rewritten (rewind or prune); nothing was sent or changed — '
      + 'retry once it completes.' };
}

// Soft refusal for a worker the overage stop left UN-ARMED. A send to it can be
// neither delivered (the account is still throttled) nor queued (the queue flushes
// only on a resume deadline this session deliberately does not have — its conductor
// is the sole driver). A normal result carrying a `code`, not a throw: that is this
// surface's convention, and a conductor that was just told to re-drive these workers
// hitting one before the window resets is a correctable mistake, not a bug. The WS
// path keeps the throw — `ack ok:false` plus a failed send is the right shape for a
// human at a composer.
function overageUnarmedRefusal(inst: InstanceLike): SoftRefusal | null {
  if (!inst.overageSendRefused) return null;
  return {
    ok: false, code: 'OVERAGE_STOPPED_UNARMED', sessionId: inst.sessionId,
    reason: 'this worker was stopped for account overage and left un-armed — its resume is ' +
      'the conductor\'s to drive, not the rate-limit window\'s, so a send to it can be neither ' +
      'delivered nor queued. You will be prompted when the window resets — re-drive it then.',
  };
}

// Find the worker, or refuse. Changes nothing.
export async function findSendTarget(
  { instances }: McpCtx, sessionId: string,
): Promise<{ inst: InstanceLike } | { soft: SoftRefusal }> {
  // Ahead of the live lookup: a rewrite or a restart model switch leaves the
  // worker without a process for a moment, where getInst would answer
  // SESSION_NOT_LIVE with resume advice that does not apply.
  const held = typeof sessionId === 'string' && sessionId ? instances?.anyForSession(sessionId) : null;
  const rewriting = rewriteRefusal(held, sessionId);
  if (rewriting) return { soft: rewriting };
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r;
  const unarmed = overageUnarmedRefusal(r.inst);
  return unarmed ? { soft: unarmed } : r;
}

// The process went away while the caller was between the two calls: answer as
// the next call would.
async function goneRefusal({ instances }: McpCtx, sessionId: string): Promise<SoftRefusal> {
  const r = await getInst(instances, sessionId);
  if ('soft' in r) return r.soft;
  return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
    reason: `session ${sessionId}'s process went away during this call and is running again; `
      + 'nothing was sent — retry.' };
}

// Refuse again, record ownership, send. The second check covers whatever the
// caller awaited since findSendTarget; nothing may be awaited between it and the
// send. `undo` reverts what the caller already changed for this send; it runs
// whenever nothing was sent. `author` is who wrote the text: the calling
// conductor, unless the tool says otherwise; only a conductor's own text names
// the caller as the turn's actor.
export async function deliver(
  ctx: McpCtx, inst: InstanceLike, text: string,
  opts: { idleTimeoutSeconds?: number; author?: PromptAuthor; undo?: () => void | Promise<unknown> } = {},
): Promise<{ soft: SoftRefusal } | (OutsidePromptFields & { noCallback?: string })> {
  const sessionId = inst.sessionId as string;
  const { author = 'conductor' } = opts;
  const rewriting = rewriteRefusal(inst, sessionId);
  const gone = !rewriting && !inst.proc;
  const refused = rewriting ?? (gone ? null : overageUnarmedRefusal(inst));
  let failure: unknown;
  if (!refused && !gone) {
    const outsideTree = noteOwnership(ctx, sessionId, opts.idleTimeoutSeconds);
    const outsidePrompts = outsidePromptsFields(ctx, inst);
    try {
      await inst.promptOrQueueSteer(text, [], { author, ...(author === 'conductor' ? senderActor(ctx.callerId) : {}) });
      return { ...outsidePrompts, ...(outsideTree ? { noCallback: NO_CALLBACK } : {}) };
    } catch (e) { failure = e; }
  }
  await opts.undo?.();   // a throw here reaches the caller: something did change
  if (refused) return { soft: refused };
  if (gone) return { soft: await goneRefusal(ctx, sessionId) };
  throw failure;
}
