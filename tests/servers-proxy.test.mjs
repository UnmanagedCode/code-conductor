// Forwarding HTTP to another cc under /servers/<id>/ (src/servers/proxy.ts):
// what each hop sends, and what happens when the server is down, hangs or
// drops. The rules: docs/protocol/servers.md → Forwarding.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { waitFor } from './helpers.mjs';
import { rawRequest } from './rawRequest.mjs';
import { startFakeOtherCc } from './fakeOtherCc.mjs';
import { bootPortal, NO_POLL } from './serversRig.mjs';
import { setCcName } from '../src/servers/store.ts';
import { BAD_ANSWERS, TRAILER, UNASKED_101, settles, uncaughtDuring } from './badAnswers.mjs';
import { assertPassedOn, fileNameAnswers, socketAnswer } from './fileNameAnswers.mjs';

let portal, fake;
before(async () => { portal = await bootPortal(); });
after(async () => { await portal.close(); });
beforeEach(async () => { fake = await startFakeOtherCc(); });
afterEach(async () => { await portal.removeAll(); await fake.close(); });

/** What reached the server for a request to `<server>/echo`. */
const echoed = async (url, headers = {}) => JSON.parse((await rawRequest(`${url}/echo`, { headers })).body.toString());
/** The answer to a request whose response headers the test chooses. */
const answered = (url, headers, status = 200) =>
  rawRequest(`${url}/answer?${new URLSearchParams([['status', status], ...headers.map(h => ['h', h])])}`);
const portalHost = () => new URL(portal.baseUrl).host;
const errorOf = (r) => [r.status, JSON.parse(r.body.toString()).code];

test('the prefix is stripped, the query kept, and the method passed on', async () => {
  const s = await portal.add({ url: fake.url });
  const r = await rawRequest(`${s.url}/api/x/echo?a=1&b=%2F`, { method: 'PUT' });
  const got = JSON.parse(r.body.toString());
  assert.deepEqual([got.method, got.url], ['PUT', '/api/x/echo?a=1&b=%2F']);
});

test('the server gets its own Host and the header naming its mount', async () => {
  const s = await portal.add({ url: fake.url });
  const { headers } = await echoed(s.url);
  assert.equal(headers.host, `127.0.0.1:${fake.port}`);
  assert.equal(headers['x-cc-forwarded-base'], s.path);
});

test('a cc nested inside another adds its mount to the one it is under, and ignores an unclean one', async () => {
  const s = await portal.add({ url: fake.url });
  assert.equal((await echoed(s.url, { 'x-cc-forwarded-base': '/servers/s_00000000' })).headers['x-cc-forwarded-base'], `/servers/s_00000000${s.path}`);
  assert.equal((await echoed(s.url, { 'x-cc-forwarded-base': '/a"b' })).headers['x-cc-forwarded-base'], s.path);
});

test("the portal's own Origin becomes the server's, a foreign one passes unchanged, and none stays none", async () => {
  const s = await portal.add({ url: fake.url });
  assert.equal((await echoed(s.url, { origin: portal.baseUrl })).headers.origin, fake.url);
  assert.equal((await echoed(s.url, { origin: 'http://evil.example' })).headers.origin, 'http://evil.example');
  assert.equal('origin' in (await echoed(s.url)).headers, false);
});

test("without a stored login the browser's Basic login is dropped and any other scheme passes", async () => {
  const s = await portal.add({ url: fake.url });
  assert.equal('authorization' in (await echoed(s.url, { authorization: 'Basic bWU6cHc=' })).headers, false);
  assert.equal((await echoed(s.url, { authorization: 'Bearer abc' })).headers.authorization, 'Bearer abc');
});

test('a stored login is sent in place of whatever the browser sent', async () => {
  fake.login = 'me:pw';
  const s = await portal.add({ url: fake.url, login: { user: 'me', password: 'pw' } });
  const own = `Basic ${Buffer.from('me:pw').toString('base64')}`;
  for (const headers of [{}, { authorization: 'Bearer abc' }, { authorization: 'Basic b3RoZXI6cHc=' }]) {
    const { status } = await rawRequest(`${s.url}/echo`, { headers });
    assert.deepEqual([fake.forwarded().at(-1).headers.authorization, status], [own, 200], JSON.stringify(headers));
  }
});

