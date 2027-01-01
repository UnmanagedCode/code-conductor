// The /api/servers routes (src/routes/servers.ts) over the real router: each
// one's status, body and refusal codes, the `{t:'servers'}` hint, and that no
// login and no key comes back out.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor } from './helpers.mjs';
import { SERVER_TIMING } from '../src/servers/timing.ts';
import { listServers, removeServer, _resetServersCacheForTest } from '../src/servers/store.ts';
import { _resetUplinkCacheForTest } from '../src/servers/uplinkStore.ts';
import { startFakeOtherCc, instanceRow } from './fakeOtherCc.mjs';
import { dialLink, startFakePortal } from './linkRig.mjs';

process.env.CC_DEFAULT_NAME = 'Workbench';

let portal, fake;
before(async () => {
  _resetServersCacheForTest();
  _resetUplinkCacheForTest();
  portal = await bootServer({ serverTiming: { ...SERVER_TIMING, pollMs: 30, retryMs: 30, probeTimeoutMs: 2000 } });
});
after(async () => { await portal.close(); });
beforeEach(async () => { fake = await startFakeOtherCc(); });
afterEach(async () => {
  for (const s of listServers()) await removeServer(s.id);
  await call('DELETE', '/uplink');
  await fake.close();
});

const call = (method, path, body) => api(portal.baseUrl, method, `/api/servers${path}`, body);
const input = (over = {}) => ({ name: 'Studio', letters: 'ST', color: 'teal', url: fake.url, ...over });
const add = async (over) => (await call('POST', '', input(over))).body.server;
const rowOf = async (id) => (await call('GET', '')).body.servers.find(s => s.id === id);
const inState = (id, state) => waitFor(async () => { const row = await rowOf(id); return row.status.state === state && row; }, { label: state });
// An address nothing listens on.
async function deadUrl() {
  const gone = await startFakeOtherCc();
  await gone.close();
  return gone.url;
}

