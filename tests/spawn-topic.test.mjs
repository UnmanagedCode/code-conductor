// A New conductor spawned with a `topic` is filed under it in the same request
// (src/spawnRequest.ts), and the spawn body carries the topic only when given
// (shared/newConductor.ts).

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import { orchStoreRoot } from '../src/projects.ts';
import { newConductorSpawnBody } from '../shared/newConductor.ts';
import { spawnFromBody } from '../src/spawnRequest.ts';
import { createTopic, deleteTopic, readTopics, _resetTopicsCacheForTest } from '../src/topics.ts';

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

test('a topic deleted while create() runs leaves the conductor in Other and the spawn still succeeds', async () => {
  const t = await createTopic({ name: 'A', color: 'orange' });
  const spawned = { id: 'i-race', sessionId: 'cccccccc-0000-4000-8000-000000000003' };
  const manager = { create: async () => { await deleteTopic(t.id); return spawned; } };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  let inst;
  try { inst = await spawnFromBody(manager, newConductorSpawnBody('code', t.id)); }
  finally { console.warn = origWarn; }
  assert.equal(inst, spawned);
  assert.deepEqual(readTopics().members, {});
  assert.ok(warns.some(w => w.includes(t.id) && w.includes(spawned.sessionId) && /deleted/.test(w)), JSON.stringify(warns));
});

test('a topics store that cannot be written during the spawn leaves the conductor in Other, the spawn succeeds and the warning carries the error',
  { skip: (process.platform === 'win32' && 'chmod 0o555 on a directory does not stop file creation on Windows')
      || (process.getuid?.() === 0 && 'root ignores directory permissions') }, async () => {
  const t = await createTopic({ name: 'A', color: 'orange' });
  const store = orchStoreRoot();
  const mode = (await fs.stat(store)).mode & 0o7777;
  const spawned = { id: 'i-rofs', sessionId: 'dddddddd-0000-4000-8000-000000000004' };
  // The store dir turns read-only once the pre-check has passed: the membership write fails EACCES.
  const manager = { create: async () => { await fs.chmod(store, 0o555); return spawned; } };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.map(x => x instanceof Error ? `${x.code} ${x.message}` : String(x)).join(' ')); };
  let inst;
  try { inst = await spawnFromBody(manager, newConductorSpawnBody('code', t.id)); }
  finally { console.warn = origWarn; await fs.chmod(store, mode).catch(() => {}); }
  assert.equal(inst, spawned);
  _resetTopicsCacheForTest();
  assert.deepEqual(readTopics().members, {});
  const w = warns.find(x => x.includes(spawned.sessionId));
  assert.ok(w && w.includes(t.id) && w.includes('EACCES'), JSON.stringify(warns));
  assert.ok(!/deleted/.test(w), `a write failure is not reported as a deleted topic: ${w}`);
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