test("only the server's own cookies reach it, under the names it gave them", async () => {
  const s = await portal.add({ url: fake.url });
  const { headers } = await echoed(s.url, { cookie: `portal=1; ${s.id}.sid=a=b; s_00000000.sid=other; ${s.id}.x=2` });
  assert.equal(headers.cookie, 'sid=a=b; x=2');
  assert.equal('cookie' in (await echoed(s.url, { cookie: 'portal=1' })).headers, false);
});

test('hop-by-hop request headers stop at the portal', async () => {
  const s = await portal.add({ url: fake.url });
  const { headers } = await echoed(s.url, { te: 'trailers', 'proxy-authorization': 'Basic x', 'keep-alive': 'timeout=99', 'x-other': 'kept' });
  for (const name of ['te', 'proxy-authorization', 'keep-alive']) assert.equal(name in headers, false, name);
  assert.equal(headers['x-other'], 'kept');
});

test("the server's cookies come back named for it, under its path and without a Domain", async () => {
  const s = await portal.add({ url: fake.url });
  const r = await answered(s.url, ['set-cookie:sid=a=b; Path=/; Domain=studio; HttpOnly', 'set-cookie:x=1', 'set-cookie:y=2; Path=/api; Max-Age=5']);
  assert.deepEqual(r.headers['set-cookie'], [`${s.id}.sid=a=b; Path=${s.path}/; HttpOnly`, `${s.id}.x=1`, `${s.id}.y=2; Path=${s.path}/api; Max-Age=5`]);
});

test('WWW-Authenticate never reaches the browser', async () => {
  const s = await portal.add({ url: fake.url });
  const r = await answered(s.url, ['www-authenticate:Basic realm="x"'], 401);
  assert.deepEqual([r.status, r.headers['www-authenticate']], [401, undefined]);
});

test("the server's framing policy is the one the browser gets, not the portal's beside it", async () => {
  const s = await portal.add({ url: fake.url });
  const r = await answered(s.url, ["content-security-policy:frame-ancestors 'self'; default-src 'self'", 'x-frame-options:SAMEORIGIN']);
  assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'; default-src 'self'");
  assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(r.headers['x-content-type-options'], undefined, "the portal's own nosniff is not added");
});

test('Location lands under the mount, is never doubled, and leaves another host and a relative one alone', async () => {
  const s = await portal.add({ url: fake.url });
  const location = async (value) => (await answered(s.url, [`location:${value}`], 302)).headers.location;
  const cases = [
    ['/login?next=%2F#x', `${s.path}/login?next=%2F#x`],
    [`${fake.url}/a?b=1`, `${s.path}/a?b=1`],
    [`//127.0.0.1:${fake.port}/a`, `${s.path}/a`],
    [`${s.path}/plugins/p/`, `${s.path}/plugins/p/`],
    [`${s.path}?a=1`, `${s.path}?a=1`],
    [`${fake.url}${s.path}/a`, `${s.path}/a`],
    ['next', 'next'],
    ['?a=1', '?a=1'],
    ['https://example.com/a', 'https://example.com/a'],
    [`http://127.0.0.1:${fake.port + 1}/a`, `http://127.0.0.1:${fake.port + 1}/a`],
  ];
  for (const [from, to] of cases) assert.equal(await location(from), to, from);
});

test('an address with a path: requests go below it, and what comes back has it removed', async () => {
  const s = await portal.add({ url: `${fake.url}/base/cc/` });
  assert.equal((await echoed(s.url)).url, '/base/cc/echo');
  const r = await answered(s.url, ['location:/base/cc/x', 'set-cookie:a=1; Path=/base/cc'], 302);
  assert.equal(r.headers.location, `${s.path}/x`);
  assert.deepEqual(r.headers['set-cookie'], [`${s.id}.a=1; Path=${s.path}`]);
  assert.equal((await answered(s.url, ['location:/base/ccx'], 302)).headers.location, `${s.path}/base/ccx`, 'a sibling path only begins alike');
});

