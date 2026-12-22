// Put a session into a held state the way production does, through its
// SessionTransition. Returns the release.
export function hold(inst, what) {
  switch (what) {
    case 'fork': {
      const fork = inst.transition.holdFork();
      return () => fork.end();
    }
    // Carry-over is never taken back.
    case 'carry-over': inst.transition.carryOver(); return () => {};
    // Armed: the `/clear` has not been sent.
    case 'renewal': {
      const renewal = inst.openRenewal();
      return () => renewal.end();
    }
    case 'respawn': {
      const respawn = inst.transition.beginRespawn();
      return () => respawn.end();
    }
    default: throw new Error(`hold: unknown state '${what}'`);
  }
}
