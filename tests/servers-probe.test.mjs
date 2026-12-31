// One check of another cc (src/servers/probe.ts): which state each answer or
// failure gives, and what bounds a check. The states: docs/protocol/servers.md.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { probeServer, readWaiting, checkServer } from '../src/servers/probe.ts';
import { isServerTimeout, serverErrorDetail } from '../src/servers/outbound.ts';
import { SERVER_TIMING } from '../src/servers/timing.ts';
import { BOOT_ID } from '../src/bootId.ts';
import { startFakeOtherCc, instanceRow } from './fakeOtherCc.mjs';

let fake;
beforeEach(async () => { fake = await startFakeOtherCc(); });
afterEach(async () => { await fake.close(); });
const address = (over = {}) => ({ url: fake.url, login: null, ...over });
const stateOf = async (over) => (await probeServer(address(over))).state;

test('a cc whose canBeServer is true is ok, with no detail', async () => {
  assert.deepEqual(await probeServer(address()), { state: 'ok', detail: null, timedOut: false });
});

test('a cc whose canBeServer is missing, false or no boolean is outdated: only true is ok', async () => {
  for (const canBeServer of [undefined, false, null, 'true', 1, {}]) {
    fake.health = { canBeServer };
    const r = await probeServer(address());
    assert.equal(r.state, 'outdated', JSON.stringify(canBeServer));
    assert.ok(r.detail);
  }
});

test("a cc with this process's own bootId is self, whatever it says it can do", async () => {
  fake.health = { bootId: BOOT_ID, canBeServer: false };
  assert.equal(await stateOf(), 'self');
});

test('401 and 403 are login_refused, and the stored login is what gets past them', async () => {
  fake.login = 'me:pw';
  assert.equal(await stateOf(), 'login_refused');
  assert.equal(await stateOf({ login: { user: 'me', password: 'wrong' } }), 'login_refused');
  assert.equal(await stateOf({ login: { user: 'me', password: 'pw' } }), 'ok');
  fake.onHealth = (_req, res) => { res.writeHead(403); res.end(); };
  fake.login = null;
  assert.equal(await stateOf(), 'login_refused');
});

test("a front's 502, 503 and 504 are unreachable, and definite rather than timeouts", async () => {
  for (const status of [502, 503, 504]) {
    fake.onHealth = (_req, res) => { res.writeHead(status); res.end(); };
    assert.deepEqual(await probeServer(address()), { state: 'unreachable', detail: `HTTP ${status}`, timedOut: false });
  }
});

test('any other answer is not_cc: a status, no JSON, JSON of another app, no bootId', async () => {
  const answers = [
    (res) => { res.writeHead(404); res.end(); },
    (res) => { res.writeHead(500); res.end(); },
    (res) => { res.end('<html>'); },
    (res) => { res.end('null'); },
    (res) => { res.end(JSON.stringify({ app: 'other', bootId: 'x', canBeServer: true })); },
    (res) => { res.end(JSON.stringify({ app: 'code-conductor', canBeServer: true })); },
  ];
  for (const answer of answers) {
    fake.onHealth = (_req, res) => answer(res);
    assert.equal(await stateOf(), 'not_cc', String(answer));
  }
});

test('a redirect is not_cc and is never followed', async () => {
  fake.onHealth = (_req, res) => { res.writeHead(302, { location: '/api/instances' }); res.end(); };
  assert.equal(await stateOf(), 'not_cc');
  assert.deepEqual(fake.requests.map(r => r.url), ['/api/health']);
});

test('a refused connection is unreachable, definite, and names the cause', async () => {
  await fake.close();
  const r = await probeServer(address());
  assert.deepEqual([r.state, r.timedOut], ['unreachable', false]);
  assert.match(r.detail, /ECONNREFUSED/);
});

test('a connection reset before the answer is unreachable and definite', async () => {
  fake.onHealth = (req) => { req.socket.destroy(); };
  const r = await probeServer(address());
  assert.deepEqual([r.state, r.timedOut], ['unreachable', false]);
});

