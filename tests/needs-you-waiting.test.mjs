// waitingCount (shared/needsYou.ts): the number a cc's icon carries, for this cc
// and, through the probe, for each server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitingCount, stripCounts } from '../shared/needsYou.ts';
import { deriveConductors } from '../shared/conductors.ts';

const row = (o) => ({ id: `i-${o.sessionId}`, status: 'idle', project: 'app', ...o });
const asks = { awaitingUser: 'question', awaitingUserSource: 'tool' };

const instances = [
  row({ sessionId: 'c-waits', project: '.conduct', ...asks }),
  row({ sessionId: 'c-parked', project: '.conduct', ...asks }),
  row({ sessionId: 'c-runs', project: '.conduct', status: 'turn' }),
  row({ sessionId: 'w-waits', conducted: true, parentSessionId: 'c-runs', ...asks }),
  row({ sessionId: 'h-waits', ...asks, awaitingUser: 'plan' }),
  row({ sessionId: 'h-done' }),
  row({ sessionId: 'h-dead', status: 'exited', ...asks }),
];

test('waitingCount equals the count the sidebar header shows on All, whatever the topics and the sessions on disk', () => {
  const topics = { topics: [{ id: 't_a', name: 'A', color: 'teal' }], members: { 'c-waits': { topic: 't_a', parked: false }, 'c-parked': { topic: null, parked: true } } };
  const conductors = deriveConductors({ conductRows: [{ sessionId: 'c-disk', mtime: 1 }], instances }).live;
  assert.equal(waitingCount(instances), stripCounts({ conductors, instances, topics }).all.waiting);
});

test('waitingCount counts live top-level sessions that wait on the user, never a worker or a dead one', () => {
  assert.equal(waitingCount(instances), 3);
  assert.equal(waitingCount([]), 0);
});
