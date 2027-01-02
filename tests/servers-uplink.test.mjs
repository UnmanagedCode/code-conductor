// The dialling end of a link (src/servers/uplink.ts) against a stand-in for the
// cc it dials: what each failure is told apart as, when it tries again, how it
// notices a dead link, and where its streams lead.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { WebSocket } from 'ws';
import { api, bootServer, freshProjectsRoot, rmrf, waitFor } from './helpers.mjs';
import { startFakeOtherCc } from './fakeOtherCc.mjs';
import { startFakePortal, startFront } from './linkRig.mjs';
import { createServerUplink, ownAddress } from '../src/servers/uplink.ts';
import { removeUplink, setUplink, _resetUplinkCacheForTest } from '../src/servers/uplinkStore.ts';
import { openServerRequest } from '../src/servers/outbound.ts';
import { LINK_KEY_HEADER } from '../src/servers/linkSession.ts';
import { BOOT_ID } from '../src/bootId.ts';
import { SERVER_RETRY_MS, SERVER_TIMING, UPLINK_LINGER_MS, UPLINK_REFUSED_RETRY_MS, UPLINK_TICK_MS } from '../src/servers/timing.ts';

const KEY = `cck_${'k'.repeat(43)}`;
/** Nothing is tried again by itself. */
const ONCE = { ...SERVER_TIMING, retryMs: 3_600_000, uplinkRefusedRetryMs: 3_600_000 };

let home, uplink, portal, own;
const closing = [];
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  _resetUplinkCacheForTest();
  portal = await startFakePortal();
  own = await startFakeOtherCc();
});
afterEach(async () => {
  uplink?.stop();
  uplink = null;
  for (const c of closing.splice(0)) await c.close();
  await portal.close();
  await own.close();
  _resetUplinkCacheForTest();
  await rmrf(home);
});

const logs = [];
function begin(timing = ONCE) {
  logs.length = 0;
  uplink = createServerUplink({ own: () => ({ address: '127.0.0.1', port: own.port, family: 'IPv4' }), timing, log: { log: (l) => logs.push(l) } });
  uplink.start();
}
const status = () => uplink.row().status;
const inState = (state) => waitFor(() => status().state === state && status(), { label: `the uplink is ${state}` });
const overLink = (link, path, opts = {}) => {
  const req = openServerRequest({ url: 'http://localhost', login: null, dial: () => link.connect() }, { path, connectTimeoutMs: 5000, ...opts });
  req.end();
  return once(req, 'response').then(([res]) => res);
};

test('it sends the key, its boot id and the login, and the other cc reaches this one over the link, with that cc\'s name known here', async () => {
  await setUplink({ url: `${portal.url}/cc/`, key: KEY, login: { user: 'me', password: 'pw' } });
  portal.name = 'Büro';
  begin();
  await inState('connected');
  assert.deepEqual(uplink.row(), { url: `${portal.url}/cc`, hasLogin: true, certificate: null, status: { state: 'connected', name: 'Büro', detail: null, fingerprint: null } });
  const [, url, headers] = portal.upgrades()[0];
  assert.equal(url, '/cc/api/servers/link');
  assert.deepEqual([headers[LINK_KEY_HEADER], headers['x-cc-link-boot'], headers.authorization, headers.origin],
    [KEY, BOOT_ID, `Basic ${Buffer.from('me:pw').toString('base64')}`, undefined]);
  const [link] = portal.links;
  assert.equal((await overLink(link, '/echo')).statusCode, 200);
  assert.equal(own.requests.at(-1).url, '/echo');
  link.connect('Renamed');
  await waitFor(() => status().name === 'Renamed');
});

