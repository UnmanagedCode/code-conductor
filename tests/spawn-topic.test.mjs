// A New conductor spawned with a `topic` is filed under it in the same request
// (src/spawnRequest.ts), and the spawn body carries the topic only when given
// (shared/newConductor.ts).

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import { newConductorSpawnBody } from '../shared/newConductor.ts';
import { spawnFromBody } from '../src/spawnRequest.ts';
import { createTopic, readTopics, _resetTopicsCacheForTest } from '../src/topics.ts';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-basic.json');

let server, home;
before(async () => { server = await bootServer({ scenarioPath: SCENARIO }); });
after(async () => { await server.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetTopicsCacheForTest(); });
afterEach(async () => { await server.instances.shutdown(); _resetTopicsCacheForTest(); await rmrf(home); });

test('newConductorSpawnBody carries topic only when given', () => {
  assert.equal('topic' in newConductorSpawnBody('code'), false);
  assert.equal(newConductorSpawnBody('code', 't_abc').topic, 't_abc');
});

test('a fresh .conduct spawn with a topic is recorded under it', async () => {
  const t = await createTopic({ name: 'A', color: 'orange' });
  const res = await api(server.baseUrl, 'POST', '/api/instances', newConductorSpawnBody('code', t.id));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(readTopics().members, { [res.body.sessionId]: { topic: t.id, parked: false } });
});

test('a spawn with no topic writes no member', async () => {
  await createTopic({ name: 'A', color: 'orange' });
  const inst = await spawnFromBody(server.instances, newConductorSpawnBody('code'));
  assert.ok(inst.sessionId);
  assert.deepEqual(readTopics().members, {});
});

test('an unknown topic is refused 404 before any spawn', async () => {
  const before = server.instances.byId.size;
  await assert.rejects(spawnFromBody(server.instances, newConductorSpawnBody('code', 't_nope')),
    (e) => e.statusCode === 404 && e.code === 'TOPIC_NOT_FOUND');
  assert.equal(server.instances.byId.size, before);
});

test('a topic on another project or on a resume is refused 400 TOPIC_NOT_FRESH_CONDUCTOR; a non-string is refused 400', async () => {
  const t = await createTopic({ name: 'A', color: 'orange' });
  const before = server.instances.byId.size;
  for (const body of [
    { project: 'elsewhere', topic: t.id },
    { ...newConductorSpawnBody('code'), pristine: undefined, resume: 'deadbeef', topic: t.id },
  ]) {
    await assert.rejects(spawnFromBody(server.instances, body),
      (e) => e.statusCode === 400 && e.code === 'TOPIC_NOT_FRESH_CONDUCTOR', JSON.stringify(body));
  }
  await assert.rejects(spawnFromBody(server.instances, { ...newConductorSpawnBody('code'), topic: 5 }),
    (e) => e.statusCode === 400 && /topic must be/.test(e.message));
  assert.equal(server.instances.byId.size, before);
});
