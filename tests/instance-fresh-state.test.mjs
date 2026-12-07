// What a freshly constructed Instance carries before any launch(). The manager
// registers an instance in `byId` before it awaits launch(), so a client can
// read summary() in that window, and a relaunch reads the per-instance
// deadlines the instance was built with. A bare Instance, no subprocess.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Instance, RELAUNCH_FAILED } from '../src/instances.ts';

function makeInstance() {
  return new Instance({
    id: 'i-fresh', project: 'demo', cwd: '/nonexistent-cwd',
    mode: 'bypassPermissions', effort: 'high', thinking: 'adaptive', model: null,
  });
}

const flush = () => new Promise((r) => setImmediate(r));

test('a fresh instance gives a relaunch that never comes up idle 60s (RELAUNCH_IDLE_DEADLINE_MS) before failing it', async (t) => {
  const inst = makeInstance();
  // A launched CLI that stays alive and never comes up idle: its end latch
  // never resolves and no proc ever reports idle.
  inst._procEnded = new Promise(() => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = null;
  inst._awaitRelaunchConfirmed().then(() => { settled = 'resolved'; }, (e) => { settled = e; });

  t.mock.timers.tick(60_000 - 1);
  await flush();
  assert.equal(settled, null, 'still waiting 1ms before RELAUNCH_IDLE_DEADLINE_MS (60000ms) — the deadline is not RELAUNCH_GRACE_MS or any shorter constant');

  t.mock.timers.tick(1);
  await flush();
  assert.ok(settled instanceof Error, `failed at RELAUNCH_IDLE_DEADLINE_MS (60000ms), got ${settled}`);
  assert.equal(settled.code, RELAUNCH_FAILED);
  assert.match(settled.message, /did not come up idle within 60000ms/);
});

test('a constructed, not-yet-launched instance summarises as inert', () => {
  const inst = makeInstance();
  // The gate the manager installs at create, here reporting an active overage
  // window: a send is refused only if this instance was ALSO stopped un-armed.
  inst._overageGate = () => ({ active: true, resetsAt: null });
  const s = inst.summary();
  assert.deepEqual(
    {
      sessionId: s.sessionId,
      pid: s.pid,
      segmentCount: s.segmentCount,
      backgroundJobs: s.backgroundJobs,
      interrupting: s.interrupting,
      autoResumeAt: s.autoResumeAt,
      overageStoppedUnarmed: s.overageStoppedUnarmed,
    },
    {
      sessionId: null,
      pid: null,
      segmentCount: 0,
      backgroundJobs: [],
      interrupting: false,
      autoResumeAt: null,
      overageStoppedUnarmed: false,
    },
  );
  assert.equal(inst.overageSendRefused, false, 'prompt() would not refuse it as an un-armed overage stop');
});