const json = (status_, body) => ({ status: status_, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const REFUSED_BY_CODE = [
  ['LINK_KEY_REFUSED', 403, 'key_refused'], ['LINK_IS_SELF', 409, 'self'], ['LINK_VERSION', 400, 'outdated'], ['LINK_OFF', 503, 'unreachable'],
];
for (const [code, http, state] of REFUSED_BY_CODE) {
  test(`${code} reads as ${state}, from the code alone and with nothing else asked`, async () => {
    portal.upgrade = json(http, { error: 'any words', code });
    await setUplink({ url: portal.url, key: KEY });
    begin();
    await inState(state);
    assert.equal(portal.seen.length, 1);
  });
}

// Invariant: a refusal is only ever one of the exact codes in a small JSON answer; everything else is asked about without the key.
{
  const old = { acceptsLinks: undefined };
  const NOT_PASSED = /passes no WebSocket on/;
  const answer = (status_, headers = {}, body = '') => (_req, res) => { res.writeHead(status_, headers); res.end(body); };
  const cases = [
    ['a cc that knows no links closes the upgrade', { upgrade: 'drop', health: old }, 'outdated'],
    ['the same behind a front, which makes that a 502', { upgrade: { status: 502 }, health: old }, 'outdated'],
    ['a cc that takes links, with no WebSocket getting through', { upgrade: 'drop' }, 'unreachable', NOT_PASSED],
    ['a plain 400 from a front', { upgrade: { status: 400, body: 'no upgrades' } }, 'unreachable', NOT_PASSED],
    ['a code of ours in plain text', { upgrade: { status: 400, body: 'LINK_KEY_REFUSED' } }, 'unreachable', NOT_PASSED],
    ['an unknown code', { upgrade: json(400, { code: 'LINK_KEY_REFUSED_TOO' }) }, 'unreachable', NOT_PASSED],
    ['a name every object has', { upgrade: json(400, { code: 'constructor' }) }, 'unreachable', NOT_PASSED],
    ['a code of ours in a body past the limit', { upgrade: json(400, { code: 'LINK_KEY_REFUSED', pad: 'x'.repeat(5000) }) }, 'unreachable', NOT_PASSED],
    ['a redirect', { upgrade: { status: 302, headers: { location: 'http://127.0.0.1:1/' } }, onHealth: answer(302, { location: 'http://127.0.0.1:1/' }) }, 'not_cc', /HTTP 302/],
    ['something else answers', { upgrade: { status: 404 }, onHealth: answer(200, {}, '<html>') }, 'not_cc'],
    ['a front whose cc is down', { upgrade: { status: 503 }, onHealth: answer(503) }, 'unreachable', /HTTP 503/],
    ['a login asked for on the health read alone', { upgrade: 'drop', onHealth: answer(401) }, 'login_refused'],
    ['this cc itself', { upgrade: 'drop', health: { bootId: BOOT_ID } }, 'self'],
  ];
  for (const [name, setup, state, detail = null] of cases) {
    test(`without an exact code of ours, what the address answers to a health read without the key decides: ${name}`, async () => {
      Object.assign(portal, setup);
      await setUplink({ url: portal.url, key: KEY, login: { user: 'me', password: 'pw' } });
      begin();
      const seen = await inState(state);
      if (detail) assert.match(seen.detail, detail);
      assert.deepEqual(portal.seen.map(([, url]) => url), ['/api/servers/link', '/api/health']);
      const health = portal.seen[1][2];
      assert.doesNotMatch(JSON.stringify(health), /cck_/);
      assert.ok(health.authorization, 'the login does go along: the front asks for it');
    });
  }
}

test('401 and 403 without a code of ours are the login, and nothing more is asked', async () => {
  for (const http of [401, 403]) {
    portal.seen.length = 0;
    portal.upgrade = { status: http, headers: { 'www-authenticate': 'Basic' }, body: 'login needed' };
    await setUplink({ url: portal.url, key: KEY });
    begin();
    await inState('login_refused');
    assert.equal(portal.seen.length, 1);
    uplink.stop();
  }
});

test('a front that passes no WebSockets on is told apart from an older cc behind one', async () => {
  const front = await startFront({ target: portal.port, webSockets: false });
  closing.push(front);
  await setUplink({ url: front.url, key: KEY });
  begin();
  assert.match((await inState('unreachable')).detail, /passes no WebSocket on/);
  uplink.stop();
  portal.health = { acceptsLinks: undefined };
  begin();
  await inState('outdated');
});

test('an address nobody listens on is unreachable, with the cause', async () => {
  const gone = await startFakePortal();
  await gone.close();
  await setUplink({ url: gone.url, key: KEY });
  begin();
  assert.match((await inState('unreachable')).detail, /ECONNREFUSED/);
});

// Invariant: a redirect is never followed, so neither the key nor the login reaches another address.
test('the target of a redirect gets no request', async () => {
  const elsewhere = await startFakePortal();
  closing.push(elsewhere);
  const location = `${elsewhere.url}/api/servers/link`;
  portal.upgrade = { status: 307, headers: { location } };
  portal.onHealth = (_req, res) => { res.writeHead(307, { location }); res.end(); };
  await setUplink({ url: portal.url, key: KEY, login: { user: 'me', password: 'pw' } });
  begin();
  await inState('not_cc');
  assert.equal(elsewhere.accepted, 0);
});

// Invariant: no step outlasts its own limit, and the health read never adds to an upgrade that ran into its limit
// (docs/protocol/servers-link.md → Dead links and retries).
{
  const timing = { ...ONCE, uplinkAnswerMs: 150, probeTimeoutMs: 150 };
  const cases = [
    ['no answer to the upgrade', { upgrade: 'hang' }, 1],
    ['an answer to the upgrade that never ends', { upgrade: { status: 502, headers: { 'content-length': 10 }, open: true } }, 1],
    ['no answer to the health read', { upgrade: 'drop', onHealth: () => {} }, 2],
    ['an answer to the health read that never ends', { upgrade: 'drop', onHealth: (_req, res) => { res.writeHead(200); res.write('{'); } }, 2],
  ];
  for (const [name, setup, requests] of cases) {
    test(`an attempt ends at the limit of the step it hangs in: ${name}`, async () => {
      Object.assign(portal, setup);
      await setUplink({ url: portal.url, key: KEY });
      begin(timing);
      assert.match((await inState('unreachable')).detail, /no answer in 0\.15 s/);
      await waitFor(() => portal.connections() === 0, { label: 'it closes the connection' });
      assert.equal(portal.seen.length, requests);
    });
  }
}

// Timers stand still in the tests below; what the network does still takes real turns of the event loop.
async function until(test_, label) {
  const end = performance.now() + 10_000;
  while (!test_()) {
    if (performance.now() > end) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setImmediate(r));
  }
}
/** How many connections the stand-in has taken, its own barrier aside: one the uplink opened before this call is counted. */
let barriers = 0;
async function attempts() {
  const res = await fetch(portal.url, { headers: { connection: 'close' } });
  await res.arrayBuffer();
  barriers++;
  return portal.accepted - barriers;
}

test('it tries again SERVER_RETRY_MS after a failure that can pass by itself, and UPLINK_REFUSED_RETRY_MS after a refusal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const refusal = (code) => ({ upgrade: json(409, { code }) });
  const cases = [
    ['outdated', refusal('LINK_VERSION'), SERVER_RETRY_MS], ['unreachable', refusal('LINK_OFF'), SERVER_RETRY_MS],
    ['key_refused', refusal('LINK_KEY_REFUSED'), UPLINK_REFUSED_RETRY_MS], ['self', refusal('LINK_IS_SELF'), UPLINK_REFUSED_RETRY_MS],
    ['login_refused', { upgrade: { status: 401 } }, UPLINK_REFUSED_RETRY_MS],
  ];
  await setUplink({ url: portal.url, key: KEY });
  for (const [state, setup, wait] of cases) {
    Object.assign(portal, setup);
    const before = await attempts();
    begin(SERVER_TIMING);
    await until(() => status().state === state, state);
    assert.equal(await attempts(), before + 1, state);
    t.mock.timers.tick(wait - 1);
    assert.equal(await attempts(), before + 1, `${state}: not before`);
    t.mock.timers.tick(1);
    await until(() => portal.accepted - barriers === before + 2, `${state}: again`);
    assert.equal(status().state, state, 'the last failure shows while it tries');
    uplink.stop();
  }
  barriers = 0;
});

