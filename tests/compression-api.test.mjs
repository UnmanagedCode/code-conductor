// What `/api` gzips (src/compression.ts): large text bodies given to
// `res.send` / `res.json`, and nothing that streams.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { bootServer, api, waitFor } from './helpers.mjs';
import { rawRequest } from './rawRequest.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { attachmentsDir } from '../src/worktrees.ts';
import { COMPRESS_MIN_BYTES, compressApiBodies } from '../src/compression.ts';

const BIG = 'x'.repeat(COMPRESS_MIN_BYTES * 2);

describe('compressApiBodies', () => {
  let server, base;
  const sentAfterJson = [];
  let releaseStream;
  before(async () => {
    const app = express();
    app.use(compressApiBodies());
    app.get('/big', (_req, res) => { res.status(201).json({ big: BIG }); sentAfterJson.push(res.headersSent); });
    app.get('/small', (_req, res) => res.json({ small: true }));
    app.get('/stream', async (_req, res) => {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.write(`${JSON.stringify({ line: BIG })}\n`);
      await new Promise((resolve) => { releaseStream = resolve; });
      res.end('{"done":true}\n');
    });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const gzipClient = { 'accept-encoding': 'gzip' };

  test('a large JSON answer to a gzip client decodes to the same body, status and content type', async () => {
    const plain = await rawRequest(`${base}/big`);
    const r = await rawRequest(`${base}/big`, { headers: gzipClient });
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.equal(r.headers.vary, 'Accept-Encoding');
    assert.equal(r.status, plain.status);
    assert.equal(r.headers['content-type'], plain.headers['content-type']);
    assert.ok(r.body.length < plain.body.length / 2, `${r.body.length} of ${plain.body.length}`);
    assert.equal(gunzipSync(r.body).toString(), plain.body.toString());
  });

  test('a client that does not take gzip gets the plain body', async (t) => {
    for (const accept of [undefined, 'identity', 'gzip;q=0']) {
      await t.test(String(accept), async () => {
        const r = await rawRequest(`${base}/big`, { headers: accept ? { 'accept-encoding': accept } : {} });
        assert.equal(r.headers['content-encoding'], undefined);
        assert.equal(r.headers.vary, 'Accept-Encoding');
        assert.equal(JSON.parse(r.body).big, BIG);
      });
    }
  });

  test('a body below the threshold is sent as it is', async () => {
    const r = await rawRequest(`${base}/small`, { headers: gzipClient });
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.toString(), '{"small":true}');
  });

  test('HEAD gets no body', async () => {
    const r = await rawRequest(`${base}/big`, { method: 'HEAD', headers: gzipClient });
    assert.equal(r.status, 201);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.length, 0);
  });

  test('res.headersSent is true as soon as res.json returns', async () => {
    sentAfterJson.length = 0;
    await rawRequest(`${base}/big`, { headers: gzipClient });
    assert.deepEqual(sentAfterJson, [true]);
  });

  test('a streamed response arrives unencoded, its first line before the end', async () => {
    const res = await new Promise((resolve, reject) => {
      http.get(`${base}/stream`, { headers: gzipClient }, resolve).on('error', reject);
    });
    assert.equal(res.headers['content-encoding'], undefined);
    let text = '';
    res.on('data', (c) => { text += c; });
    const ended = new Promise((resolve) => res.on('end', resolve));
    await waitFor(() => text.includes('\n'));
    releaseStream();
    await ended;
    assert.equal(JSON.parse(text.split('\n')[0]).line, BIG);
  });
});

describe('on the server', () => {
  let ctx;
  before(async () => { ctx = await bootServer({ scenarioPath: path.join(import.meta.dirname, 'fixtures', 'scenario-instance.json') }); });
  after(async () => { await ctx.close(); });

  test('the real /api router gzips a large answer and keeps no-store', async () => {
    const cwd = await mkdtemp('cc-compression-exec-');
    const r = await rawRequest(`${ctx.baseUrl}/api/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify({ system: 'local', cwd, argv: [process.execPath, '-e', `process.stdout.write('x'.repeat(${BIG.length}))`] }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(JSON.parse(gunzipSync(r.body)).stdout, BIG);
  });

  test('a large attachment is sent unencoded', async () => {
    assert.equal((await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'demo' })).status, 201);
    const { body: { id } } = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
    await waitFor(() => ctx.instances.get(id).status === 'idle');
    const dir = attachmentsDir('demo', null);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'stamp-a.txt'), BIG);
    const r = await rawRequest(`${ctx.baseUrl}/api/instances/${id}/attachments/stamp-a.txt`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.toString(), BIG);
  });
});
