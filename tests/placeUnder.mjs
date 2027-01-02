// Places a session below another in the spawn tree, for a test that needs an
// owner: a prompt makes its sender an owner only of a session below it
// (IdleSubscriptionHub.ownersOf).
//
// This module is NOT named `*.test.mjs`, so run.mjs's discover() ignores it.

import assert from 'node:assert/strict';

// Puts `target` below `owners` (nearest first) with no live spawn link, so only a
// prompt makes them owners. Refuses to move a session that has another parent:
// that would cut off an owner the test placed above it earlier.
export function placeUnder(target, ...owners) {
  let below = target;
  for (const owner of owners) {
    assert.ok(!below.parentSessionId || below.parentSessionId === owner.sessionId,
      `${below.sessionId} is already below ${below.parentSessionId}; place its owners in one chain`);
    below.parentSessionId = owner.sessionId;
    below = owner;
  }
}

// Makes the caller an owner of the target, as its send_prompt does, with the
// target placed below it unless it is already.
export function noteOwner(instances, callerSid, targetSid, timeoutMs) {
  if (!instances.isBelow(targetSid, callerSid)) {
    placeUnder(instances.liveForSession(targetSid), instances.liveForSession(callerSid));
  }
  assert.equal(instances.noteDispatch(callerSid, targetSid, timeoutMs), true, 'fixture: the caller owns the target');
}