test('a lost link is unreachable with its name kept, and is dialled again after SERVER_RETRY_MS', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await setUplink({ url: portal.url, key: KEY });
  begin(SERVER_TIMING);
  await until(() => status().state === 'connected', 'connected');
  portal.links[0].ws.terminate();
  await until(() => status().state === 'unreachable', 'lost');
  assert.deepEqual([status().name, status().detail], ['Workstation', 'the connection was lost']);
  t.mock.timers.tick(SERVER_RETRY_MS);
  await until(() => status().state === 'connected', 'connected again');
  assert.equal(portal.links.length, 2);
});

test('three ticks with nothing received cut the link; anything received starts the count over', async (t) => {
  const deaf = await startFakePortal({ autoPong: false });
  closing.push(deaf);
  await setUplink({ url: deaf.url, key: KEY });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  begin(SERVER_TIMING);
  await until(() => status().state === 'connected', 'connected');
  const [{ ws }] = deaf.links;
  let pings = 0;
  ws.on('ping', () => { pings++; });
  /** One tick, and the ping it sends. */
  const tick = async () => { const n = pings; t.mock.timers.tick(UPLINK_TICK_MS); await until(() => pings > n || ws.readyState !== 1, 'the tick'); };
  /** Makes the uplink hear something, and returns once it has, with everything sent before it. */
  const speak = async () => { const heard = once(ws, 'pong'); ws.ping(); await heard; };
  const silentTicks = async () => { await tick(); await tick(); assert.equal(ws.readyState, 1, 'two silent ticks'); };
  await speak();
  await silentTicks();
  await speak();
  await silentTicks();
  (await overLink(deaf.links[0], '/echo')).resume();
  await speak();
  await silentTicks();
  await tick();
  await until(() => status().state === 'unreachable', 'cut');
});

