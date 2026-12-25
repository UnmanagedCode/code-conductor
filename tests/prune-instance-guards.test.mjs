// Instance.pruneSession's own refusals and Instance._wipeForResume's resets,
// pinned on a bare Instance (no server, no subprocess). The refusals are called
// on the Instance directly: the MCP prune handler pre-checks some of them, so a
// test through it would pass even if pruneSession lost its own check.
//
// `launch` is replaced on each instance so a prune that wrongly gets past a
// refusal fails fast instead of spawning a CLI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hold } from './transitionHolds.mjs';
import { promises as fs } from 'node:fs';
import { Instance } from '../src/instances.ts';
import { mkdtemp } from './tmpRegistry.mjs';

async function makeInstance() {
  const cwd = await mkdtemp('cc-prune-guards-');
  const inst = new Instance({
    id: 'inst-prune', project: 'demo', cwd, mode: 'bypassPermissions',
    effort: 'medium', thinking: 'medium', model: 'claude-haiku-4-5',
  });
  inst.launch = async () => { throw new Error('launch is not part of this test'); };
  const unblocked = [];
  inst.on('prompts_unblocked', () => unblocked.push(true));
  return { inst, cwd, unblocked };
}

// Invariant: pruneSession itself refuses 409 while another rewrite holds
// the session, and leaves that claim (and the rotation window) untouched.
test('pruneSession refuses 409 while a rewind or fork holds the session, leaving the claim in place', async () => {
  const { inst, cwd, unblocked } = await makeInstance();
  try {
    inst.sessionId = 'sess-pub';
    inst.backingSessionId = 'sess-backing';
    hold(inst, 'fork');
    await assert.rejects(() => inst.pruneSession({ cutTurnIndex: 1 }), (e) => e.statusCode === 409);
    assert.equal(inst.transition.blockedBy('rewind'), 'fork', 'the holder keeps its claim');
    assert.equal(inst.transition.wakeWaits, false, 'no rotation window was opened');
    assert.deepEqual(unblocked, [], 'no mutation was claimed or released');
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});

// Invariant: pruneSession itself refuses 409 SESSION_ROTATING while a context
// rotation is in flight, and does not take over that rotation's window.
test('pruneSession refuses 409 SESSION_ROTATING while a rotation is in flight', async () => {
  const { inst, cwd, unblocked } = await makeInstance();
  try {
    inst.sessionId = 'sess-pub';
    inst.backingSessionId = 'sess-backing';
    hold(inst, 'renewal');
    await assert.rejects(() => inst.pruneSession({ cutTurnIndex: 1 }),
      (e) => e.statusCode === 409 && e.code === 'SESSION_ROTATING');
    assert.equal(inst.transition.blockedBy('rewind'), 'renewal', 'the renewal still owns the rotation window');
    assert.equal(inst.transition.blockedBy('prompt'), null, 'no mutation was claimed');
    assert.deepEqual(unblocked, [], 'no mutation was claimed or released');
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});

// Invariant: pruneSession on an instance with no backing session id refuses
// 400 before claiming anything.
test('pruneSession refuses 400 on an instance that has no backing session yet', async () => {
  const { inst, cwd, unblocked } = await makeInstance();
  try {
    assert.equal(inst.backingSessionId, null, 'premise: a fresh instance has no backing id');
    await assert.rejects(() => inst.pruneSession({ cutTurnIndex: 1 }), (e) => e.statusCode === 400);
    assert.equal(inst.transition.blockedBy('rewind'), null, 'no mutation was claimed');
    assert.equal(inst.transition.wakeWaits, false, 'no rotation window was opened');
    assert.deepEqual(unblocked, [], 'no mutation was claimed or released');
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});

// Invariant: the `snapshot_reset` frame a wipe emits is the instance's id,
// project and mode, its PUBLIC sessionId (not the backing id), status
// 'spawning' whatever the current status, and an empty event list.
test('_wipeForResume emits snapshot_reset with the public session id, status spawning and no events', async () => {
  const { inst, cwd } = await makeInstance();
  try {
    inst.sessionId = 'sess-pub';
    inst.backingSessionId = 'sess-backing';
    assert.equal(inst.status, 'idle', 'premise: the current status is not the one the frame carries');
    const frames = [];
    inst.on('snapshot_reset', (snap) => frames.push(snap));
    inst._wipeForResume();
    assert.deepEqual(frames, [{
      id: 'inst-prune', project: 'demo', status: 'spawning', mode: 'bypassPermissions',
      sessionId: 'sess-pub', events: [],
    }]);
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});

// Invariant: _wipeForResume closes a live tool redirect.
test('_wipeForResume closes a live redirect', async () => {
  const { inst, cwd } = await makeInstance();
  try {
    let closes = 0;
    inst._redirect = { close: async () => { closes += 1; } };
    inst._wipeForResume();
    assert.equal(closes, 1);
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});

// Invariant: _wipeForResume clears the latched plan-file path, the last leaf
// uuid and the live thinking-token estimate (spawn() does not reset these).
test('_wipeForResume clears the plan-file latch, the last leaf uuid and the live thinking tokens', async () => {
  const { inst, cwd } = await makeInstance();
  try {
    inst._planFiles.seed({ path: '/plans/a-plan.md', text: 'x' });
    inst._lastLeafUuid = 'leaf-1';
    inst._liveThinkingTokens = 42;
    assert.equal(inst._planFiles.latest?.path, '/plans/a-plan.md', 'premise: a plan path is latched');
    assert.equal(inst.liveThinkingTokens, 42, 'premise: a live estimate is held');
    inst._wipeForResume();
    assert.equal(inst._planFiles.latest, null, 'plan-file latch cleared');
    assert.equal(inst._lastLeafUuid, null, 'last leaf uuid cleared');
    assert.equal(inst.liveThinkingTokens, null, 'live thinking tokens cleared');
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
});