test('dot segments never climb out of the mount or the address path', async () => {
  const s = await portal.add({ url: `${fake.url}/base` });
  const { port } = new URL(portal.baseUrl);
  for (const path of [`${s.path}/../../echo`, `${s.path}/%2e%2e/%2e%2e/echo`, `${s.path}/a/../../../echo`]) {
    // A URL object would resolve these before they are sent.
    await new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject); });
  }
  assert.deepEqual(fake.forwarded(), []);
});

test('an unknown or malformed id is 404 SERVER_NOT_FOUND, and a bare one redirects to its slash form with the query', async () => {
  for (const path of ['/servers/s_00000000/', '/servers/s_00000000', '/servers/nope/x', '/servers/']) {
    assert.deepEqual(errorOf(await rawRequest(portal.baseUrl + path)), [404, 'SERVER_NOT_FOUND'], path);
  }
  const s = await portal.add({ url: fake.url });
  const r = await rawRequest(`${s.url}?a=1`);
  assert.deepEqual([r.status, r.headers.location], [301, `${s.path}/?a=1`]);
  assert.deepEqual(fake.forwarded(), []);
});

test('bodies stream both ways unbuffered', async () => {
  const s = await portal.add({ url: fake.url });
  const received = [];
  await new Promise((resolve, reject) => {
    const req = http.request(`${s.url}/stream`, { method: 'POST' }, (res) => {
      res.on('data', (d) => { received.push(d.toString()); if (received.length === 1) req.end('two'); });
      res.on('end', resolve);
    });
    req.on('error', reject);
    // The second half is sent only once the first came back.
    req.write('one');
  });
  assert.equal(received.join(''), 'onetwo');
});

test('a server that drops mid-body resets the client, so the answer never reads as complete', async () => {
  const s = await portal.add({ url: fake.url });
  await assert.rejects(rawRequest(`${s.url}/drop`), /aborted|ECONNRESET/);
});

test('a client that leaves ends the request on the server, before and after the answer began', async () => {
  const s = await portal.add({ url: fake.url });
  for (const path of ['/hold', '/hold?start']) {
    const seen = fake.aborted;
    const req = http.get(s.url + path);
    req.on('error', () => {});
    if (path.includes('start')) await new Promise((resolve) => req.on('response', (res) => { res.on('error', () => {}); res.once('data', resolve); }));
    else await waitFor(() => fake.forwarded().some(r => r.url === path));
    req.destroy();
    await waitFor(() => fake.aborted === seen + 1, { label: path });
  }
});

test('a server in any state but ok is answered with its code and never contacted', async (t) => {
  const cases = [
    ['outdated', 502, 'SERVER_OUTDATED', () => { fake.health = { canBeServer: undefined }; }],
    ['login_refused', 502, 'SERVER_LOGIN_REFUSED', () => { fake.login = 'a:b'; }],
    ['not_cc', 502, 'SERVER_NOT_CC', () => { fake.health = { app: 'other' }; }],
    ['unreachable', 503, 'SERVER_UNREACHABLE', () => { fake.onHealth = (_req, res) => { res.writeHead(502); res.end(); }; }],
  ];
  for (const [state, status, code, arrange] of cases) {
    fake.health = {}; fake.login = null; fake.onHealth = null;
    arrange();
    const s = await portal.add({ url: fake.url }, state);
    assert.deepEqual(errorOf(await rawRequest(`${s.url}/echo`)), [status, code], state);
    await portal.removeAll();
  }
  const self = await portal.add({ url: portal.baseUrl }, 'self');
  assert.deepEqual(errorOf(await rawRequest(`${self.url}/api/health`)), [502, 'SERVER_IS_SELF']);
  assert.deepEqual(fake.forwarded(), []);
});

