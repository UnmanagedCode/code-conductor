// Put a session into a held state the way production does, through its
// SessionTransition. Returns the release.
export function hold(inst, what) {
  switch (what) {
    case 'fork': {
      const fork = inst.transition.holdFork();
      return () => fork.end();
    }
    default: throw new Error(`hold: unknown state '${what}'`);
  }
}
