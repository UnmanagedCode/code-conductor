// The strip's topic scope and park filter, and the per-scope counts the
// header, switcher, roll-ups and dot read (shared/needsYou.ts). Scope and park
// are view filters: the notifier's population never sees them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveStrip, stripCounts, waitingElsewhere, topLevelEntries, entryScope } from '../shared/needsYou.ts';
import { deriveConductors } from '../shared/conductors.ts';
import { createAttentionTracker } from '../shared/attention.ts';

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };

const cond = (sid, o = {}) => ({ id: `i-${sid}`, project: '.conduct', sessionId: sid, status: 'idle', createdAt: 1000, ...o });
const hand = (sid, o = {}) => ({ id: `i-${sid}`, project: 'p', sessionId: sid, status: 'idle', conducted: false, createdAt: 1000, ...o });
const WAITING = { awaitingUser: 'question', awaitingUserSource: 'tool' };
const RUNNING = { status: 'turn' };

const fleet = [
  cond('a', RUNNING), cond('aw', { ...WAITING }), cond('b', WAITING), cond('o', RUNNING),
  hand('h', WAITING), hand('hr', RUNNING),
];
const topics = { topics: [A, B], members: {
  a: { topic: A.id, parked: false }, aw: { topic: A.id, parked: false }, b: { topic: B.id, parked: false },
} };
const conductors = deriveConductors({ instances: fleet }).live;
const all = (g) => [...g.waiting, ...g.running, ...g.finished].map(e => e.sessionId).sort();

test('a topic scope keeps only that topic\'s conductors', () => {
  assert.deepEqual(all(deriveStrip({ conductors, instances: fleet, topics, scope: A.id })), ['a', 'aw']);
  assert.deepEqual(all(deriveStrip({ conductors, instances: fleet, topics, scope: B.id })), ['b']);
});

test('hand-spawned sessions sit in Other: shown on All and Other, hidden under a topic', () => {
  assert.equal(entryScope({ sessionId: 'h', conductor: false }, topics), 'other');
  assert.deepEqual(all(deriveStrip({ conductors, instances: fleet, topics, scope: 'other' })), ['h', 'hr', 'o']);
  assert.deepEqual(all(deriveStrip({ conductors, instances: fleet, topics, scope: 'all' })), ['a', 'aw', 'b', 'h', 'hr', 'o']);
  assert.ok(!all(deriveStrip({ conductors, instances: fleet, topics, scope: A.id })).includes('h'));
});

test('a parked conductor leaves Running and Finished but stays in Waiting', () => {
  const inst = [cond('pr', RUNNING), cond('pf', { status: 'idle' }), cond('pw', WAITING)];
  const parked = { topics: [], members: { pr: { topic: null, parked: true }, pf: { topic: null, parked: true }, pw: { topic: null, parked: true } } };
  const g = deriveStrip({ conductors: deriveConductors({ instances: inst }).live, instances: inst, topics: parked });
  assert.deepEqual(g.waiting.map(e => e.sessionId), ['pw']);
  assert.deepEqual(g.running, []);
  assert.deepEqual(g.finished, []);
});

test('stripCounts counts waiting and running per scope, hand sessions under Other, All as the sum; finished entries count nowhere', () => {
  // A finished (idle, not waiting) conductor in A and a finished hand session in Other.
  const inst = [...fleet, cond('af', { status: 'idle' }), hand('hf')];
  const docF = { ...topics, members: { ...topics.members, af: { topic: A.id, parked: false } } };
  const live = deriveConductors({ instances: inst }).live;
  assert.deepEqual(deriveStrip({ conductors: live, instances: inst, topics: docF }).finished.map(e => e.sessionId).sort(), ['af', 'hf'],
    'the fixture really holds finished entries');
  const c = stripCounts({ conductors: live, instances: inst, topics: docF });
  assert.deepEqual(c[A.id], { waiting: 1, running: 1 });
  assert.deepEqual(c[B.id], { waiting: 1, running: 0 });
  assert.deepEqual(c.other, { waiting: 1, running: 2 });
  assert.deepEqual(c.all, { waiting: 3, running: 3 });
});

test('stripCounts leaves a parked running conductor out and counts a parked waiting one', () => {
  const inst = [cond('pr', RUNNING), cond('pw', WAITING)];
  const parked = { topics: [A], members: { pr: { topic: A.id, parked: true }, pw: { topic: A.id, parked: true } } };
  const c = stripCounts({ conductors: deriveConductors({ instances: inst }).live, instances: inst, topics: parked });
  assert.deepEqual(c[A.id], { waiting: 1, running: 0 });
});

test('waitingElsewhere is 0 on All and counts every other scope\'s waiting, hand sessions included', () => {
  const c = stripCounts({ conductors, instances: fleet, topics });
  assert.equal(waitingElsewhere(c, 'all'), 0);
  assert.equal(waitingElsewhere(c, A.id), 2, 'B\'s conductor and the waiting hand session');
  assert.equal(waitingElsewhere(c, 'other'), 2, 'A\'s and B\'s waiting conductors');
  assert.equal(waitingElsewhere(c, B.id), 2);
});

test('topLevelEntries, the notifier population, ignores membership', () => {
  const withMembers = topLevelEntries({ conductors, instances: fleet }).map(e => e.sessionId);
  assert.deepEqual(withMembers.sort(), ['a', 'aw', 'b', 'h', 'hr', 'o']);
});

test('a parked conductor in another topic still raises a waiting notification', () => {
  const tracker = createAttentionTracker();
  const before = [cond('x', { status: 'turn', liveAsks: 0 })];
  const parkedElsewhere = { topics: [A, B], members: { x: { topic: B.id, parked: true } } };
  tracker.observe(before);
  const after = [cond('x', { status: 'turn', liveAsks: 1, ...WAITING })];
  const hidden = deriveStrip({ conductors: deriveConductors({ instances: after }).live, instances: after, topics: parkedElsewhere, scope: A.id });
  assert.equal(all(hidden).length, 0, 'the scoped strip hides it');
  const t = tracker.observe(after);
  assert.deepEqual(t.map(x => [x.kind, x.sessionId]), [['waiting', 'x']]);
});
