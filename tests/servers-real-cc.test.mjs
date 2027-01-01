// Forwarding against a REAL second cc (fixtures/otherCc.mjs), which has no
// CC_BASE_PATH: everything a browser uses works under /servers/<id>/, with the portal
// at the root and with the portal itself under a base path.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { api, waitFor } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { CAN_BE_SERVER_MARKER } from '../src/webBuild.ts';
import { bootPortal, FAST } from './serversRig.mjs';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
// A real cc on a loaded machine may take its time to answer a check.
const timing = { ...FAST, probeTimeoutMs: 5000 };
const get = (url) => fetch(url, { redirect: 'manual' });

let other, otherUrl, dist;
before(async () => {
  dist = await mkdtemp('cc-other-dist-');
  await fs.mkdir(path.join(dist, 'assets'));
  await fs.writeFile(path.join(dist, 'index.html'), '<!doctype html><title>other cc</title><script src="./assets/app.js"></script>');
  await fs.writeFile(path.join(dist, 'assets', 'app.js'), 'export {};');
  await fs.writeFile(path.join(dist, CAN_BE_SERVER_MARKER), 'x');
  other = fork(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'otherCc.mjs'), [dist]);
  otherUrl = await new Promise((resolve, reject) => {
    other.once('message', (m) => resolve(m.url));
    other.once('exit', (code) => reject(new Error(`the other cc exited (${code}) before it was up`)));
  });
});
after(async () => {
  const gone = new Promise((resolve) => other.once('exit', resolve));
  other.disconnect();
  await gone;
});

/** A client of a cc's /ws: its frames, and a wait for one. */
async function client(url, origin) {
  const ws = new WebSocket(url, { origin });
  const frames = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { frames, send: (m) => ws.send(JSON.stringify(m)), next: (pred, label) => waitFor(() => frames.find(pred), { label }), close: () => ws.close() };
}

for (const base of ['', '/p/q']) {
  const at = base ? `with the portal under ${base}` : 'with the portal at the root';
  test(`a real cc is usable under its mount, ${at}`, async (t) => {
    const portal = await bootPortal({ basePath: base, serverTiming: timing });
    try {
      const s = await portal.add({ url: otherUrl });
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
        const project = `demo${base.length}`;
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
      await portal.removeAll();
    } finally { await portal.close(); }
  });
}

test('the same cc on a build without the marker is outdated and not forwarded, and is again once the marker is back', async () => {
  const portal = await bootPortal({ serverTiming: timing });
  const marker = path.join(dist, CAN_BE_SERVER_MARKER);
  try {
    const s = await portal.add({ url: otherUrl });
    await fs.rm(marker);
    await portal.inState(s.id, 'outdated');
    const r = await get(`${s.url}/`);
    assert.deepEqual([r.status, (await r.json()).code], [502, 'SERVER_OUTDATED']);
    await fs.writeFile(marker, 'x');
    await portal.inState(s.id, 'ok');
    assert.equal((await get(`${s.url}/`)).status, 200);
    await portal.removeAll();
  } finally { await portal.close(); }
});
