// The /api/topics routes (src/routes/topics.ts) over the real router and the
// in-process fake CLI: each endpoint's status and body, the refusal codes, who
// may be a member, and the `{t:'topics'}` hint each mutation sends.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl, registerLocalProject } from './helpers.mjs';
import { _resetTopicsCacheForTest } from '../src/topics.ts';
import { CONDUCT_PROJECT_NAME, conductProjectPath, ensureConductProject } from '../src/conduct.ts';
import { localPlace } from '../src/projects.ts';
import { markConducted } from '../src/sessionStore.ts';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-basic.json');

let server, home, projectsRoot;
before(async () => { server = await bootServer({ scenarioPath: SCENARIO }); });
after(async () => { await server.close(); });
beforeEach(async () => { ({ home, projectsRoot } = await freshProjectsRoot()); _resetTopicsCacheForTest(); await ensureConductProject(); });
afterEach(async () => { await server.instances.shutdown(); _resetTopicsCacheForTest(); await rmrf(home); });

/** A socket counting `topics` frames, read through an ack probe so every frame sent before it is in. */
async function connect() {
  const ws = new WebSocket(server.wsUrl);
  const frames = [];
  ws.on('message', (raw) => { frames.push(JSON.parse(raw.toString())); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  let probes = 0;
  return {
    async topicsFrames() {
      const reqId = `probe-${++probes}`;
      ws.send(JSON.stringify({ t: 'subscribe', id: 'no-such-instance', reqId }));
      await waitFor(() => frames.some((m) => m.t === 'ack' && m.reqId === reqId));
      return frames.filter((m) => m.t === 'topics').length;
    },
    close: () => ws.close(),
  };
}

const post = (body) => api(server.baseUrl, 'POST', '/api/topics', body);

test('GET answers the document; POST creates (201), PATCH edits, PUT order reorders, DELETE removes', async () => {
  assert.deepEqual((await api(server.baseUrl, 'GET', '/api/topics')).body, { topics: [], members: {} });
  const a = await post({ name: 'Alpha', color: 'orange' });
  assert.equal(a.status, 201);
  assert.equal(a.body.topic.name, 'Alpha');
  const b = (await post({ name: 'Beta', color: 'teal' })).body.topic;
  const patched = await api(server.baseUrl, 'PATCH', `/api/topics/${a.body.topic.id}`, { name: 'Alpha 2', color: 'pink' });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.topic, { id: a.body.topic.id, name: 'Alpha 2', color: 'pink' });
  const order = await api(server.baseUrl, 'PUT', '/api/topics/order', { ids: [b.id, a.body.topic.id] });
  assert.equal(order.status, 200);
  assert.deepEqual(order.body.topics.map(t => t.id), [b.id, a.body.topic.id]);
  const del = await api(server.baseUrl, 'DELETE', `/api/topics/${b.id}`);
  assert.deepEqual(del, { status: 200, body: { ok: true, moved: 0 } });
  assert.deepEqual((await api(server.baseUrl, 'GET', '/api/topics')).body.topics.map(t => t.id), [a.body.topic.id]);
});

test('the store refusals reach the body with their status and code', async () => {
  const cases = [
    [() => post({ name: '', color: 'orange' }), 400, 'TOPIC_NAME_INVALID'],
    [() => post({ name: 'x', color: 'mauve' }), 400, 'TOPIC_COLOR_UNKNOWN'],
    [async () => { await post({ name: 'Dup', color: 'orange' }); return post({ name: 'dup', color: 'teal' }); }, 409, 'TOPIC_NAME_TAKEN'],
    [() => api(server.baseUrl, 'PATCH', '/api/topics/t_nope', { name: 'x' }), 404, 'TOPIC_NOT_FOUND'],
    [() => api(server.baseUrl, 'DELETE', '/api/topics/t_nope'), 404, 'TOPIC_NOT_FOUND'],
    [() => api(server.baseUrl, 'PUT', '/api/topics/order', { ids: ['t_nope'] }), 400, 'TOPIC_ORDER_MISMATCH'],
  ];
  for (const [run, status, code] of cases) {
    const res = await run();
    assert.equal(res.status, status, code);
    assert.equal(res.body.code, code);
  }
});

test('PUT members accepts a live instance-only conductor and answers the member', async () => {
  const spawned = await api(server.baseUrl, 'POST', '/api/instances', { project: CONDUCT_PROJECT_NAME, role: 'conductor' });
  assert.equal(spawned.status, 201, JSON.stringify(spawned.body));
  const sid = spawned.body.sessionId;
  assert.ok(sid);
  const a = (await post({ name: 'A', color: 'orange' })).body.topic;
  const res = await api(server.baseUrl, 'PUT', `/api/topics/members/${sid}`, { topic: a.id });
  assert.deepEqual(res, { status: 200, body: { member: { topic: a.id, parked: false } } });
  const parked = await api(server.baseUrl, 'PUT', `/api/topics/members/${sid}`, { parked: true });
  assert.deepEqual(parked.body.member, { topic: a.id, parked: true });
  const cleared = await api(server.baseUrl, 'PUT', `/api/topics/members/${sid}`, { topic: null, parked: false });
  assert.deepEqual(cleared.body, { member: null }, 'Other and unparked is no entry');
});

test('PUT members accepts a recorded inactive conductor, refuses a hand session or a section lead, and 404s an unknown sid', async () => {
  const conductPlace = localPlace(conductProjectPath());
  const top = randomUUID();
  await seedSessionJsonl(conductPlace, top);
  const lead = randomUUID();
  await seedSessionJsonl(conductPlace, lead);
  await markConducted(lead, { parent: top });
  const projDir = await registerLocalProject('app', path.join(projectsRoot, 'app'));
  const handSid = randomUUID();
  await seedSessionJsonl(localPlace(projDir), handSid);

  assert.equal((await api(server.baseUrl, 'PUT', `/api/topics/members/${top}`, { parked: true })).status, 200);
  for (const sid of [lead, handSid]) {
    const res = await api(server.baseUrl, 'PUT', `/api/topics/members/${sid}`, { parked: true });
    assert.equal(res.status, 400, sid);
    assert.equal(res.body.code, 'NOT_A_CONDUCTOR');
  }
  const unknown = await api(server.baseUrl, 'PUT', `/api/topics/members/${randomUUID()}`, { parked: true });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'SESSION_NOT_FOUND');
  assert.deepEqual(Object.keys((await api(server.baseUrl, 'GET', '/api/topics')).body.members), [top]);
});