test('a page request to a server that is down gets a page that names the reason, with the name escaped', async () => {
  fake.health = { canBeServer: false };
  const s = await portal.add({ url: fake.url, name: '<b>&"' }, 'outdated');
  const r = await rawRequest(`${s.url}/`, { headers: { accept: 'text/html,*/*' } });
  assert.equal(r.status, 502);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.match(r.body.toString(), /needs an update/);
  assert.doesNotMatch(r.body.toString(), /<b>/);
});

test('the page for an address that leads back here names the server and this cc, by the name it has now', async () => {
  const self = await portal.add({ url: portal.baseUrl, name: 'Lab' }, 'self');
  for (const name of ['Desk', 'Attic']) {
    await setCcName(name);
    const r = await rawRequest(`${self.url}/`, { headers: { accept: 'text/html' } });
    assert.match(r.body.toString(), new RegExp(`Lab [^<]*${name}<`));
  }
  await setCcName('');
});

// Invariant: that page loads itself again by `location.reload()`, the one way that also fetches when the address has a
// `#…`, and only once the portal answers, so a lost connection never leaves the browser's own error page in its place.
test('the page for a server that is down loads itself again once the portal answers, and waits while the portal does not', async () => {
  fake.health = { canBeServer: false };
  const s = await portal.add({ url: fake.url }, 'outdated');
  const html = (await rawRequest(`${s.url}/?view=server`, { headers: { accept: 'text/html,*/*' } })).body.toString();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  const timers = [], asked = [];
  let answers = false, reloads = 0;
  const href = `${s.url}/?view=server#session=x`;
  vm.runInNewContext(scripts[0], {
    location: { href, reload: () => { reloads++; } },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); },
    fetch: async (url) => { asked.push(url); if (!answers) throw new TypeError('Failed to fetch'); return { ok: false, status: 502 }; },
  });
  const tick = async () => {
    const t = timers.shift();
    assert.ok(t.ms > 0, 'it waits between tries');
    t.fn();
    await new Promise(setImmediate);
  };
  await tick();
  await tick();
  assert.deepEqual([asked, reloads, timers.length], [[href, href], 0, 1], 'the portal is away: it only asks again');
  answers = true;
  await tick();
  assert.deepEqual([reloads, timers.length], [1, 0], 'any answer of the portal, a refusal too, brings a current page');
});

test('a server that just stopped is 503 on the first request that finds out, and is forwarded to again once it is back', async () => {
  const s = await portal.add({ url: fake.url });
  const { port } = fake;
  await fake.close();
  assert.deepEqual(errorOf(await rawRequest(`${s.url}/echo`)), [503, 'SERVER_UNREACHABLE']);
  await portal.inState(s.id, 'unreachable');
  fake = await startFakeOtherCc({ port });
  await portal.inState(s.id, 'ok');
  assert.equal((await rawRequest(`${s.url}/echo`)).status, 200);
});

// Invariant: a forwarded request that cannot connect has the server checked at once; no poll is due that could find out instead.
test('a forwarded request that cannot connect makes the monitor check that server at once', async () => {
  const slow = await bootPortal({ serverTiming: NO_POLL });
  try {
    const s = await slow.add({ url: fake.url });
    await fake.close();
    await slow.inState(s.id, 'ok');
    assert.deepEqual(errorOf(await rawRequest(`${s.url}/echo`)), [503, 'SERVER_UNREACHABLE']);
    await slow.inState(s.id, 'unreachable');
  } finally { await slow.close(); }
});

test("a hung server's open requests are ended while the portal and a second server keep answering", async () => {
  const s = await portal.add({ url: fake.url });
  const second = await startFakeOtherCc();
  try {
    const other = await portal.add({ url: second.url });
    const streaming = rawRequest(`${s.url}/hold?start`);
    streaming.catch(() => {});
    await waitFor(() => fake.forwarded().length === 1);
    fake.hang = true;
    let ended = false;
    const waiting = rawRequest(`${s.url}/echo`, { method: 'POST', body: 'x' }).finally(() => { ended = true; });
    assert.equal((await rawRequest(`${other.url}/echo`)).status, 200);
    assert.equal((await rawRequest(`${portal.baseUrl}/api/health`)).status, 200);
    assert.equal(ended, false, 'the hang is still on while the others answered');
    assert.deepEqual(errorOf(await waiting), [503, 'SERVER_UNREACHABLE']);
    await assert.rejects(streaming, 'a started answer is dropped, not ended');
    assert.equal((await rawRequest(`${other.url}/echo`)).status, 200);
  } finally { await second.close(); }
});

