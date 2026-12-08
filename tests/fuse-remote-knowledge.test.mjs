// THE UNION'S REMOTE KNOWLEDGE (K), as a unit: what is fresh, what stales it,
// and which of two answers about one path wins. No socket, no source — a fake
// clock and the record/lookup surface `ControlServer` drives
// (src/systems/fuse/remoteKnowledge.ts). How the control server answers frames
// from it is pinned in tests/fuse-control-channel.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RemoteKnowledge, KNOWLEDGE_TTL_MS, INVALIDATION_LOG_MAX, SWEEP_AT,
} from '../src/systems/fuse/remoteKnowledge.ts';

const file = (size = 1) => ({ kind: 'file', size, mode: 0o644, mtimeMs: 1000 });
const dir = () => ({ kind: 'dir', size: 0, mode: 0o755, mtimeMs: 1000 });

function rig() {
  const clock = { t: 0 };
  const k = new RemoteKnowledge({ now: () => clock.t });
  return { k, clock };
}

const statOf = (k, p) => {
  const r = k.lookup(p);
  return r.hit ? r.stat : 'MISS';
};

// PINS: freshness is "issued less than KNOWLEDGE_TTL_MS ago" — a hit one tick
// before the TTL, a miss at it and after it.
test('an entry is fresh up to the TTL and stale from it', () => {
  const { k, clock } = rig();
  k.recordStat(k.begin(), '/a/x', file(3));
  clock.t = KNOWLEDGE_TTL_MS - 1;
  assert.deepEqual(statOf(k, '/a/x'), file(3), 'stale one tick before the TTL');
  clock.t = KNOWLEDGE_TTL_MS;
  assert.equal(statOf(k, '/a/x'), 'MISS', 'still fresh at the TTL');
  clock.t = KNOWLEDGE_TTL_MS + 1;
  assert.equal(statOf(k, '/a/x'), 'MISS', 'still fresh past the TTL');
});

// PINS: the age runs from the request's ISSUE, not from when its answer was
// recorded — a slow answer is no fresher than the moment it was asked.
test('an entry ages from when its request was issued', () => {
  const { k, clock } = rig();
  const t = k.begin();
  clock.t = KNOWLEDGE_TTL_MS - 1;
  k.recordStat(t, '/a/x', file());
  clock.t = KNOWLEDGE_TTL_MS;
  assert.equal(statOf(k, '/a/x'), 'MISS', 'the age was counted from the record, not the issue');
});

// PINS: `invalidateAll` stales every entry of both kinds, and the unlistable
// marks.
test('a bump stales every entry', () => {
  const { k } = rig();
  k.recordStat(k.begin(), '/a/x', file());
  k.recordListing(k.begin(), '/b', [{ name: 'y', ...file() }]);
  k.markUnlistable(k.begin(), '/c');
  k.invalidateAll();
  assert.equal(statOf(k, '/a/x'), 'MISS');
  assert.equal(statOf(k, '/b/y'), 'MISS');
  assert.equal(k.listing('/b'), undefined);
  assert.equal(k.unlistable('/c'), false);
});

// PINS: an answer ISSUED before a bump and arriving after it is not stored —
// the epoch is the issue-time one.
test('an answer issued before a bump is discarded when it arrives', () => {
  const { k } = rig();
  const before = k.begin();
  k.invalidateAll();
  k.recordStat(before, '/a/x', file());
  k.recordListing(before, '/a', [{ name: 'x', ...file() }]);
  assert.equal(statOf(k, '/a/x'), 'MISS', 'a pre-bump answer was stored as fresh');
  assert.equal(k.listing('/a'), undefined);
  const after = k.begin();
  k.recordStat(after, '/a/x', file(9));
  assert.deepEqual(statOf(k, '/a/x'), file(9), 'an answer issued after the bump is stored');
});

// PINS: the generic negative-lookup rule — a fresh listing of D answers every
// child of D, and a name it lacks is ABSENT, with no name special-cased.
test('a fresh listing answers present children and absent ones', () => {
  const { k } = rig();
  k.recordListing(k.begin(), '/d', [{ name: 'a', ...file(2) }, { name: 'sub', ...dir() }]);
  assert.deepEqual(statOf(k, '/d/a'), file(2));
  assert.deepEqual(statOf(k, '/d/sub'), dir());
  assert.equal(statOf(k, '/d/CLAUDE.md'), null, 'a name the listing lacks is not ABSENT');
  assert.equal(statOf(k, '/d/sub/deeper'), 'MISS', 'a listing answered for a grandchild');
  assert.equal(statOf(k, '/d'), 'MISS', 'a listing answered for the directory itself');
});

// PINS: a null listing (no listable directory there) makes every child ABSENT.
test('a null listing answers every child absent', () => {
  const { k } = rig();
  k.recordListing(k.begin(), '/gone', null);
  assert.equal(statOf(k, '/gone/x'), null);
  assert.equal(k.listing('/gone'), null);
});