test('PUT members refuses a malformed body, and a live hand session', async () => {
  const top = randomUUID();
  await seedSessionJsonl(localPlace(conductProjectPath()), top);
  for (const body of [{ parked: 'yes' }, { topic: 7 }]) {
    assert.equal((await api(server.baseUrl, 'PUT', `/api/topics/members/${top}`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await api(server.baseUrl, 'PUT', `/api/topics/members/${top}`, { topic: 't_nope' })).body.code, 'TOPIC_NOT_FOUND');
  await registerLocalProject('app', path.join(projectsRoot, 'app'));
  const hand = await api(server.baseUrl, 'POST', '/api/instances', { project: 'app' });
  assert.equal(hand.status, 201, JSON.stringify(hand.body));
  const res = await api(server.baseUrl, 'PUT', `/api/topics/members/${hand.body.sessionId}`, { parked: true });
  assert.equal(res.body.code, 'NOT_A_CONDUCTOR');
});

test('each mutation sends one topics hint to every client; a read and a refusal send none', async () => {
  const c1 = await connect();
  const c2 = await connect();
  try {
    await api(server.baseUrl, 'GET', '/api/topics');
    assert.equal(await c1.topicsFrames(), 0);
    const a = (await post({ name: 'A', color: 'orange' })).body.topic;
    assert.equal(await c1.topicsFrames(), 1);
    assert.equal(await c2.topicsFrames(), 1);
    await post({ name: 'a', color: 'teal' });
    assert.equal(await c1.topicsFrames(), 1, 'a refusal sends none');
    await api(server.baseUrl, 'PATCH', `/api/topics/${a.id}`, { color: 'teal' });
    await api(server.baseUrl, 'PUT', '/api/topics/order', { ids: [a.id] });
    assert.equal(await c1.topicsFrames(), 2, 'a reorder that changes nothing sends none');
    await api(server.baseUrl, 'DELETE', `/api/topics/${a.id}`);
    assert.equal(await c1.topicsFrames(), 3);
    assert.equal(await c2.topicsFrames(), 3);
  } finally { c1.close(); c2.close(); }
});
