// Two real ccs and a link the second one opens (fixtures/otherCc.mjs): it is as
// usable as a server with an address, and a restart of either of them, also one
// asked for through the link, ends with the two connected again.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { api, makeTmpHome, rmrf, waitFor } from './helpers.mjs';
import { bootPortal, FAST } from './serversRig.mjs';
import { startFront, startNetwork } from './linkRig.mjs';
import { otherDist, startOtherCc, usableUnderItsMount } from './realCcChecks.mjs';

// A real cc on a loaded machine may take its time to answer a check.
const serverTiming = { ...FAST, probeTimeoutMs: 5000 };

let dist, laptop;
before(async () => {
  dist = await otherDist();
  laptop = await startOtherCc({ dist, serverTiming });
});
after(async () => { await laptop.stop(); });

/** What `t` has to undo, newest first. Not an afterEach: that would run after each subtest too. */
function undo(t) {
  const fns = [];
  t.after(async () => { for (const fn of fns.reverse()) await fn(); });
  return (fn) => { fns.push(fn); };
}

/** Lists a server that dials in on the portal, and has `cc` dial it at `url`. */
async function connect(portal, cc, { url = portal.baseUrl, login = null } = {}) {
  const added = await api(portal.baseUrl, 'POST', '/api/servers', { dialsIn: true, name: 'Laptop', letters: 'LA', color: 'teal' });
  assert.equal(added.status, 201);
  const { server: { id }, key } = added.body;
  assert.equal((await api(cc.url, 'PUT', '/api/servers/uplink', { url, key, login })).status, 200);
  await portal.inState(id, 'ok');
  return { id, path: `/servers/${id}`, url: `${portal.baseUrl}/servers/${id}` };
}

const SETUPS = [
  ['with the portal at the root', { base: '' }],
  ['with the portal under /p/q', { base: '/p/q' }],
  ['dialled through a front that asks for a login', { base: '', login: { user: 'me', password: 'pw' } }],
];
for (const [at, { base, login }] of SETUPS) {
  test(`a real cc that dials in is usable under its mount, ${at}`, async (t) => {
    const later = undo(t);
    const portal = await bootPortal({ basePath: base, serverTiming });
    later(() => portal.close());
    let url = portal.baseUrl + base;
    if (login) {
      const front = await startFront({ target: new URL(portal.baseUrl).port, login: `${login.user}:${login.password}` });
      later(() => front.close());
      url = front.url;
    }
    const s = await connect(portal, laptop, { url, login });
    await usableUnderItsMount(t, { portal, s, other: laptop, base });

    await t.test('once it disconnects, its address says that it is not connected', async () => {
      assert.equal((await api(laptop.url, 'DELETE', '/api/servers/uplink')).status, 200);
      await portal.inState(s.id, 'unreachable');
      const r = await fetch(`${portal.baseUrl}${base}${s.path}/api/health`);
      assert.equal(r.status, 503);
      assert.match((await r.json()).error, /not connected/);
    });
    await portal.removeAll();
  });
}

test('an upgrade to a plugin without WebSockets gets its plain answer, and leaves no stream and no connection open', async (t) => {
  const later = undo(t);
  const portal = await bootPortal({ serverTiming });
  later(() => portal.close());
  const s = await connect(portal, laptop);
  const { target } = portal.serverLinks.get(s.id);
  const streams = [];
  const { dial } = target;
  target.dial = () => { const stream = dial(); streams.push(stream); return stream; };
  const upgrade = http.request(`${s.url}/plugins/plain-plugin/live`, {
    agent: false, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==' },
  });
  upgrade.end();
  const [res] = await once(upgrade, 'response');
  const asked = [...streams];
  let body = '';
  for await (const chunk of res) body += chunk;
  assert.deepEqual([res.statusCode, body], [200, 'plain']);
  assert.ok(asked.length > 0, 'fixture check: it went over the link');
  await waitFor(() => asked.every(stream => stream.destroyed), { label: 'its stream is closed' });
  await laptop.message('closed /plugins/plain-plugin/live');
  assert.equal((await api(laptop.url, 'DELETE', '/api/servers/uplink')).status, 200);
});

const health = async (base) => (await api(base, 'GET', '/api/health')).body;

test('a portal that restarts is connected to again, with the same list and key', async (t) => {
  const later = undo(t);
  const home = await makeTmpHome();
  later(() => rmrf(home));
  let portal = await bootPortal({ home, keepHome: true, serverTiming });
  later(() => portal.close());
  const network = await startNetwork({ target: new URL(portal.baseUrl).port });
  later(() => network.close());
  const s = await connect(portal, laptop, { url: network.url });
  await portal.close();
  portal = await bootPortal({ home, keepHome: true, serverTiming });
  network.target = new URL(portal.baseUrl).port;
  await portal.inState(s.id, 'ok');
  assert.equal((await health(`${portal.baseUrl}${s.path}`)).bootId, (await health(laptop.url)).bootId);
  await api(laptop.url, 'DELETE', '/api/servers/uplink');
});

test('a cc that dies and starts again connects by itself', async (t) => {
  const later = undo(t);
  const home = await makeTmpHome();
  later(() => rmrf(home));
  const portal = await bootPortal({ serverTiming });
  later(() => portal.close());
  const first = await startOtherCc({ dist, home, serverTiming });
  later(() => first.stop());
  const s = await connect(portal, first);
  const { bootId } = await health(s.url);
  await first.kill();
  await portal.inState(s.id, 'unreachable');
  const second = await startOtherCc({ dist, home, serverTiming });
  later(() => second.stop());
  await portal.inState(s.id, 'ok');
  assert.notEqual((await health(s.url)).bootId, bootId);
});

test('a restart asked for through the link delivers its last line, and the replacement connects while the old process still runs', async (t) => {
  const later = undo(t);
  const home = await makeTmpHome();
  later(() => rmrf(home));
  const portal = await bootPortal({ serverTiming });
  later(() => portal.close());
  const old = await startOtherCc({ dist, home, serverTiming });
  later(() => old.stop());
  const s = await connect(portal, old);
  const { bootId } = await health(s.url);
  const r = await fetch(`${s.url}/api/admin/restart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const lines = (await r.text()).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.at(-1), { type: 'result', ok: true });
  await old.message('down');
  const replacement = await startOtherCc({ dist, home, serverTiming });
  later(() => replacement.stop());
  await portal.inState(s.id, 'ok');
  assert.equal((await health(s.url)).pid, (await health(replacement.url)).pid);
  assert.notEqual((await health(s.url)).bootId, bootId);
  assert.ok(old.running(), 'fixture check: the old process is still there');
});
