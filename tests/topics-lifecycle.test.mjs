// Topic membership across a conductor's session lifecycle: deleting the
// session forgets it (src/routes/projectSessions.ts), archiving and restoring
// keep it.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootServer, api, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { createTopic, readTopics, setTopicMember, _resetTopicsCacheForTest } from '../src/topics.ts';
import { CONDUCT_PROJECT_NAME, conductProjectPath, ensureConductProject } from '../src/conduct.ts';
import { localPlace } from '../src/projects.ts';
import { settleSessionWrites } from '../src/sessionStore.ts';

let server, home;
before(async () => { server = await bootServer(); });
after(async () => { await server.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetTopicsCacheForTest(); await ensureConductProject(); });
afterEach(async () => { await server.instances.shutdown(); await settleSessionWrites(); _resetTopicsCacheForTest(); await rmrf(home); });

async function filedConductor() {
  const sid = randomUUID();
  await seedSessionJsonl(localPlace(conductProjectPath()), sid);
  const t = await createTopic({ name: `T ${sid.slice(0, 4)}`, color: 'orange' });
  await setTopicMember(sid, { topic: t.id, parked: true });
  return { sid, t };
}

test('deleting a .conduct session forgets its membership', async () => {
  const { sid } = await filedConductor();
  const res = await api(server.baseUrl, 'DELETE', `/api/projects/${CONDUCT_PROJECT_NAME}/sessions/${sid}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(readTopics().members, {});
});

test('archiving then restoring a conductor keeps its membership', async () => {
  const { sid, t } = await filedConductor();
  const archived = await api(server.baseUrl, 'POST', `/api/projects/${CONDUCT_PROJECT_NAME}/sessions/${sid}/archive`);
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.deepEqual(readTopics().members[sid], { topic: t.id, parked: true });
  const restored = await api(server.baseUrl, 'POST', `/api/projects/${CONDUCT_PROJECT_NAME}/sessions/${sid}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(readTopics().members[sid], { topic: t.id, parked: true });
});
