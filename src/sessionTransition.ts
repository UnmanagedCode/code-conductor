// What one session (`Instance.transition`) is going through that other work on
// it must respect: whether it is being removed. Holds no timers and starts or
// stops nothing.
import { httpError } from './httpError.ts';

export class SessionTransition {
  // A count: a resume's reclaim and a project deletion may both be removing one
  // session, and either giving up must not take back the other's mark.
  #leaving = 0;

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
}

// The refusal of a launch, or a rewrite ahead of one, for a session being removed.
export function sessionRemovedError(): Error {
  return httpError(409, 'the session was removed while it was starting', { code: 'SESSION_REMOVED' });
}
