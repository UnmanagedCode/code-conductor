// A real second cc in a process of its own (fixtures/otherCc.mjs), and the
// checks that everything a browser uses works under its mount on a portal:
// shared by the one the portal reaches at an address (servers-real-cc.test.mjs)
// and the one that dials in (servers-link-real-cc.test.mjs).

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { api, waitFor } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { CAN_BE_SERVER_MARKER } from '../src/webBuild.ts';
import { listServers } from '../src/servers/store.ts';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const LARGE = randomBytes(5 * 1024 * 1024);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const get = (url) => fetch(url, { redirect: 'manual' });
let projects = 0;
// As it is before a bootServer in this process points the store variables at its own home.
const ENV = { ...process.env };

/** A web build of its own for the second cc; without CAN_BE_SERVER_MARKER in it that cc says it cannot be a server. */
export async function otherDist() {
  const dist = await mkdtemp('cc-other-dist-');
  await fs.mkdir(path.join(dist, 'assets'));
  await fs.writeFile(path.join(dist, 'index.html'), '<!doctype html><title>other cc</title><script src="./assets/app.js"></script>');
  await fs.writeFile(path.join(dist, 'assets', 'app.js'), 'export {};');
  await fs.writeFile(path.join(dist, 'assets', 'large.bin'), LARGE);
  await fs.writeFile(path.join(dist, CAN_BE_SERVER_MARKER), 'x');
  return dist;
}

/**
 * Starts the second cc; `opts` is fixtures/otherCc.mjs's. `stop` ends it in
 * order, `kill` as a crash does. `message(t)` waits for what it sends.
 */
export async function startOtherCc(opts) {
  const child = fork(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'otherCc.mjs'), [JSON.stringify(opts)], { env: ENV });
  const messages = [];
  child.on('message', (m) => messages.push(m));
  const gone = once(child, 'exit');
  const message = (t) => waitFor(() => messages.find(m => m.t === t), { label: `the other cc says ${t}`, timeout: 30_000 });
  const { url } = await Promise.race([message('up'), gone.then(([code]) => { throw new Error(`the other cc exited (${code}) before it was up`); })]);
  return {
    url,
    message,
    running: () => child.exitCode === null && child.signalCode === null,
    /** What its next session plays. */
    scenario: (name) => child.send({ scenario: name }),
    stop: async () => { if (child.connected) child.disconnect(); await gone; },
    kill: async () => { child.kill('SIGKILL'); await gone; },
  };
}

/** A client of a cc's /ws: its frames, and a wait for one. */
export async function client(url, origin) {
  const ws = new WebSocket(url, { origin });
  const frames = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { frames, send: (m) => ws.send(JSON.stringify(m)), next: (pred, label) => waitFor(() => frames.find(pred), { label }), close: () => ws.close() };
}

