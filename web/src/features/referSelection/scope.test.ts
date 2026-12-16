// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { liveTarget } from './scope';

describe('liveTarget', () => {
  const target = { sessionId: 'sess-A', text: 'x' };
  // Invariant: a target for the current, eligible session passes through unchanged.
  it('returns the target when eligible and for the current session', () => {
    expect(liveTarget(target, true, 'sess-A')).toBe(target);
  });
  // Invariant: a target captured for another session, or with no current session, never passes.
  it('returns null for another session or none', () => {
    expect(liveTarget(target, true, 'sess-B')).toBeNull();
    expect(liveTarget(target, true, null)).toBeNull();
  });
  // Invariant: an ineligible session (view-only, ended, exited) never passes, even for the matching session.
  it('returns null when ineligible', () => {
    expect(liveTarget(target, false, 'sess-A')).toBeNull();
  });
  // Invariant: no target stays no target.
  it('returns null for no target', () => {
    expect(liveTarget(null, true, 'sess-A')).toBeNull();
  });
});
