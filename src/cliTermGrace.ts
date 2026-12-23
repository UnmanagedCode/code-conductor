// How long a CLI has to end after SIGTERM before it is SIGKILLed: at the boot's
// orphan reap (src/runningRecord.ts) and at a restart's stop
// (InstanceManager.shutdownForResumeSync). Imports nothing, so both can.
export const ORPHAN_CLI_TERM_GRACE_MS = 2000;