// Invariant: nothing a server answers can throw out of the relay or leave a request hanging. An answer that cannot be
// passed on is the portal's own answer, with the portal's headers and none of the server's, and the server's connection is ended.
test("an answer that cannot be passed on is the portal's own 503, its connection is ended, and the portal and the server stay usable", async () => {
  const s = await portal.add({ url: fake.url });
  for (const [name, bytes] of Object.entries({ ...BAD_ANSWERS, 'an unasked 101': UNASKED_101 })) {
    const uncaught = await uncaughtDuring(async () => {
      fake.raw = bytes;
      const r = await settles(rawRequest(`${s.url}/x`), name);
      assert.deepEqual(errorOf(r), [503, 'SERVER_UNREACHABLE'], name);
      assert.equal(r.headers['x-upstream'], undefined, `${name}: none of the server's headers`);
      assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'", `${name}: the portal's own policy`);
      await waitFor(() => fake.rawOpen === 0, { label: `${name}: connection ended` });
      fake.raw = null;
      await portal.inState(s.id, 'ok');
      assert.equal((await rawRequest(`${s.url}/echo`)).status, 200, name);
    });
    assert.deepEqual(uncaught, [], name);
  }
});

// Invariant: a Content-Disposition reaches the browser with the bytes the upstream sent, whatever the order of its headers, and never as a line break.
test("a server's file name beyond ASCII arrives byte for byte, before or after its Content-Length", async () => {
  const s = await portal.add({ url: fake.url });
  for (const answer of fileNameAnswers()) {
    fake.raw = answer.bytes;
    assertPassedOn(await settles(socketAnswer(`${s.url}/x`), answer.label), answer);
  }
});

test('a Trailer header is dropped, so an answer that declares one without a chunked body is passed on', async () => {
  const s = await portal.add({ url: fake.url });
  fake.raw = TRAILER['a Trailer on an answer that has no body'];
  const uncaught = await uncaughtDuring(async () => {
    const r = await settles(rawRequest(`${s.url}/x`), 'trailer');
    assert.deepEqual([r.status, r.headers.trailer, r.headers['x-upstream']], [204, undefined, 'leaked']);
  });
  assert.deepEqual(uncaught, []);
});

test('removing a server ends its open requests', async () => {
  const s = await portal.add({ url: fake.url });
  const open = rawRequest(`${s.url}/hold`);
  await waitFor(() => fake.forwarded().length === 1);
  await portal.removeAll();
  assert.equal((await open).status, 503);
  assert.equal((await rawRequest(`${s.url}/echo`)).status, 404);
});

test('a refused upload does not stall the connection it came on', async () => {
  fake.health = { canBeServer: false };
  const s = await portal.add({ url: fake.url }, 'outdated');
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const send = (path, body) => new Promise((resolve, reject) => {
    const req = http.request(portal.baseUrl + path, { agent, method: body ? 'POST' : 'GET' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
  try {
    assert.equal(await send(`${s.path}/x`, Buffer.alloc(4 * 1024 * 1024)), 502);
    assert.equal(await send('/api/health'), 200);
  } finally { agent.destroy(); }
});

test('with a base path on the portal, the mount named to the server and its redirects carry it', async () => {
  const based = await bootPortal({ basePath: '/p/q' });
  try {
    const s = await based.add({ url: fake.url });
    const via = `${based.baseUrl}/p/q${s.path}`;
    assert.equal((await echoed(via)).headers['x-cc-forwarded-base'], `/p/q${s.path}`);
    assert.equal((await answered(via, ['location:/x'], 302)).headers.location, `/p/q${s.path}/x`);
    assert.equal((await rawRequest(via)).headers.location, `/p/q${s.path}/`);
    await based.removeAll();
  } finally { await based.close(); }
});