test('without an uplink nothing is dialled; a stored one is dialled at once, a changed one again, a removed one is cut', async () => {
  begin();
  assert.equal(uplink.row(), null);
  let hints = 0;
  uplink.onStatus(() => { hints++; });
  await setUplink({ url: portal.url, key: KEY });
  uplink.sync();
  await inState('connected');
  assert.ok(hints >= 2);
  const isOpen = (link) => link.ws.readyState === WebSocket.OPEN;
  const [first] = portal.links;
  uplink.sync();
  // A link cut by that save, and a dial in its place, would reach the stand-in before this request.
  await (await fetch(portal.url)).arrayBuffer();
  assert.ok(isOpen(first), 'saved unchanged, the link stays open');
  assert.equal(portal.upgrades().length, 1, 'and nothing is dialled');
  await setUplink({ login: { user: 'me', password: 'pw' } });
  uplink.sync();
  await waitFor(() => !isOpen(first), { label: 'the changed one cuts the link' });
  await waitFor(() => portal.links.length === 2, { label: 'the changed one is dialled' });
  await inState('connected');
  await removeUplink();
  uplink.sync();
  await waitFor(() => !isOpen(portal.links[1]), { label: 'the removed one is cut' });
  assert.equal(uplink.row(), null);
});

test('saving an uplink that is refused tries at once, also when nothing changed', async () => {
  portal.upgrade = json(403, { code: 'LINK_KEY_REFUSED' });
  await setUplink({ url: portal.url, key: KEY });
  begin();
  await inState('key_refused');
  portal.upgrade = 'accept';
  await setUplink({ key: KEY });
  uplink.sync();
  await inState('connected');
});

