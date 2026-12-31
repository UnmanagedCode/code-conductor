// The web UI's routes: the React UI (web/) at /, /pluginBridge.js for plugin
// pages, and nothing of the old UI. No Vite build
// runs here — the real server never builds under createServer, it is booted on
// an empty dist dir, and every dist-state check runs against a fixture dist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import nodeFs from 'node:fs';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import express from 'express';
import { bootServer } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rawRequest } from './rawRequest.mjs';
import { webHandler, WEB_DIST, CAN_BE_SERVER_MARKER } from '../src/webBuild.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const get = (url) => fetch(url, { redirect: 'manual' });

test('the real server, booted with no build', async (t) => {
  const distDir = await mkdtemp('cc-web-routes-nodist-');
  const { baseUrl, close } = await bootServer({ webDistDir: distDir });
  try {
    await t.test("/ is the web UI's mount: with no build it answers the building page", async () => {
      const r = await get(baseUrl + '/');
      assert.equal(r.status, 503);
      assert.match(r.headers.get('content-type') ?? '', /text\/html/);
      const html = await r.text();
      assert.match(html, /http-equiv="refresh"/);
      assert.doesNotMatch(html, /\/app\.js/);
    });

    await t.test('the old UI is gone: /legacy, /legacy/, /app.js, /styles.css and /planApproval.ts answer 404', async () => {
      for (const p of ['/legacy', '/legacy/', '/app.js', '/styles.css', '/planApproval.ts']) {
        const r = await get(baseUrl + p);
        assert.equal(r.status, 404, p);
      }
    });

    await t.test('/api is not shadowed by the UI mount', async () => {
      const r = await get(baseUrl + '/api/health');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /application\/json/);
      assert.equal((await r.json()).app, 'code-conductor');
    });

    await t.test('/pluginBridge.js is served at the root as JavaScript for plugin pages, with no build', async () => {
      const r = await get(baseUrl + '/pluginBridge.js');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /javascript/);
      assert.equal(await r.text(), await fs.readFile(path.join(__dirname, '..', 'web', 'src', 'features', 'views', 'pluginBridge.js'), 'utf8'));
    });
  } finally { await close(); }
});

// Invariant: `canBeServer` states what the SERVED build can do, so it is read from that build on every request
// and is true only while the build holds the marker.
test('GET /api/health says canBeServer: true only while the served build holds the marker, following a build swapped in while the server runs', async () => {
  const parent = await mkdtemp('cc-web-routes-marker-');
  const distDir = path.join(parent, 'dist');
  const build = async (files) => {
    const next = path.join(parent, 'next');
    await fs.mkdir(next);
    for (const name of files) await fs.writeFile(path.join(next, name), 'x');
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.rename(next, distDir);
  };
  const { baseUrl, close } = await bootServer({ webDistDir: distDir });
  const canBeServer = async () => (await (await get(baseUrl + '/api/health')).json()).canBeServer;
  try {
    assert.equal(await canBeServer(), false, 'no build at all');
    await build(['index.html']);
    assert.equal(await canBeServer(), false, 'a build from before the marker');
    await build(['index.html', CAN_BE_SERVER_MARKER]);
    assert.equal(await canBeServer(), true, 'the new build, same process');
    await build(['index.html']);
    assert.equal(await canBeServer(), false, 'back on an older build');
  } finally { await close(); }
});

test('the marker is a file of web/public, which Vite copies into every build', async () => {
  assert.ok((await fs.readdir(path.join(__dirname, '..', 'web', 'public'))).includes(CAN_BE_SERVER_MARKER));
});

test("webHandler() with no distDir serves the repo's web/dist", (t) => {
  // Invariant: the no-argument handler server.ts mounts serves WEB_DIST, and WEB_DIST is this checkout's web/dist.
  assert.equal(WEB_DIST, path.resolve(__dirname, '..', 'web', 'dist'));
  const roots = [];
  const real = express.static;
  t.mock.method(express, 'static', (root, ...rest) => { roots.push(root); return real(root, ...rest); });
  webHandler();
  assert.deepEqual(roots, [WEB_DIST]);
});