// PINS: of two answers about one path, the one ISSUED later wins — whichever
// arrives first, and whichever kind (own stat or parent listing) it is.
test('the later-issued answer wins, in either arrival order and across kinds', () => {
  const { k } = rig();
  const early = k.begin();
  const late = k.begin();
  k.recordStat(late, '/a/x', file(2));
  k.recordStat(early, '/a/x', file(1));
  assert.deepEqual(statOf(k, '/a/x'), file(2), 'a late-arriving older answer replaced a newer one');

  const listedLater = k.begin();
  k.recordListing(listedLater, '/a', [{ name: 'x', ...file(7) }]);
  assert.deepEqual(statOf(k, '/a/x'), file(7), 'a newer listing lost to an older own-stat');

  k.recordStat(k.begin(), '/a/x', null);
  assert.equal(statOf(k, '/a/x'), null, 'a newer own-stat lost to an older listing');
});

// PINS: a path-scoped invalidation reaches the path, everything under it, its
// own listing and its PARENT's listing — and nothing else: a sibling
// directory's listing and the parent's own stat still answer.
test('invalidatePaths stales the path, its subtree and its parent listing only', () => {
  const { k } = rig();
  const t = k.begin();
  k.recordListing(t, '/r', [{ name: 'd', ...dir() }, { name: 'e', ...dir() }]);
  k.recordListing(t, '/r/d', [{ name: 'f', ...file() }]);
  k.recordListing(t, '/r/d/sub', [{ name: 'g', ...file() }]);
  k.recordListing(t, '/r/e', [{ name: 'h', ...file() }]);
  k.recordStat(t, '/r/d/sub/g', file());
  k.recordStat(t, '/r/d/subway', file());
  k.recordStat(t, '/elsewhere', file());

  k.invalidatePaths(['/r/d/sub']);
  assert.equal(k.listing('/r/d'), undefined, "the parent's listing survived");
  assert.equal(k.listing('/r/d/sub'), undefined, "the path's own listing survived");
  assert.equal(statOf(k, '/r/d/sub/g'), 'MISS', 'an entry under the path survived');
  assert.notEqual(k.listing('/r/e'), undefined, "a sibling directory's listing was staled");
  assert.deepEqual(statOf(k, '/r/d'), dir(), "the parent's own stat (in the grandparent listing) was staled");
  assert.deepEqual(statOf(k, '/r/d/subway'), file(), 'a sibling whose name extends the path as a string was staled');
  assert.deepEqual(statOf(k, '/elsewhere'), file());
});

// PINS: an answer IN FLIGHT across a path-scoped invalidation that covers it is
// discarded; one the invalidation does not cover is stored.
test('an answer in flight across a covering invalidation is discarded', () => {
  const { k } = rig();
  const t = k.begin();
  k.invalidatePaths(['/a/x']);
  k.recordListing(t, '/a', [{ name: 'x', ...file() }]);
  k.recordStat(t, '/a/x', file());
  k.recordStat(t, '/b/y', file());
  assert.equal(k.listing('/a'), undefined, 'a listing the invalidation covers was stored');
  assert.equal(statOf(k, '/a/x'), 'MISS', 'a stat the invalidation covers was stored');
  assert.deepEqual(statOf(k, '/b/y'), file(), 'an uncovered answer was discarded');
});

// PINS: when the invalidation log has dropped entries newer than a ticket, the
// ticket's answer cannot be checked and is discarded (conservative).
test('a ticket older than the kept invalidation log is discarded', () => {
  const { k } = rig();
  const old = k.begin();
  for (let i = 0; i <= INVALIDATION_LOG_MAX; i++) k.invalidatePaths([`/elsewhere/${i}`]);
  k.recordStat(old, '/a/x', file());
  assert.equal(statOf(k, '/a/x'), 'MISS');
  const fresh = k.begin();
  k.recordStat(fresh, '/a/x', file());
  assert.deepEqual(statOf(k, '/a/x'), file());
});

// PINS: an unlistable mark lasts the TTL — the over-fence fallback asks per
// path until it ages, then the listing is tried again.
test('an unlistable mark lasts the TTL', () => {
  const { k, clock } = rig();
  k.markUnlistable(k.begin(), '/big');
  assert.equal(k.unlistable('/big'), true);
  assert.equal(k.unlistable('/other'), false);
  clock.t = KNOWLEDGE_TTL_MS;
  assert.equal(k.unlistable('/big'), false);
});

// PINS: an unlistable mark drops a listing of the directory issued BEFORE it —
// that listing no longer describes the directory — and keeps one issued after
// it, which a late mark must not replace.
test('an unlistable mark drops an older listing of the directory and keeps a newer one', () => {
  const { k } = rig();
  k.recordListing(k.begin(), '/d', [{ name: 'a', ...file() }]);
  k.markUnlistable(k.begin(), '/d');
  assert.equal(statOf(k, '/d/a'), 'MISS', 'an older listing outlived the mark');

  const early = k.begin();
  k.recordListing(k.begin(), '/e', [{ name: 'a', ...file() }]);
  k.markUnlistable(early, '/e');
  assert.deepEqual(statOf(k, '/e/a'), file(), 'a late mark dropped a newer listing');
});

// PINS: the maps are swept of stale entries once they reach SWEEP_AT, so a long
// session holds what it touched within one TTL, not everything it ever asked.
test('stale entries are swept once the map reaches its bound', () => {
  const { k, clock } = rig();
  for (let i = 0; i < SWEEP_AT; i++) k.recordStat(k.begin(), `/old/${i}`, file());
  assert.equal(k.size, SWEEP_AT);
  clock.t = KNOWLEDGE_TTL_MS;
  k.recordStat(k.begin(), '/new', file());
  assert.equal(k.size, 1, 'stale entries were kept past the bound');
});