/** A client counting `servers` hints, read through an ack so every frame sent before it is in. */
async function connect() {
  const ws = new WebSocket(portal.wsUrl);
  const frames = [];
  ws.on('message', (raw) => { frames.push(JSON.parse(raw.toString())); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  let probes = 0;
  return {
    frames,
    async hints() {
      const reqId = `probe-${++probes}`;
      ws.send(JSON.stringify({ t: 'subscribe', id: 'no-such-instance', reqId }));
      await waitFor(() => frames.some((m) => m.t === 'ack' && m.reqId === reqId));
      return frames.filter((m) => m.t === 'servers').length;
    },
    close: () => ws.close(),
  };
}

test('POST adds (201), GET lists with status, PATCH edits, PUT order reorders, DELETE removes', async () => {
  assert.deepEqual((await call('GET', '')).body, { name: 'Workbench', servers: [] });
  fake.instances = [instanceRow({ awaitingUser: 'question' })];
  const added = await call('POST', '', input());
  assert.equal(added.status, 201);
  const { id } = added.body.server;
  assert.deepEqual(added.body.server, { id, name: 'Studio', letters: 'ST', color: 'teal', url: fake.url, hasLogin: false, status: { state: 'checking', waiting: null, detail: null } });
  assert.deepEqual((await inState(id, 'ok')).status, { state: 'ok', waiting: 1, detail: null });
  const patched = await call('PATCH', `/${id}`, { name: 'Attic' });
  assert.equal(patched.status, 200);
  assert.deepEqual([patched.body.server.name, patched.body.server.url], ['Attic', fake.url]);
  const other = await add({ url: await deadUrl() });
  const order = await call('PUT', '/order', { ids: [other.id, id] });
  assert.equal(order.status, 200);
  assert.deepEqual(order.body.servers.map(s => s.id), [other.id, id]);
  assert.deepEqual(await call('DELETE', `/${other.id}`), { status: 200, body: { ok: true } });
  assert.deepEqual((await call('GET', '')).body.servers.map(s => s.id), [id]);
});

test('PUT name gives this cc a name, answers the one in effect, and sends every client one hint per change', async () => {
  const client = await connect();
  try {
    assert.deepEqual(await call('PUT', '/name', { name: ' Desk ' }), { status: 200, body: { name: 'Desk' } });
    assert.equal((await call('GET', '')).body.name, 'Desk');
    assert.equal(await client.hints(), 1);
    for (const body of [{}, { name: 7 }, { name: 'x'.repeat(41) }]) {
      const r = await call('PUT', '/name', body);
      assert.deepEqual([r.status, r.body.code], [400, 'SERVER_NAME_INVALID'], JSON.stringify(body));
    }
    assert.equal(await client.hints(), 1);
    assert.deepEqual(await call('PUT', '/name', { name: '' }), { status: 200, body: { name: 'Workbench' } }, 'emptied, it is the default again');
    assert.equal(await client.hints(), 2);
  } finally { client.close(); }
});

test('each refusal reaches the body with its status and code', async () => {
  const s = await add();
  const cases = [
    [() => call('POST', '', input({ name: '' })), 400, 'SERVER_NAME_INVALID'],
    [() => call('POST', '', input({ letters: 'ABC' })), 400, 'SERVER_LETTERS_INVALID'],
    [() => call('POST', '', input({ color: 'mauve' })), 400, 'SERVER_COLOR_UNKNOWN'],
    [() => call('POST', '', input({ url: 'nope' })), 400, 'SERVER_URL_INVALID'],
    [() => call('POST', '', input({ url: 'http://x', login: {} })), 400, 'SERVER_LOGIN_INVALID'],
    [() => call('POST', '', input()), 409, 'SERVER_URL_TAKEN'],
    [() => call('PATCH', '/s_00000000', { name: 'x' }), 404, 'SERVER_NOT_FOUND'],
    [() => call('DELETE', '/s_00000000'), 404, 'SERVER_NOT_FOUND'],
    [() => call('PUT', '/order', { ids: [] }), 400, 'SERVER_ORDER_MISMATCH'],
    [() => call('POST', '/test', { url: 'nope' }), 400, 'SERVER_URL_INVALID'],
    [() => call('POST', '/test', {}), 400, 'SERVER_URL_INVALID'],
    [() => call('POST', '/test', { url: s.url }), 409, 'SERVER_URL_TAKEN'],
    [() => call('POST', '/test', { id: 's_00000000' }), 404, 'SERVER_NOT_FOUND'],
  ];
  for (const [run, status, code] of cases) {
    const r = await run();
    assert.deepEqual([r.status, r.body.code], [status, code]);
  }
});

test('the portal itself is refused as SERVER_IS_SELF by add, by a new address and by test, under any name it is reached by', async () => {
  const s = await add();
  const port = new URL(portal.baseUrl).port;
  for (const url of [portal.baseUrl, `http://localhost:${port}`]) {
    for (const r of [await call('POST', '', input({ url })), await call('PATCH', `/${s.id}`, { url }), await call('POST', '/test', { url })]) {
      assert.deepEqual([r.status, r.body.code], [409, 'SERVER_IS_SELF'], url);
    }
  }
  assert.deepEqual((await call('GET', '')).body.servers.map(x => x.url), [fake.url]);
});

test('an address that does not answer is still saved, and then shows as unreachable', async () => {
  const s = await add({ url: await deadUrl() });
  assert.match((await inState(s.id, 'unreachable')).status.detail, /ECONNREFUSED/);
});

test('test answers what is at an address without saving it, and with an id uses the stored fields left out', async () => {
  fake.login = 'me:hunter2';
  const refused = await call('POST', '/test', { url: fake.url });
  assert.deepEqual(refused, { status: 200, body: { result: { state: 'login_refused', detail: 'HTTP 401' } } });
  assert.equal((await call('POST', '/test', { url: fake.url, login: { user: 'me', password: 'hunter2' } })).body.result.state, 'ok');
  assert.deepEqual((await call('GET', '')).body.servers, []);
  const s = await add({ login: { user: 'me', password: 'hunter2' } });
  assert.equal((await call('POST', '/test', { id: s.id })).body.result.state, 'ok');
  assert.equal((await call('POST', '/test', { id: s.id, login: null })).body.result.state, 'login_refused');
});

test('PATCH keeps a login it does not name, replaces it with a new one, and removes it with null', async () => {
  fake.login = 'me:two';
  const s = await add({ login: { user: 'me', password: 'one' } });
  assert.equal(s.hasLogin, true);
  await inState(s.id, 'login_refused');
  assert.equal((await call('PATCH', `/${s.id}`, { name: 'N' })).body.server.hasLogin, true);
  await call('PATCH', `/${s.id}`, { login: { user: 'me', password: 'two' } });
  await inState(s.id, 'ok');
  assert.equal((await call('PATCH', `/${s.id}`, { login: null })).body.server.hasLogin, false);
  await inState(s.id, 'login_refused');
});

test('each landed list change sends one servers hint to every client, and a refused one sends none', async () => {
  const s = await add();
  await inState(s.id, 'ok');
  const clients = [await connect(), await connect()];
  try {
    const expectHints = async (n) => { for (const c of clients) assert.equal(await c.hints(), n); };
    await call('PATCH', `/${s.id}`, { name: 'Renamed' });
    await expectHints(1);
    await call('PATCH', `/${s.id}`, { name: '' });
    await call('PATCH', `/${s.id}`, { name: 'Renamed' });
    await expectHints(1);
    await call('DELETE', `/${s.id}`);
    await expectHints(2);
  } finally { for (const c of clients) c.close(); }
});

test("a change of a server's waiting count sends a hint", async () => {
  const s = await add();
  await inState(s.id, 'ok');
  const client = await connect();
  try {
    const before = await client.hints();
    fake.instances = [instanceRow({ awaitingUser: 'question' })];
    await waitFor(async () => (await rowOf(s.id)).status.waiting === 1);
    assert.equal(await client.hints(), before + 1);
  } finally { client.close(); }
});

test('no answer, hint or log line carries the user name or the password, through saving, refusals, failed checks and failed forwards', async (t) => {
  const SECRETS = /zaphod|hunter2|emFwaG9k/; // the last is the start of the Basic value
  const lines = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => { lines.push(args.join(' ')); });
  const login = { user: 'zaphod', password: 'hunter2' };
  const client = await connect();
  try {
    const answers = [];
    const s = await call('POST', '', input({ login }));
    answers.push(s);
    const { id } = s.body.server;
    await inState(id, 'ok');
    answers.push(await call('PATCH', `/${id}`, { login: { ...login, password: 'hunter2\n' } }));
    answers.push(await call('POST', '', input({ url: 'http://zaphod:hunter2@studio' })));
    answers.push(await call('POST', '/test', { id }));
    fake.onHealth = (_req, res) => { res.writeHead(401); res.end(); };
    await inState(id, 'login_refused');
    answers.push(await call('GET', ''));
    fake.onHealth = null;
    await inState(id, 'ok');
    await fake.close();
    for (const accept of ['application/json', 'text/html']) {
      const r = await fetch(`${portal.baseUrl}/servers/${id}/echo`, { headers: { accept } });
      assert.equal(r.status, 503);
      answers.push([[...r.headers], await r.text()]);
    }
    await inState(id, 'unreachable');
    answers.push(await call('GET', ''), await call('POST', '/test', { id }));
    await client.hints();
    assert.ok(lines.some(l => l.includes(id)), 'fixture check: the state changes were logged');
    assert.doesNotMatch(JSON.stringify([answers, client.frames, lines]), SECRETS);
  } finally { client.close(); }
});

test('a headless-family server lists its servers without checking them', async () => {
  // Both servers of this process hear one store's changes, so the portal's own monitor stands aside.
  portal.serverMonitor.stop();
  const headless = await bootServer({ focus: { sessionId: null } });
  try {
    const r = await api(headless.baseUrl, 'POST', '/api/servers', input());
    assert.equal(r.status, 201);
    // A check would have been opened before this request.
    await fetch(`${fake.url}/echo`);
    assert.deepEqual(fake.requests.map(q => q.url), ['/api/health', '/echo'], 'only the probe of the save');
    await api(headless.baseUrl, 'POST', '/api/servers', look({ dialsIn: true }));
    const { servers } = (await api(headless.baseUrl, 'GET', '/api/servers')).body;
    assert.deepEqual(servers.map(s => [s.name, s.status]), ['Studio', 'Laptop'].map(name => [name, { state: 'checking', waiting: null, detail: null }]));
    for (const s of servers) await removeServer(s.id);
  } finally {
    await headless.close();
    portal.serverMonitor.start();
  }
});

const look = (over = {}) => ({ name: 'Laptop', letters: 'LA', color: 'blue', ...over });
const addDialIn = async () => (await call('POST', '', look({ dialsIn: true }))).body;

test('a server that dials in: added with a key shown once, listed without one, connected over its link, given a new key, removed', async () => {
  const added = await call('POST', '', look({ dialsIn: true }));
  assert.equal(added.status, 201);
  const { server, key } = added.body;
  assert.match(key, /^cck_/);
  assert.deepEqual(server, { id: server.id, ...look(), url: null, hasLogin: false, status: { state: 'unreachable', waiting: null, detail: 'it is not connected' } });
  assert.deepEqual((await call('POST', '/test', { id: server.id })).body, { result: { state: 'unreachable', detail: 'it is not connected' } });
  const link = await dialLink(portal.baseUrl, { key, port: fake.port });
  await inState(server.id, 'ok');
  assert.equal((await call('POST', '/test', { id: server.id })).body.result.state, 'ok');
  assert.equal((await call('PATCH', `/${server.id}`, { name: 'Attic' })).body.server.name, 'Attic');
  const renewed = await call('POST', `/${server.id}/key`);
  assert.deepEqual([renewed.status, Object.keys(renewed.body)], [200, ['key']]);
  assert.notEqual(renewed.body.key, key);
  await link.closed;
  const direct = await add();
  assert.deepEqual((await call('PUT', '/order', { ids: [direct.id, server.id] })).body.servers.map(s => s.id), [direct.id, server.id]);
  assert.equal((await call('DELETE', `/${server.id}`)).status, 200);
});

test('each kind refuses what only the other has, and a server that dials in needs the common fields', async () => {
  const { server } = await addDialIn();
  const direct = await add();
  const cases = [
    [() => call('PATCH', `/${server.id}`, { url: fake.url }), 409, 'SERVER_KIND_FIXED'],
    [() => call('PATCH', `/${server.id}`, { login: null }), 409, 'SERVER_KIND_FIXED'],
    [() => call('POST', '/test', { id: server.id, url: fake.url }), 409, 'SERVER_KIND_FIXED'],
    [() => call('POST', '', look({ dialsIn: true, url: fake.url })), 409, 'SERVER_KIND_FIXED'],
    [() => call('POST', `/${direct.id}/key`), 409, 'SERVER_KIND_FIXED'],
    [() => call('POST', '/s_00000000/key'), 404, 'SERVER_NOT_FOUND'],
    [() => call('POST', '', { ...look({ name: '' }), dialsIn: true }), 400, 'SERVER_NAME_INVALID'],
  ];
  for (const [run, status, code] of cases) {
    const r = await run();
    assert.deepEqual([r.status, r.body.code], [status, code]);
  }
});

test('health says that this cc takes links', async () => {
  assert.equal((await api(portal.baseUrl, 'GET', '/api/health')).body.acceptsLinks, true);
});

test('the uplink: none, stored and dialled, its certificate accepted, changed, removed, with a hint per change of its status', async () => {
  const other = await startFakePortal();
  const client = await connect();
  try {
    assert.deepEqual(await call('GET', '/uplink'), { status: 200, body: { uplink: null } });
    const key = `cck_${'k'.repeat(43)}`;
    const put = await call('PUT', '/uplink', { url: `${other.url}/`, key, login: { user: 'me', password: 'pw' } });
    assert.deepEqual(put, { status: 200, body: { uplink: { url: other.url, hasLogin: true, certificate: null, status: { state: 'connecting', name: null, detail: null, fingerprint: null } } } });
    const state = (s) => waitFor(async () => (await call('GET', '/uplink')).body.uplink?.status.state === s, { label: s });
    await state('connected');
    const before = await client.hints();
    other.links[0].connect('Renamed');
    await waitFor(async () => (await call('GET', '/uplink')).body.uplink.status.name === 'Renamed');
    assert.ok(await client.hints() > before);
    const print = Array(32).fill('AB').join(':');
    assert.equal((await call('PUT', '/uplink/certificate', { fingerprint: print })).body.uplink.certificate, print);
    await state('connected');
    assert.equal((await call('PUT', '/uplink', { login: null })).body.uplink.hasLogin, false);
    assert.deepEqual(await call('DELETE', '/uplink'), { status: 200, body: { ok: true } });
    await waitFor(() => other.links.every(l => l.ws.readyState === 3), { label: 'the link is cut' });
    assert.deepEqual((await call('GET', '/uplink')).body, { uplink: null });
  } finally { client.close(); await other.close(); }
});

test('each uplink refusal reaches the body with its status and code', async () => {
  const cases = [
    [() => call('PUT', '/uplink', { key: 'x' }), 400, 'SERVER_URL_INVALID'],
    [() => call('PUT', '/uplink', { url: 'http://x' }), 400, 'UPLINK_KEY_INVALID'],
    [() => call('PUT', '/uplink/certificate', { fingerprint: 'x' }), 404, 'UPLINK_NOT_SET'],
    [() => call('PUT', '/uplink', { url: 'http://127.0.0.1:1', key: `cck_${'k'.repeat(43)}` }), 200, undefined],
    [() => call('PUT', '/uplink/certificate', { fingerprint: 'x' }), 400, 'UPLINK_FINGERPRINT_INVALID'],
    [() => call('PUT', '/uplink', { login: {} }), 400, 'SERVER_LOGIN_INVALID'],
  ];
  for (const [run, status, code] of cases) {
    const r = await run();
    assert.deepEqual([r.status, r.body.code], [status, code]);
  }
});

test('no answer, hint or log line carries a key, an uplink\'s login or a refused address, connected or refused', async (t) => {
  const lines = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => { lines.push(args.join(' ')); });
  const other = await startFakePortal();
  const client = await connect();
  try {
    const { server, key } = await addDialIn();
    const answers = [await call('GET', '')];
    const link = await dialLink(portal.baseUrl, { key, port: fake.port });
    await inState(server.id, 'ok');
    answers.push(await dialLink(portal.baseUrl, { key }), await dialLink(portal.baseUrl, { key: `${key}a` }));
    link.end.destroy();
    await inState(server.id, 'unreachable');
    answers.push(await call('PUT', '/uplink', { url: 'http://zaphod:hunter2@studio', key }));
    answers.push(await call('PUT', '/uplink', { url: other.url, key, login: { user: 'zaphod', password: 'hunter2' } }));
    const state = (s) => waitFor(async () => { const r = await call('GET', '/uplink'); return r.body.uplink.status.state === s && answers.push(r); }, { label: s });
    await state('connected');
    answers.push(await call('PUT', '/uplink', { key: `${key}a` }));
    other.upgrade = { status: 403, body: JSON.stringify({ code: 'LINK_KEY_REFUSED', error: 'x' }) };
    other.links[0].ws.terminate();
    await state('key_refused');
    answers.push(await call('GET', ''));
    await client.hints();
    assert.ok(lines.some(l => l.includes('uplink')), 'fixture check: the state changes were logged');
    const all = JSON.stringify([answers, client.frames, lines]);
    assert.doesNotMatch(all, /zaphod|hunter2|emFwaG9k|studio/);
    assert.ok(!all.includes(key.slice(4)), 'the key');
  } finally { client.close(); await other.close(); }
});