test('saving an unchanged uplink during an attempt dials at once and drops that attempt; it shows as connecting, with the name kept', async () => {
  await setUplink({ url: portal.url, key: KEY });
  begin({ ...ONCE, retryMs: 10 });
  await inState('connected');
  portal.upgrade = json(403, { code: 'LINK_KEY_REFUSED' });
  portal.links[0].ws.terminate();
  await inState('key_refused');
  portal.upgrade = 'hang';
  uplink.sync();
  await waitFor(() => portal.upgrades().length === 3);
  uplink.sync();
  await waitFor(() => portal.upgrades().length === 4, { label: 'dialled while the other attempt hangs' });
  await waitFor(() => portal.connections() === 1, { label: 'the attempt before it is dropped' });
  assert.deepEqual(status(), { state: 'connecting', name: 'Workstation', detail: null, fingerprint: null });
  portal.upgrade = 'accept';
  uplink.sync();
  await inState('connected');
  assert.deepEqual(logs.map(l => l.split(' ')[2]), ['connected', 'unreachable', 'key_refused', 'connected']);
});

test('a save that is refused again tells its listeners of the attempt and then of the same refusal; an automatic retry that fails the same way tells them nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  portal.upgrade = json(403, { code: 'LINK_KEY_REFUSED' });
  await setUplink({ url: portal.url, key: KEY });
  begin(SERVER_TIMING);
  await until(() => status().state === 'key_refused', 'refused');
  const told = [];
  uplink.onStatus(() => { told.push(status().state); });
  uplink.sync();
  await until(() => told.length === 2, 'the save and its result');
  assert.deepEqual(told, ['connecting', 'key_refused']);
  // The next retry is armed once the one before it has failed, so the third one shows that the second told nothing.
  for (const upgrades of [3, 4]) {
    t.mock.timers.tick(UPLINK_REFUSED_RETRY_MS);
    await until(() => portal.upgrades().length === upgrades, `automatic retry, upgrade ${upgrades}`);
    await until(() => portal.connections() === 0, 'its answer is read');
  }
  assert.deepEqual(told, ['connecting', 'key_refused']);
});

test('an attempt for an uplink that is changed or removed meanwhile reports nothing', async () => {
  portal.upgrade = 'hang';
  await setUplink({ url: portal.url, key: KEY });
  begin();
  await waitFor(() => portal.upgrades().length === 1);
  const good = await startFakePortal();
  closing.push(good);
  await setUplink({ url: good.url });
  uplink.sync();
  await waitFor(() => portal.connections() === 0, { label: 'the old attempt is dropped' });
  await inState('connected');
  assert.deepEqual(logs.map(l => l.split(' ')[2]), ['connected']);
});

test('a stop lets an answer under way end, takes no new connection, and then ends the link; nothing is dialled after it', async () => {
  await setUplink({ url: portal.url, key: KEY });
  begin({ ...SERVER_TIMING, retryMs: 10 });
  await inState('connected');
  const [link] = portal.links;
  const res = await overLink(link, '/stream', { method: 'GET' });
  res.resume();
  const held = openServerRequest({ url: 'http://localhost', login: null, dial: () => link.connect() }, { method: 'POST', path: '/stream', connectTimeoutMs: 5000 });
  held.write('first ');
  const [answer] = await once(held, 'response');
  const closed = once(link.ws, 'close');
  uplink.stop();
  // What follows a stop may hold the event loop for longer than the link lingers.
  const until_ = performance.now() + 120;
  while (performance.now() < until_) { /* busy */ }
  const late = overLink(link, '/echo').then(() => 'answered', () => 'refused');
  held.end('last');
  let body = '';
  for await (const c of answer) body += c;
  assert.equal(body, 'first last');
  assert.equal(await late, 'refused');
  await closed;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(portal.upgrades().length, 1);
});

