// What one session (`Instance.transition`) is going through that other work on
// it must respect: a fork, a rewind, prune or model switch, a respawn, a
// renewal, a removal, and what may overlap them. Holds no
// timers and starts or stops nothing.
import { httpError } from './httpError.ts';
import type { ModelSwitchState } from './instanceTypes.ts';

// What may arrive for a session that is already going through something.
export type TransitionOp =
  | 'rewind' | 'prune' | 'model-switch' | 'fork' | 'respawn'
  | 'renew' | 'request-renewal' | 'prompt' | 'change-effort';
// What refuses it.
export type Held = 'prune' | 'renewal' | 'rewind' | 'model-switch' | 'fork' | 'respawn' | 'resume';

const REWRITE: readonly Held[] = ['prune', 'renewal', 'rewind', 'model-switch', 'fork', 'respawn', 'resume'];

// The one overlap table: what each arriving operation is refused by. The order
// picks the holder a refusal names.
const REFUSED_BY: Readonly<Record<TransitionOp, readonly Held[]>> = {
  'rewind': REWRITE,
  'prune': REWRITE,
  'model-switch': REWRITE,
  'fork': ['prune', 'renewal', 'rewind', 'model-switch', 'fork'],
  'respawn': ['rewind', 'prune', 'model-switch', 'respawn', 'resume'],
  'renew': ['prune', 'rewind', 'model-switch'],
  'request-renewal': ['prune', 'renewal', 'rewind', 'model-switch'],
  'prompt': ['model-switch', 'rewind', 'prune'],
  'change-effort': ['model-switch'],
};

// The operations a replacement that is closing no longer refuses.
const ALLOWED_IN_CLOSING: ReadonlySet<TransitionOp> = new Set(['prompt', 'renew', 'request-renewal', 'change-effort']);

// The questions other modules may ask. Each caller asks one and never combines
// two.
export type TransitionQuestions = Pick<SessionTransition,
  | 'blockedBy' | 'comingBack' | 'deathExpected' | 'deliveryWaits' | 'exitIgnored' | 'dropWaits' | 'wakeWaits' | 'wakeOwed'
  | 'renewing' | 'clearing' | 'heldForRestart' | 'switchPair' | 'unconfirmedFrom' | 'leaving' | 'startRefusal' | 'wireFields'>;

// One operation's hold. `end()` acts only while this hold is still the current
// one, so a late end cannot release a later operation's.
export interface Hold { end(): void }
// A renewal's hold: armed until its `/clear` is sent (`clearing`), then
// `reseeding` until the handoff has been sent or has failed. `end()` answers
// whether this hold was still the current one.
export interface RenewalHold {
  clearing(): void;
  reseeding(): void;
  end(): boolean;
}
// An operation that replaces the process: `preparing` (accepted, still
// checking; the old process is untouched), `replacing` (from the stop until the
// new process is confirmed), `settling` (a model switch is confirmed, so exits
// count again, but its outcome is still being recorded), then `closing`
// (prompts are accepted again while the end is announced). The close is
// synchronous, so no request can arrive in it.
type Replacement =
  | { kind: 'rewind'; phase: 'preparing' | 'replacing' | 'closing' }
  | { kind: 'prune'; phase: 'replacing' | 'closing' }
  | { kind: 'model-switch'; phase: 'replacing' | 'settling' | 'closing'; confirmed: boolean; pair: ModelSwitchState };
// What became of the exits seen during a replacement: `counted` (a confirmed
// switch), `withheld`, so its end owes the archive, or `carried` over a
// restart, so nothing may be archived.
export type Exits = 'counted' | 'withheld' | 'carried';
export interface ReplacementHold {
  closing(): void;
  end(): Exits;
}
export interface RewindHold extends ReplacementHold {
  // The checks passed; the old process is about to be stopped. Throws
  // startRefusal()'s answer.
  replacing(): void;
}
export interface SwitchHold extends ReplacementHold {
  // The new process runs on the target pair.
  confirmed(): void;
}
type Renewal = { phase: 'armed' | 'clearing' | 'reseeding'; hold: RenewalHold };

export class SessionTransition {
  #forkHold: Hold | null = null;
  // Its own field, not a kind of rewrite: each ends only its own hold.
  #respawn: Hold | null = null;
  #renewal: Renewal | null = null;
  #replacement: Replacement | null = null;
  #carryOver = false;
  // A count: a resume's reclaim and a project deletion may both be removing one
  // session, and either giving up must not take back the other's mark.
  #leaving = 0;
  #resuming: () => boolean;
  #settled: () => void;

  // `resuming`: whether the manager holds a resume claim on this session.
  // `settled`: called whenever a respawn, a replacement or a renewal ends.
  constructor({ resuming = () => false, settled = () => {} }: { resuming?: () => boolean; settled?: () => void } = {}) {
    this.#resuming = resuming;
    this.#settled = settled;
  }