async function fixtureApp({ distDir, getState }) {
  const app = express();
  app.use(webHandler({ distDir, getState }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('webHandler: the built UI, or the building / failed page while there is none', async (t) => {
  await t.test('ready: / serves the dist index and its assets', async () => {
    const distDir = await mkdtemp('cc-web-routes-ready-');
    await fs.mkdir(path.join(distDir, 'assets'));
    await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><p>fixture-index</p>');
    await fs.writeFile(path.join(distDir, 'assets', 'a.js'), 'export const a = 1;');
    const { baseUrl, close } = await fixtureApp({ distDir, getState: () => ({ phase: 'ready', error: null }) });
    try {
      const r = await get(baseUrl + '/');
      assert.equal(r.status, 200);
      assert.match(await r.text(), /fixture-index/);
      const a = await get(baseUrl + '/assets/a.js');
      assert.equal(a.status, 200);
      assert.match(a.headers.get('content-type') ?? '', /javascript/);
    } finally { await close(); }
  });

  await t.test('building: / is a 503 self-refreshing page', async () => {
    const distDir = await mkdtemp('cc-web-routes-building-');
    const { baseUrl, close } = await fixtureApp({ distDir, getState: () => ({ phase: 'building', error: null }) });
    try {
      const r = await get(baseUrl + '/');
      assert.equal(r.status, 503);
      assert.match(r.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await r.text(), /http-equiv="refresh"/);
    } finally { await close(); }
  });

  await t.test('failed: / is a 503 naming the error', async () => {
    const distDir = await mkdtemp('cc-web-routes-failed-');
    const { baseUrl, close } = await fixtureApp({ distDir, getState: () => ({ phase: 'failed', error: 'boom' }) });
    try {
      const r = await get(baseUrl + '/');
      assert.equal(r.status, 503);
      assert.match(r.headers.get('content-type') ?? '', /text\/plain/);
      assert.match(await r.text(), /boom/);
    } finally { await close(); }
  });
});

const ASSET = 'export const a = 1;\n'.repeat(50);
const IMMUTABLE = 'private, max-age=31536000, immutable';
const DECODE = { br: brotliDecompressSync, gzip: gunzipSync, identity: (b) => b };

async function builtDist() {
  const distDir = await mkdtemp('cc-web-routes-assets-');
  const assets = path.join(distDir, 'assets');
  await fs.mkdir(assets);
  await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><p>first</p>');
  await fs.writeFile(path.join(distDir, 'sw.js'), '// sw');
  for (const name of ['a-AAAAAAAA.js', 'b-BBBBBBBB.css']) await fs.writeFile(path.join(assets, name), ASSET);
  await fs.writeFile(path.join(assets, 'a-AAAAAAAA.js.br'), brotliCompressSync(ASSET));
  await fs.writeFile(path.join(assets, 'a-AAAAAAAA.js.gz'), gzipSync(ASSET));
  return { distDir, assets };
}

test('webHandler: precompressed assets and cache headers', async (t) => {
  const { distDir, assets } = await builtDist();
  const { baseUrl, close } = await fixtureApp({ distDir, getState: () => ({ phase: 'ready', error: null }) });
  const req = (p, headers) => rawRequest(baseUrl + p, { headers });
  const asset = '/assets/a-AAAAAAAA.js';
  try {
    await t.test('br, then gzip, then plain, by Accept-Encoding: the same bytes and type', async () => {
      const cases = [['gzip, deflate, br', 'br'], ['gzip, deflate', 'gzip'], ['br;q=0, gzip', 'gzip'], ['identity', 'identity'], [undefined, 'identity']];
      for (const [accept, encoding] of cases) {
        const r = await req(asset, accept ? { 'accept-encoding': accept } : {});
        assert.equal(r.status, 200, String(accept));
        assert.equal(r.headers['content-encoding'] ?? 'identity', encoding, String(accept));
        assert.equal(DECODE[encoding](r.body).toString(), ASSET, String(accept));
        assert.match(r.headers['content-type'], /javascript/);
        assert.equal(r.headers['cache-control'], IMMUTABLE);
        assert.equal(r.headers.vary, 'Accept-Encoding');
      }
    });

    await t.test('an asset with no precompressed file is served plain', async () => {
      const r = await req('/assets/b-BBBBBBBB.css', { 'accept-encoding': 'gzip, br' });
      assert.equal(r.headers['content-encoding'], undefined);
      assert.match(r.headers['content-type'], /text\/css/);
      assert.equal(r.body.toString(), ASSET);
    });

    await t.test('a Range request gets a 206 of the plain file', async () => {
      const r = await req(asset, { 'accept-encoding': 'br', range: 'bytes=0-5' });
      assert.equal(r.status, 206);
      assert.equal(r.headers['content-encoding'], undefined);
      assert.equal(r.body.toString(), ASSET.slice(0, 6));
    });

    await t.test('each encoding revalidates to a 304 against its own ETag', async () => {
      const etags = [];
      for (const accept of ['br', 'gzip', 'identity']) {
        const headers = { 'accept-encoding': accept };
        const { headers: { etag } } = await req(asset, headers);
        etags.push(etag);
        assert.equal((await req(asset, { ...headers, 'if-none-match': etag })).status, 304, accept);
      }
      assert.equal(new Set(etags).size, etags.length);
    });

    await t.test('the page, sw.js and a missing asset are not immutable', async () => {
      for (const p of ['/', '/sw.js']) assert.equal((await req(p)).headers['cache-control'], 'public, max-age=0', p);
      const missing = await req('/assets/gone-CCCCCCCC.js', { 'accept-encoding': 'br' });
      assert.equal(missing.status, 404);
      assert.notEqual(missing.headers['cache-control'], IMMUTABLE);
    });

    await t.test('a send that fails after the file is found carries no asset caching or encoding', async (t) => {
      const real = nodeFs.createReadStream;
      // `send` opens through this: a file gone since its stat, and one that cannot be read (as root too).
      const openAs = (other) => t.mock.method(nodeFs, 'createReadStream', (_file, options) => real(other, options));
      const cases = [
        ['vanished', 404, {}, () => openAs(path.join(distDir, 'nowhere'))],
        ['unreadable', 500, {}, () => openAs(distDir)],
        ['unmet precondition', 412, { 'if-match': '"other"' }],
        ['unsatisfiable range', 416, { range: 'bytes=999999-' }],
      ];
      for (const [name, status, headers, arrange] of cases) {
        const mock = arrange?.();
        const r = await req(asset, { 'accept-encoding': 'br', ...headers });
        mock?.mock.restore();
        assert.equal(r.status, status, name);
        for (const h of ['cache-control', 'etag', 'last-modified', 'vary', 'content-encoding']) assert.equal(r.headers[h], undefined, `${name}: ${h}`);
        assert.match(r.body.toString(), /<!DOCTYPE html>/, name);
      }
    });

    await t.test('after a new build a conditional GET of / gets the new page, and a removed asset is a plain 404', async () => {
      const { headers: { etag } } = await req('/');
      await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><p>second build</p>');
      for (const suffix of ['', '.br', '.gz']) await fs.rm(path.join(assets, `a-AAAAAAAA.js${suffix}`));
      const page = await req('/', { 'if-none-match': etag });
      assert.equal(page.status, 200);
      assert.match(page.body.toString(), /second build/);
      const gone = await req(asset, { 'accept-encoding': 'gzip, br' });
      assert.equal(gone.status, 404);
      assert.equal(gone.headers['content-encoding'], undefined);
      assert.equal(gone.headers['cache-control'], undefined);
    });
  } finally { await close(); }
});
