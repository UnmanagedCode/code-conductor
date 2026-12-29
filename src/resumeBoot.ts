// The boot half of carrying sessions across a stop; server.ts (startHolding)
// runs it in two steps:
//
//   - prepareResumeBoot reaps the recorded CLIs the previous process left
//     running, in every mode and before any instance exists, so that no resumed
//     session shares its transcript with its old self. One exception: a CLI
//     whose identity cannot be verified is left running, with a warning.
//   - startResumeLifecycle runs once the port is bound, in interactive mode
//     only. Nothing earlier in the boot may consume the resume manifest or the
//     running record: cleanupSessionsWithoutTranscripts runs between the two
//     steps and keeps the sessions they name, and a headless run, which skips
//     this step, leaves both for the next interactive boot.

import type { Platform } from './platform/index.ts';
import { reapOrphanedClis } from './runningRecord.ts';
import type { RunningRecorder } from './runningRecord.ts';
import type { PendingContinue } from './pendingContinue.ts';
import { takeRestoreSource } from './resumeManifest.ts';
import { restoreFromResumeManifest } from './resumeRestart.ts';
import type { InstanceManagerLike, TurnStarted } from './instanceTypes.ts';

interface Log {
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export async function prepareResumeBoot({ platform, log = console, termGraceMs }: { platform: Platform; log?: Log; termGraceMs?: number }): Promise<void> {
  try { await reapOrphanedClis({ platform, log, termGraceMs }); }
  catch (e) { log.warn?.('orphan-reap failed:', e instanceof Error ? e.message : String(e)); }
}

export interface ResumeLifecycle {
  // The restore's outcome; it never rejects.
  restored: Promise<{ restored: number }>;
  // Stop recording and stop dropping notices. The record stays on disk.
  dispose(): void;
}

export function startResumeLifecycle({ instances, recorder, pending, log = console, staggerMs, wait }: {
  instances: InstanceManagerLike; recorder: RunningRecorder; pending: PendingContinue; log?: Log; staggerMs?: number;
  // The restore's stagger sleep (a test seam).
  wait?: (ms: number) => Promise<void>;
}): ResumeLifecycle {
  // Read before the recorder's first write replaces the record.
  const source = takeRestoreSource({ log });
  recorder.start();
  const onTurn = (t: TurnStarted): void => { pending.drop(t.sessionId); };
  instances.on('turn_started', onTurn);
  const restored = restoreFromResumeManifest({ instances, log, source, pending, staggerMs, wait })
    .catch((e: unknown) => {
      log.warn?.('resume-restart restore failed:', e instanceof Error ? e.message : String(e));
      return { restored: 0 };
    });
  return {
    restored,
    dispose() {
      instances.off('turn_started', onTurn);
      recorder.stop();
    },
  };
}
