// The per-server check loop (src/servers/monitor.ts): when a result takes
// effect, what it cuts, and when the next check runs. Checks are answered by
// the test and timers are mocked, except where a real server is named.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshProjectsRoot, rmrf, waitFor } from './helpers.mjs';
import { createServerMonitor } from '../src/servers/monitor.ts';
import { SERVER_TIMING, SERVER_POLL_MS, SERVER_RETRY_MS } from '../src/servers/timing.ts';
import { addDialInServer, addServer, updateServer, removeServer, listServers, _resetServersCacheForTest } from '../src/servers/store.ts';
import { stripCounts } from '../shared/needsYou.ts';
import { deriveConductors } from '../shared/conductors.ts';
import { startFakeOtherCc, instanceRow } from './fakeOtherCc.mjs';

let home, monitor;
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetServersCacheForTest(); });
afterEach(async () => { monitor?.stop(); monitor = null; _resetServersCacheForTest(); await rmrf(home); });

const OK = { state: 'ok', waiting: 0, detail: null, timedOut: false };
const TIMEOUT = { state: 'unreachable', waiting: null, detail: 'no answer in 5 s', timedOut: true };
const REFUSED = { state: 'unreachable', waiting: null, detail: 'connect ECONNREFUSED', timedOut: false };
const silent = { log() {} };
let n = 0;
const add = (over = {}) => addServer({ name: 'Studio', letters: 'ST', color: 'teal', url: `http://host${++n}:8787`, ...over });
/** Lets every pending promise reaction run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A monitor whose checks the test answers: `answer(result, url?)` settles the oldest open one.
function rig(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const r = {
    checks: 0,
    hints: 0,
    logs: [],
    pending,
    async answer(result, url) {
      const i = pending.findIndex(p => url === undefined || p.url === url);
      assert.ok(i >= 0, 'a check is running');
      pending.splice(i, 1)[0].resolve(result);
      await flush();
    },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
  };
  // The open links by server id, and what the monitor did to them.
  const open = new Map();
  const changed = [];
  r.terminated = [];
  r.link = (id) => {
    const link = { target: { url: 'http://localhost', login: null, dial: () => { throw new Error('not dialled here'); } }, terminate: () => { r.terminated.push(link); r.unlink(id); } };
    open.set(id, link);
    for (const fn of changed) fn();
    return link;
  };
  r.unlink = (id) => { open.delete(id); for (const fn of changed) fn(); };
  monitor = createServerMonitor({
    log: { log: (line) => r.logs.push(line) },
    links: { get: (id) => open.get(id) ?? null, onChange: (fn) => changed.push(fn) },
    check: (target) => { r.checks++; return new Promise((resolve) => { pending.push({ url: target.url, target, resolve }); }); },
  });
  monitor.onStatus(() => { r.hints++; });
  return r;
}
const statusOf = (id) => monitor.row(listServers().find(s => s.id === id)).status;
const route = async (id) => (await monitor.admit(id)).route;

test('an empty list arms no timer and checks nothing, and a server added later is checked at once', async (t) => {
  const r = rig(t);
  const armed = t.mock.method(globalThis, 'setTimeout');
  monitor.start();
  assert.equal(armed.mock.callCount(), 0);
  assert.equal(r.checks, 0);
  await add();
  assert.equal(r.checks, 1);
});

test('a server is checking until its first result', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  assert.deepEqual(statusOf(s.id), { state: 'checking', waiting: null, detail: null });
  await r.answer({ ...OK, waiting: 2 });
  assert.deepEqual(statusOf(s.id), { state: 'ok', waiting: 2, detail: null });
});

test('the next check comes SERVER_POLL_MS after an ok one ends, and SERVER_RETRY_MS after any other', async (t) => {
  const r = rig(t);
  await add();
  monitor.start();
  await r.answer(OK);
  await r.tick(SERVER_POLL_MS - 1);
  assert.equal(r.checks, 1);
  await r.tick(1);
  assert.equal(r.checks, 2);
  await r.answer(REFUSED);
  await r.tick(SERVER_RETRY_MS - 1);
  assert.equal(r.checks, 2);
  await r.tick(1);
  assert.equal(r.checks, 3);
});

test("a server whose check hangs does not delay another's", async (t) => {
  const r = rig(t);
  const slow = await add();
  const quick = await add();
  monitor.start();
  await r.answer(OK, quick.url);
  await r.tick(SERVER_POLL_MS);
  await r.answer({ ...OK, waiting: 1 }, quick.url);
  assert.equal(statusOf(quick.id).waiting, 1);
  assert.equal(statusOf(slow.id).state, 'checking');
});

test('one timeout changes no state, cuts nothing and hints nothing; the second in a row cuts', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer({ ...OK, waiting: 3 });
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  const hints = r.hints;
  await r.tick(SERVER_POLL_MS);
  await r.answer(TIMEOUT);
  assert.deepEqual(statusOf(s.id), { state: 'ok', waiting: 3, detail: null });
  assert.equal(cut, 0);
  assert.equal(r.hints, hints);
  assert.ok(await route(s.id), 'still forwarded to');
  await r.tick(SERVER_RETRY_MS);
  await r.answer(TIMEOUT);
  assert.equal(statusOf(s.id).state, 'unreachable');
  assert.equal(cut, 1);
  assert.equal((await monitor.admit(s.id)).refused.state, 'unreachable');
});

test('an answer between two timeouts resets the count: the timeout after it cuts nothing, and a second one in a row does', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  await r.tick(SERVER_POLL_MS);
  await r.answer(TIMEOUT);
  await r.tick(SERVER_RETRY_MS);
  await r.answer(OK);
  await r.tick(SERVER_POLL_MS);
  await r.answer(TIMEOUT);
  assert.deepEqual([statusOf(s.id).state, cut], ['ok', 0], 'the first timeout after the answer');
  await r.tick(SERVER_RETRY_MS);
  await r.answer(TIMEOUT);
  assert.deepEqual([statusOf(s.id).state, cut], ['unreachable', 1], 'the second in a row');
});

test('a definite failure or a refusing answer acts on the first check', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  for (const result of [REFUSED, { ...REFUSED, detail: 'HTTP 502' }, { ...OK, state: 'outdated' }, { ...OK, state: 'login_refused' }]) {
    await r.answer(OK);
    let cut = 0;
    (await route(s.id)).track(() => { cut++; });
    await r.tick(SERVER_POLL_MS);
    await r.answer(result);
    assert.equal(statusOf(s.id).state, result.state);
    assert.equal(cut, 1, result.detail ?? result.state);
    await r.tick(SERVER_RETRY_MS);
  }
});

test('a failed forwarded request brings the next check forward, but not after a first timeout and not beside a running one', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer(OK);
  const { failed } = await route(s.id);
  failed();
  assert.equal(r.checks, 2, 'checked at once');
  failed();
  assert.equal(r.checks, 2, 'one is running already');
  await r.answer(TIMEOUT);
  failed();
  await r.tick(SERVER_RETRY_MS - 1);
  assert.equal(r.checks, 2, 'the wait after a first timeout is not shortened');
  await r.tick(1);
  assert.equal(r.checks, 3);
});

test('an outdated server turns ok by itself once it says so', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer({ ...OK, waiting: null, state: 'outdated', detail: 'old' });
  assert.equal((await monitor.admit(s.id)).refused.state, 'outdated');
  await r.tick(SERVER_RETRY_MS);
  await r.answer(OK);
  assert.ok(await route(s.id));
});

test('a hint is sent only when state, waiting or detail changed, and a log line only when the state did', async (t) => {
  const r = rig(t);
  await add();
  monitor.start();
  const step = async (result, hints, logs) => {
    await r.answer(result);
    assert.deepEqual([r.hints, r.logs.length], [hints, logs], JSON.stringify(result));
    await r.tick(SERVER_POLL_MS);
  };
  await step(OK, 1, 1);
  await step(OK, 1, 1);
  await step({ ...OK, waiting: 1 }, 2, 1);
  await step(REFUSED, 3, 2);
  await step({ ...REFUSED, detail: 'HTTP 502' }, 4, 2);
  await step({ ...REFUSED, detail: 'HTTP 502' }, 4, 2);
});

test('a request for a server with no result yet waits for its first check, so an outdated one is never forwarded', async (t) => {
  const r = rig(t);
  const a = await add();
  const b = await add();
  monitor.start();
  let settled = 0;
  const first = monitor.admit(a.id).finally(() => { settled++; });
  const second = monitor.admit(b.id).finally(() => { settled++; });
  await flush();
  assert.equal(settled, 0);
  await r.answer({ ...OK, state: 'outdated' }, a.url);
  await r.answer(OK, b.url);
  assert.equal((await first).refused.state, 'outdated');
  assert.ok((await second).route);
});

test('removing a server ends its checks and cuts its traffic, and it is then unknown', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  await removeServer(s.id);
  assert.equal(cut, 1);
  await r.tick(SERVER_POLL_MS * 3);
  assert.equal(r.checks, 1);
  assert.equal(await monitor.admit(s.id), null);
});

test('removing a server ends a request still waiting for its first check, as one for an unknown server', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  let answer = 'waiting';
  void monitor.admit(s.id).then((a) => { answer = a; });
  await flush();
  assert.equal(answer, 'waiting', 'no result yet');
  await removeServer(s.id);
  await flush();
  assert.equal(answer, null, 'ended by the removal, with the check still unanswered');
  assert.equal(r.pending.length, 1);
});

test('an edited address or login cuts the traffic and starts over; a check of the old one reports nothing', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  for (const patch of [{ url: 'http://moved:1' }, { login: { user: 'u', password: 'p' } }]) {
    await r.answer(OK);
    let cut = 0;
    (await route(s.id)).track(() => { cut++; });
    await r.tick(SERVER_POLL_MS);
    const stale = r.pending.splice(0, 1)[0];
    await updateServer(s.id, patch);
    assert.equal(cut, 1);
    assert.equal(statusOf(s.id).state, 'checking');
    stale.resolve(REFUSED);
    await flush();
    assert.equal(statusOf(s.id).state, 'checking', 'the old check is ignored');
  }
});

// Invariant: a check outlived by its server's address, or by the server, has no effect at all. Each result would
// otherwise show in its own way: a log line, a hint, or only a further check.
test('a check still under way when its server is edited or removed logs nothing, hints nothing and arms no further check', async (t) => {
  const r = rig(t);
  monitor.start();
  const outlived = {
    'edited address': (s) => updateServer(s.id, { url: `http://moved${++n}:1` }),
    'edited login': (s) => updateServer(s.id, { login: { user: 'u', password: 'p' } }),
    removed: (s) => removeServer(s.id),
  };
  for (const [how, change] of Object.entries(outlived)) {
    for (const late of [REFUSED, { ...OK, waiting: 5 }, TIMEOUT]) {
      const label = `${how}, then ${late.detail ?? late.state}`;
      const s = await add();
      await r.answer(OK, s.url);
      await r.tick(SERVER_POLL_MS);
      const [stale] = r.pending.splice(0);
      assert.equal(stale?.url, s.url, `${label}: its check is under way`);
      await change(s);
      // An edited server's new check stays unanswered, so nothing below comes from it.
      const before = [r.logs.length, r.hints, r.checks];
      stale.resolve(late);
      await flush();
      await r.tick(SERVER_POLL_MS * 3);
      assert.deepEqual([r.logs.length, r.hints, r.checks], before, label);
      if (how !== 'removed') await removeServer(s.id);
      r.pending.length = 0;
    }
  }
});

test('a renamed or reordered server keeps its state and its traffic', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  await updateServer(s.id, { name: 'Other' });
  assert.deepEqual([cut, statusOf(s.id).state, r.checks], [0, 'ok', 1]);
});

test('released traffic is not cut', async (t) => {
  const r = rig(t);
  const s = await add();
  monitor.start();
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; })();
  await removeServer(s.id);
  assert.equal(cut, 0);
});

test('stop ends every check, and a monitor that is not running refuses to forward', async (t) => {
  const r = rig(t);
  const s = await add();
  assert.equal((await monitor.admit(s.id)).refused.state, 'unreachable', 'before start');
  monitor.start();
  await r.answer(OK);
  monitor.stop();
  await r.tick(SERVER_POLL_MS * 3);
  assert.equal(r.checks, 1);
  assert.equal((await monitor.admit(s.id)).refused.state, 'unreachable');
  assert.equal(await monitor.admit('s_00000000'), null);
});

test("against a real server: the count equals the sidebar's own derivation, workers excluded and a parked waiting conductor included", async () => {
  const fake = await startFakeOtherCc();
  try {
    const instances = [
      // Parked in the other cc's own topics: that hides it from its strip only while it is not waiting.
      instanceRow({ project: '.conduct', awaitingUser: 'question' }),
      instanceRow({ awaitingUser: 'plan' }),
      instanceRow({ conducted: true, awaitingUser: 'question' }),
      instanceRow(),
    ];
    fake.instances = instances;
    const topics = { topics: [], members: { [instances[0].sessionId]: { topic: null, parked: true } } };
    const own = stripCounts({ conductors: deriveConductors({ instances }).live, instances, topics }).all.waiting;
    const s = await add({ url: fake.url });
    monitor = createServerMonitor({ log: silent });
    monitor.start();
    await waitFor(() => statusOf(s.id).state === 'ok');
    assert.equal(statusOf(s.id).waiting, own);
    assert.equal(own, 2);
  } finally { await fake.close(); }
});

test('against a real server: a hanging one is cut after its second timed-out check, and forwarded to again once it answers', async () => {
  const fake = await startFakeOtherCc();
  try {
    const s = await add({ url: fake.url });
    monitor = createServerMonitor({ log: silent, timing: { ...SERVER_TIMING, pollMs: 20, retryMs: 20, probeTimeoutMs: 300 } });
    monitor.start();
    let cut = 0;
    (await route(s.id)).track(() => { cut++; });
    fake.hang = true;
    await waitFor(() => statusOf(s.id).state === 'unreachable');
    assert.equal(cut, 1);
    fake.hang = false;
    await waitFor(() => statusOf(s.id).state === 'ok');
    assert.ok(await route(s.id));
  } finally { await fake.close(); }
});

const dialIn = async () => (await addDialInServer({ name: 'Laptop', letters: 'LA', color: 'teal' })).server;
const AWAY = { state: 'unreachable', waiting: null, detail: 'it is not connected' };

test('a server that dials in and has no link is unreachable at once: no check, no timer, and a request for it does not wait', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  const armed = t.mock.method(globalThis, 'setTimeout');
  monitor.start();
  assert.deepEqual(statusOf(s.id), AWAY);
  assert.deepEqual((await monitor.admit(s.id)).refused, { name: 'Laptop', state: 'unreachable', detail: 'it is not connected' });
  assert.deepEqual(await monitor.probe(s), { state: 'unreachable', detail: 'it is not connected', timedOut: false });
  assert.deepEqual([r.checks, armed.mock.callCount(), r.hints, r.logs.length], [0, 0, 0, 0]);
});

test('its link is checked at once, over the link, and a request waits for that check; then it is polled as any server', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  monitor.start();
  const link = r.link(s.id);
  assert.equal(statusOf(s.id).state, 'checking');
  assert.equal(r.pending[0].target, link.target);
  assert.deepEqual([r.hints, r.logs.length], [1, 1], 'the change is told');
  let admitted = null;
  void monitor.admit(s.id).then((a) => { admitted = a; });
  await flush();
  assert.equal(admitted, null);
  await r.answer({ ...OK, waiting: 2 });
  assert.equal(admitted.route.address, link.target);
  assert.deepEqual(statusOf(s.id), { state: 'ok', waiting: 2, detail: null });
  await r.tick(SERVER_POLL_MS);
  assert.equal(r.checks, 2);
});

test('a link that ends cuts its traffic at once, and its check still under way reports nothing', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  monitor.start();
  r.link(s.id);
  await r.answer(OK);
  let cut = 0;
  const first = await route(s.id);
  first.track(() => { cut++; });
  await r.tick(SERVER_POLL_MS);
  const [stale] = r.pending.splice(0);
  r.unlink(s.id);
  assert.deepEqual([cut, statusOf(s.id)], [1, AWAY]);
  const before = [r.logs.length, r.hints, r.checks];
  stale.resolve(OK);
  first.failed();
  await flush();
  await r.tick(SERVER_POLL_MS * 3);
  assert.deepEqual([r.logs.length, r.hints, r.checks], before);
  assert.deepEqual(statusOf(s.id), AWAY);
});

test('another link in place of the first cuts the traffic of the first and is checked anew', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  monitor.start();
  r.link(s.id);
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  const second = r.link(s.id);
  assert.deepEqual([cut, statusOf(s.id).state, r.pending[0].target], [1, 'checking', second.target]);
});

test('two timed-out checks in a row end the link itself; one, or a definite failure, does not', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  monitor.start();
  const link = r.link(s.id);
  await r.answer(TIMEOUT);
  await r.tick(SERVER_RETRY_MS);
  await r.answer(REFUSED);
  assert.deepEqual([statusOf(s.id).state, r.terminated], ['unreachable', []]);
  await r.tick(SERVER_RETRY_MS);
  await r.answer(OK);
  await r.tick(SERVER_POLL_MS);
  await r.answer(TIMEOUT);
  assert.deepEqual([statusOf(s.id).state, r.terminated], ['ok', []]);
  await r.tick(SERVER_RETRY_MS);
  await r.answer(TIMEOUT);
  assert.deepEqual([statusOf(s.id), r.terminated], [AWAY, [link]]);
});

test('renaming or moving a server that dials in leaves its link and its traffic alone', async (t) => {
  const r = rig(t);
  const s = await dialIn();
  monitor.start();
  r.link(s.id);
  await r.answer(OK);
  let cut = 0;
  (await route(s.id)).track(() => { cut++; });
  await updateServer(s.id, { name: 'Other' });
  assert.deepEqual([cut, statusOf(s.id).state, r.checks], [0, 'ok', 1]);
});