test('a server that accepts and never answers is a timeout at the deadline', async () => {
  fake.hang = true;
  const r = await probeServer(address(), { timing: { ...SERVER_TIMING, probeTimeoutMs: 60 } });
  assert.deepEqual([r.state, r.timedOut, r.detail], ['unreachable', true, 'no answer in 0.06 s']);
});

test('an endless body ends at the size cap, or at the deadline when it trickles', async () => {
  fake.onHealth = (_req, res) => { const pump = () => { while (!res.destroyed && res.write(Buffer.alloc(1024, 0x20))); }; res.on('drain', pump); pump(); };
  assert.equal((await probeServer(address(), { timing: { ...SERVER_TIMING, probeMaxBytes: 64 * 1024 } })).state, 'not_cc');
  fake.onHealth = (_req, res) => { res.write('{'); };
  const slow = await probeServer(address(), { timing: { ...SERVER_TIMING, probeTimeoutMs: 60 } });
  assert.deepEqual([slow.state, slow.timedOut], ['unreachable', true]);
});

test('an address with a path is checked below that path, with the address as Host', async () => {
  await probeServer(address({ url: `${fake.url}/base/cc` }));
  assert.equal(fake.requests[0].url, '/base/cc/api/health');
  assert.equal(fake.requests[0].headers.host, `127.0.0.1:${fake.port}`);
});

test('a slow or malformed instances answer leaves the state ok with waiting null', async () => {
  for (const instances of [() => {}, (_req, res) => { res.end('nope'); }, (_req, res) => { res.end('{}'); }, [{}], (_req, res) => { res.writeHead(500); res.end(); }]) {
    fake.instances = instances;
    const r = await checkServer(address(), { timing: { ...SERVER_TIMING, probeTimeoutMs: 500 } });
    assert.deepEqual([r.state, r.waiting], ['ok', null], String(instances));
  }
});

// Invariant: one check lasts at most probeTimeoutMs, both reads together. The clock moves only when the test moves it.
test('the health and the sessions read share one deadline: what a slow health answer used is gone for the second', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const advance = (ms) => { now += ms; t.mock.timers.tick(ms); };
  fake.onHealth = (_req, res) => { advance(800); res.end(JSON.stringify({ app: 'code-conductor', bootId: 'other', canBeServer: true })); };
  const asked = new Promise((resolve) => { fake.instances = () => resolve('asked'); });
  let result = null;
  const check = checkServer(address(), { timing: { ...SERVER_TIMING, probeTimeoutMs: 1000 } }).then((r) => { result = r; });
  assert.equal(await Promise.race([asked, check]), 'asked', 'the sessions read is under way');
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  advance(199);
  await settle();
  assert.equal(result, null, 'the deadline is not reached yet');
  advance(1);
  await settle();
  assert.deepEqual(result, { state: 'ok', detail: null, timedOut: false, waiting: null }, 'ended 1000 ms after the check began');
});

test('only an ok server is asked for its sessions', async () => {
  fake.health = { canBeServer: false };
  assert.equal((await checkServer(address())).waiting, null);
  assert.deepEqual(fake.requests.map(r => r.url), ['/api/health']);
});

test('the waiting count takes hand-spawned sessions and conductors that ask, and no worker, busy or ended session', async () => {
  fake.instances = [
    instanceRow({ awaitingUser: 'question' }),
    instanceRow({ project: '.conduct', awaitingUser: 'plan', status: 'turn' }),
    instanceRow({ conducted: true, awaitingUser: 'question' }),
    instanceRow({ status: 'turn' }),
    instanceRow({ status: 'exited', awaitingUser: 'question' }),
  ];
  assert.equal(await readWaiting(address()), 2);
});

// A name with several addresses fails with an AggregateError, whose own message is empty.
test('a multi-address failure is a timeout when any address timed out, and is shown by its first cause', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED ::1:8787'), { code: 'ECONNREFUSED' });
  const slow = Object.assign(new Error('connect ETIMEDOUT 10.0.0.5:8787'), { code: 'ETIMEDOUT' });
  assert.equal(isServerTimeout(new AggregateError([refused, refused])), false);
  assert.equal(isServerTimeout(new AggregateError([refused, slow])), true);
  assert.equal(serverErrorDetail(new AggregateError([refused, slow])), 'connect ECONNREFUSED ::1:8787');
});
