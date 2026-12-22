// What one session (`Instance.transition`) is going through that other work on
// it must respect: a fork, a removal, and what may overlap them. Holds no
// timers and starts or stops nothing.
import { httpError } from './httpError.ts';
import type { RewriteKind } from './instanceTypes.ts';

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

// One operation's hold. `end()` acts only while this hold is still the current
// one, so a late end cannot release a later operation's.
export interface Hold { end(): void }

export class SessionTransition {
  #forkHold: Hold | null = null;
  #carryOver = false;
  // A count: a resume's reclaim and a project deletion may both be removing one
  // session, and either giving up must not take back the other's mark.
  #leaving = 0;
  #resuming: () => boolean;

  // `resuming`: whether the manager holds a resume claim on this session.
  constructor({ resuming = () => false }: { resuming?: () => boolean } = {}) {
    this.#resuming = resuming;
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

  // A fork is reading the transcript.
  holdFork(): Hold {
    const hold: Hold = { end: () => { if (this.#forkHold === hold) this.#forkHold = null; } };
    this.#forkHold = hold;
    return hold;
  }

  // The session is being carried over a cc restart: nothing may archive or drop
  // it for the exit that follows.
  carryOver(): void { this.#carryOver = true; }

  // Whether an exit seen now is not the session's end.
  get exitIgnored(): boolean { return this.#carryOver; }

  // The first holder that refuses `op`, or null.
  blockedBy(op: TransitionOp): Held | null {
    return REFUSED_BY[op].find((h) => this.#holds(h)) ?? null;
  }

  // The transcript rewrite held here, in `Instance.mutating`'s spelling.
  get rewriteHeld(): RewriteKind | null {
    return this.#forkHold ? 'fork' : null;
  }

  #holds(held: Held): boolean {
    switch (held) {
      case 'fork': return this.#forkHold !== null;
      case 'resume': return this.#resuming();
      default: return false;
    }
  }
}

// The refusal of a launch, or a rewrite ahead of one, for a session that is
// being removed or has left the registry, whatever took it out.
export function sessionRemovedError(): Error {
  return httpError(409, 'the session is being removed or is already gone — nothing was started', { code: 'SESSION_REMOVED' });
}
