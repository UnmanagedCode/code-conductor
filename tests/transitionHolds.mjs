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
    // Still checking: the old process is untouched.
    case 'rewind': {
      const rewind = inst.transition.beginRewind();
      return () => { rewind.end(); };
    }
    // Past the stop: exits are withheld. The release runs the end step.
    case 'rewind-replacing': {
      const rewind = inst.transition.beginRewind();
      rewind.replacing();
      return () => { rewind.closing(); inst._endReplacement(rewind); };
    }
    case 'prune': {
      const prune = inst.transition.beginPrune();
      return () => { prune.closing(); prune.end(); };
    }
    case 'switch': {
      const sw = inst.transition.beginSwitch({ from: 'a', to: 'b', fromBackend: 'claude', toBackend: 'ollama' });
      return () => { sw.closing(); sw.end(); };
    }
    default: throw new Error(`hold: unknown state '${what}'`);
  }
}