  get leaving(): boolean { return this.#leaving > 0; }

  // Marks the session as being removed. The returned function takes back this
  // one mark, once; a removal that goes through never calls it.
  leave(): () => void {
    this.#leaving += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#leaving -= 1;
    };
  }

  // Why nothing may start a CLI for this session, or rewrite its transcript
  // ahead of one: it is being removed, or carried over a cc restart. Null
  // otherwise.
  startRefusal(): Error | null {
    if (this.leaving) return sessionRemovedError();
    return this.#carryOver ? httpError(409, SERVER_RESTARTING.message, { code: SERVER_RESTARTING.code }) : null;
  }

  // A fork is reading the transcript.
  holdFork(): Hold {
    this.#admit('fork');
    const hold: Hold = { end: () => { if (this.#forkHold === hold) this.#forkHold = null; } };
    this.#forkHold = hold;
    return hold;
  }

  beginRewind(): RewindHold {
    this.#admit('rewind');
    const rewind: Replacement = { kind: 'rewind', phase: 'preparing' };
    this.#replacement = rewind;
    return {
      replacing: () => {
        const refusal = this.startRefusal();
        if (refusal) throw refusal;
        if (this.#replacement === rewind) rewind.phase = 'replacing';
      },
      ...this.#ending(rewind),
    };
  }

  // A prune has no checking phase: it stops the process at once.
  beginPrune(): ReplacementHold {
    this.#admit('prune');
    const prune: Replacement = { kind: 'prune', phase: 'replacing' };
    this.#replacement = prune;
    return this.#ending(prune);
  }

  beginSwitch(pair: ModelSwitchState): SwitchHold {
    this.#admit('model-switch');
    const sw: Replacement = { kind: 'model-switch', phase: 'replacing', confirmed: false, pair };
    this.#replacement = sw;
    return {
      confirmed: () => {
        if (this.#replacement !== sw) return;
        sw.confirmed = true;
        sw.phase = 'settling';
      },
      ...this.#ending(sw),
    };
  }

  // The pair a model switch under way is moving between, or null.
  get switchPair(): ModelSwitchState | null {
    return this.#replacement?.kind === 'model-switch' ? this.#replacement.pair : null;
  }

  // The pair a model switch not yet confirmed is leaving, or null.
  get unconfirmedFrom(): { model: string; backend: string } | null {
    const r = this.#replacement;
    if (r?.kind !== 'model-switch' || r.confirmed) return null;
    return { model: r.pair.from, backend: r.pair.fromBackend };
  }

  #ending(replacement: Replacement): ReplacementHold {
    return {
      closing: () => { if (this.#replacement === replacement) replacement.phase = 'closing'; },
      end: () => {
        if (this.#replacement === replacement) {
          this.#replacement = null;
          this.#settled();
        }
        if (this.#carryOver) return 'carried';
        return replacement.kind === 'model-switch' && replacement.confirmed ? 'counted' : 'withheld';
      },
    };
  }

  // A dead session is being started again.
  beginRespawn(): Hold {
    this.#admit('respawn');
    const hold: Hold = {
      end: () => {
        if (this.#respawn !== hold) return;
        this.#respawn = null;
        this.#settled();
      },
    };
    this.#respawn = hold;
    return hold;
  }

  // Whether a process is on its way back: its absence now is not the session's
  // end.
  get comingBack(): boolean { return this.#respawn !== null || this.#replacement !== null; }

  // Whether an exit seen now is one the operation under way expects, so it
  // wakes nobody and ends nothing about the session.
  get deathExpected(): boolean {
    return this.#respawn !== null || (this.#replacement !== null && this.#replacement.phase !== 'preparing');
  }

  // Whether a wake arriving FOR this session must be held: it refuses prompts, or
  // a respawn is bringing its process back. The end of either announces
  // `prompts_unblocked`, which delivers what is held if there is a process.
  get deliveryWaits(): boolean { return this.#respawn !== null || this.blockedBy('prompt') !== null; }

  // A renewal is armed. Arming again while one is armed or clearing is the same
  // renewal; while one is reseeding it is a new one, which the old one's end
  // cannot touch.
  openRenewal(): RenewalHold {
    this.#admit('renew');
    if (this.#renewal && this.#renewal.phase !== 'reseeding') return this.#renewal.hold;
    const is = (): boolean => this.#renewal?.hold === hold;
    const hold: RenewalHold = {
      clearing: () => { if (is()) this.#renewal!.phase = 'clearing'; },
      reseeding: () => { if (is()) this.#renewal!.phase = 'reseeding'; },
      end: () => {
        if (!is()) return false;
        this.#renewal = null;
        this.#settled();
        return true;
      },
    };
    this.#renewal = { phase: 'armed', hold };
    return hold;
  }

  // Whether a renewal is under way, in any phase.
  get renewing(): boolean { return this.#renewal !== null; }

  // Whether the renewal's `/clear` is under way: its turn must not be
  // interrupted, or the handoff summary is lost.
  get clearing(): boolean { return this.#renewal?.phase === 'clearing'; }

  // Whether a cc restart must wait for what the session is going through: a
  // respawn, a replacement, or a renewal whose `/clear` is sent and whose reseed
  // has not finished. An armed renewal is not waited for.
  get heldForRestart(): boolean {
    return this.comingBack || (this.#renewal !== null && this.#renewal.phase !== 'armed');
  }

  // Whether a turn's end must not yet wake an owner: the end of the session's
  // rotation is still to come.
  get wakeWaits(): boolean {
    return this.#replacement?.kind === 'prune' || this.#renewalAwaitsClear();
  }

  // Whether this session's next turn end, or the end of what it is going
  // through, still has an owner's wake to deliver: it is not gone for good.
  get wakeOwed(): boolean {
    return this.#respawn !== null || this.#replacement !== null || this.#forkHold !== null || this.#renewalAwaitsClear();
  }

  #renewalAwaitsClear(): boolean { return this.#renewal !== null && this.#renewal.phase !== 'reseeding'; }

  // The session is being carried over a cc restart: nothing may archive or drop
  // it for the exit that follows.
  carryOver(): void { this.#carryOver = true; }

  // Whether an exit seen now is not the session's end.
  get exitIgnored(): boolean {
    if (this.#carryOver) return true;
    const replacement = this.#replacement;
    if (!replacement || (replacement.kind === 'model-switch' && replacement.confirmed)) return false;
    return replacement.phase === 'replacing' || replacement.phase === 'closing';
  }

  // Whether a session with no process must stay registered for now. Wider than
  // exitIgnored by a confirmed switch: its exit counts, but dropping the session
  // would take the wake owed at the switch's end with it.
  get dropWaits(): boolean { return this.exitIgnored || this.#replacement?.kind === 'model-switch'; }

  // The first holder that refuses `op`, or null.
  blockedBy(op: TransitionOp): Held | null {
    const closingAllows = ALLOWED_IN_CLOSING.has(op);
    return REFUSED_BY[op].find((h) => this.#holds(h, closingAllows)) ?? null;
  }

  // What a session's summary says about this. `rewriteBlocksPrompts` is carried
  // because a relaunched CLI's `idle` lands while the hold is still in place, so
  // clients gate Send on the field, not on `idle`. A fork blocks no prompt: it
  // copies from one complete-line snapshot of the file, and a prompt's lines are
  // appended after the clicked prompt's, so they can never reach the copy
  // (forkAtUserMessage). A restart model switch blocks for its whole run, grace
  // window included: a prompt there would start a turn on a model not yet
  // confirmed.
  wireFields(): { modelSwitch: ModelSwitchState | null; rewriteBlocksPrompts: boolean } {
    return { modelSwitch: this.switchPair, rewriteBlocksPrompts: this.blockedBy('prompt') !== null };
  }

  // Every caller asks `blockedBy` first with no await in between, so a refusal
  // here is a programming error.
  #admit(op: TransitionOp): void {
    const held = this.blockedBy(op);
    if (held) throw new Error(`SessionTransition: ${op} begun while ${held} holds the session`);
  }

  #holds(held: Held, closingAllows: boolean): boolean {
    const replacement = this.#replacement;
    const rewriting = replacement && !(closingAllows && replacement.phase === 'closing') ? replacement.kind : null;
    switch (held) {
      case 'rewind': return rewriting === 'rewind';
      case 'prune': return rewriting === 'prune';
      case 'model-switch': return rewriting === 'model-switch';
      case 'fork': return this.#forkHold !== null;
      case 'respawn': return this.#respawn !== null;
      case 'renewal': return this.#renewal !== null;
      case 'resume': return this.#resuming();
      default: return false;
    }
  }
}

export const RELAUNCH_IN_PROGRESS = 'a relaunch is in progress on this session — retry once it settles';
export function beingResumed(sessionId: string | null): string {
  return `session ${sessionId} is being resumed — retry once that settles`;
}

// The thrown refusal of a rewrite or a fork that `held` is in the way of.
// `busy` is the operation's own wording for another rewrite or fork.
export function rewriteRefusedError(held: Held, sessionId: string | null, busy: string): Error {
  if (held === 'prune' || held === 'renewal') {
    return httpError(409, `a context ${held} is in progress on this session — retry once it completes`,
      { code: 'SESSION_ROTATING' });
  }
  if (held === 'respawn') return httpError(409, RELAUNCH_IN_PROGRESS);
  if (held === 'resume') return httpError(409, beingResumed(sessionId));
  return httpError(409, busy);
}

// The refusal once a cc restart's or shut down's stop has begun.
export const SERVER_RESTARTING = { code: 'SERVER_RESTARTING', message: 'cc is restarting' } as const;

// The refusal of a launch, or a rewrite ahead of one, for a session that is
// being removed or has left the registry, whatever took it out.
export function sessionRemovedError(): Error {
  return httpError(409, 'the session is being removed or is already gone — nothing was started', { code: 'SESSION_REMOVED' });
}