/** Runs the checks as subtests of `t`: `s` is the server on `portal` (bootPortal's add), `other` the cc itself, `base` the portal's own base path. */
export async function usableUnderItsMount(t, { portal, s, other, base }) {
  const otherUrl = other.url;
  // As the browser sees them.
  const mount = `${base}${s.path}`;
  const url = portal.baseUrl + mount;
  const wsUrl = url.replace('http://', 'ws://');

  await t.test('the page and its asset', async () => {
    const page = await get(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>other cc<\/title>/);
    const asset = await get(`${url}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
  });

  await t.test('a prompt with an attachment, its live output over /ws, and the attachment read back', async () => {
    const project = `demo${++projects}`;
    assert.equal((await api(url, 'POST', '/api/projects', { name: project })).status, 201);
    const { id } = (await api(url, 'POST', '/api/instances', { project })).body;
    assert.ok(id);
    const ws = await client(`${wsUrl}/ws`, portal.baseUrl);
    try {
      ws.send({ t: 'subscribe', id, reqId: 'sub' });
      await ws.next(m => m.t === 'ack' && m.reqId === 'sub', 'the subscription');
      await waitFor(async () => (await api(url, 'GET', '/api/instances')).body.find(i => i.id === id).status === 'idle', { label: 'the session is idle' });
      ws.send({ t: 'prompt', id, text: 'look', attachments: [{ name: 'tiny.png', mediaType: 'image/png', dataBase64: PNG_1PX }], reqId: 'p' });
      await ws.next(m => m.t === 'event' && JSON.stringify(m).includes('world'), 'the live answer');
      const echo = await ws.next(m => m.t === 'event' && m.ev.kind === 'user_echo', 'the echoed prompt');
      const [{ filename }] = echo.ev.attachments;
      const file = await get(`${url}/api/instances/${id}/attachments/${encodeURIComponent(filename)}`);
      assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), PNG_1PX);
    } finally { ws.close(); }
  });

  await t.test('a settings write lands on that cc and not on the portal', async () => {
    const debug = async (b) => (await api(b, 'GET', '/api/settings/spawn')).body.debugByDefault;
    const before = await debug(portal.baseUrl);
    assert.equal((await api(url, 'POST', '/api/settings/spawn/prefs', { debugByDefault: !before })).status, 200);
    assert.deepEqual([await debug(otherUrl), await debug(portal.baseUrl)], [!before, before]);
    await api(url, 'POST', '/api/settings/spawn/prefs', { debugByDefault: before });
  });

  await t.test("a plugin's page, its prefix and its redirect stay under the mount", async () => {
    const page = await get(`${url}/plugins/fake-plugin/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /fake plugin/);
    const seen = await (await get(`${url}/plugins/fake-plugin/request-headers`)).json();
    assert.equal(seen['x-forwarded-prefix'], `${mount}/plugins/fake-plugin`);
    assert.equal((await get(`${url}/plugins/fake-plugin/redirect`)).headers.get('location'), `${mount}/plugins/fake-plugin/somewhere`);
  });

  await t.test("a plugin's bare address redirects under the mount, not to the portal's own /plugins/", async () => {
    const r = await get(`${url}/plugins/fake-plugin?a=1`);
    assert.deepEqual([r.status, r.headers.get('location')], [301, `${mount}/plugins/fake-plugin/?a=1`]);
  });

  await t.test("a plugin's WebSocket echoes for a browser on the portal's page", async () => {
    const ws = new WebSocket(`${wsUrl}/plugins/fake-plugin/ws-echo`, { origin: portal.baseUrl });
    const got = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('through two ccs'));
      ws.on('message', (d) => resolve(d.toString()));
      ws.on('error', reject);
    });
    ws.close();
    assert.equal(got, 'through two ccs');
  });

  await t.test('a large download arrives whole', async () => {
    const r = await get(`${url}/assets/large.bin`);
    assert.equal(hash(Buffer.from(await r.arrayBuffer())), hash(LARGE));
  });

  await t.test('a session that waits on the user shows in its count on the portal', async () => {
    const waiting = () => portal.serverMonitor.row(listServers().find(x => x.id === s.id)).status.waiting;
    const before = waiting();
    const project = `demo${++projects}`;
    other.scenario('scenario-canusetool-question.json');
    try {
      await api(url, 'POST', '/api/projects', { name: project });
      const { id } = (await api(url, 'POST', '/api/instances', { project, mode: 'bypassPermissions' })).body;
      await waitFor(async () => (await api(url, 'GET', '/api/instances')).body.find(i => i.id === id).status === 'idle', { label: 'the session is idle' });
      const ws = await client(`${wsUrl}/ws`, portal.baseUrl);
      try {
        ws.send({ t: 'prompt', id, text: 'ask me', reqId: 'ask' });
        await waitFor(() => waiting() === before + 1, { label: 'the count follows' });
      } finally { ws.close(); }
    } finally { other.scenario('scenario-basic.json'); }
  });
}