/** Stops the uplink, lets `ended` come and then every retry period pass, and expects nothing of it but silence; `dialled` counts the connections it made. */
async function stopsSilently(t, ended, dialled) {
  let hints = 0;
  uplink.onStatus(() => { hints++; });
  const before = { logs: [...logs], dialled: await dialled() };
  uplink.stop();
  const shown = uplink.row();
  await ended();
  assert.equal(await dialled(), before.dialled);
  t.mock.timers.tick(UPLINK_REFUSED_RETRY_MS);
  assert.equal(await dialled(), before.dialled, 'no further attempt');
  assert.deepEqual([uplink.row(), logs, hints], [shown, before.logs, 0], 'no new state, no log line, no hint');
}

test('an attempt that a stop ends while it connects reports nothing and is not tried again', async (t) => {
  // Takes a connection and never answers its TLS handshake.
  const sockets = [];
  const mute = net.createServer((s) => { s.on('error', () => {}); s.resume(); sockets.push(s); }).listen(0, '127.0.0.1');
  await once(mute, 'listening');
  closing.push({ close: async () => { for (const s of sockets) s.destroy(); mute.close(); } });
  const { port } = mute.address();
  // Connections are taken in order: with this test's own one, every earlier one of the uplink is in.
  const ours = new Set();
  const dialled = async () => {
    const s = net.connect(port, '127.0.0.1');
    await once(s, 'connect');
    const isOurs = (taken) => taken.remotePort === s.localPort;
    await until(() => sockets.some(isOurs), 'the barrier');
    ours.add(sockets.find(isOurs));
    return sockets.filter(x => !ours.has(x)).length;
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await setUplink({ url: `https://127.0.0.1:${port}`, key: KEY });
  begin(SERVER_TIMING);
  await until(() => sockets.length === 1, 'the connection');
  const [hanging] = sockets;
  await stopsSilently(t, () => until(() => hanging.destroyed, 'the attempt is dropped'), dialled);
});

test('a link that closes after a stop reports nothing and is not dialled again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await setUplink({ url: portal.url, key: KEY });
  begin(SERVER_TIMING);
  await until(() => status().state === 'connected', 'connected');
  const [{ ws }] = portal.links;
  barriers = 0;
  await stopsSilently(t, async () => {
    assert.equal(ws.readyState, WebSocket.OPEN, 'fixture check: it closes after the stop');
    await until(() => { t.mock.timers.tick(UPLINK_LINGER_MS); return ws.readyState === WebSocket.CLOSED; }, 'the link ends');
  }, attempts);
  barriers = 0;
});

// HOST can bind cc to one address, and then loopback is refused.
test('streams are joined to the address this cc really listens on', async () => {
  assert.deepEqual(ownAddress({ address: '0.0.0.0', port: 1 }), { host: '127.0.0.1', port: 1 });
  assert.deepEqual(ownAddress({ address: '::', port: 1 }), { host: '::1', port: 1 });
  assert.deepEqual(ownAddress({ address: '192.0.2.7', port: 1 }), { host: '192.0.2.7', port: 1 });
  const bound = await bootServer({ host: '127.0.0.2' });
  closing.push(bound);
  const { port } = new URL(bound.baseUrl);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`), 'fixture check: loopback itself is refused');
  const put = await api(bound.baseUrl, 'PUT', '/api/servers/uplink', { url: portal.url, key: KEY });
  assert.equal(put.status, 200);
  await waitFor(() => portal.links.length === 1);
  const res = await overLink(portal.links[0], '/api/health');
  let body = '';
  for await (const c of res) body += c;
  assert.equal(JSON.parse(body).bootId, BOOT_ID);
});

test('a headless-family server dials nothing', async () => {
  await setUplink({ url: portal.url, key: KEY });
  const headless = await bootServer({ home, keepHome: true, focus: { sessionId: null } });
  closing.push(headless);
  assert.equal((await api(headless.baseUrl, 'PUT', '/api/servers/uplink', { key: KEY })).status, 200);
  assert.equal((await api(headless.baseUrl, 'GET', '/api/servers/uplink')).body.uplink.status.state, 'connecting');
  await fetch(portal.url);
  assert.equal(portal.accepted, 1, 'only this test itself');
});
