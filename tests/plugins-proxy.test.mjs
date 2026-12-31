import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { rawRequest } from './rawRequest.mjs';
import { WebSocket } from 'ws';
import { bootServer, waitFor, registerLocalProject } from './helpers.mjs';
import { FAKE_PLUGIN_DIR } from './plugin-helpers.mjs';
import { pidAlive } from '../src/plugins/ports.ts';
import { buildPluginProxy } from '../src/plugins/proxy.ts';
import { BAD_ANSWERS, TRAILER, UNASKED_101, settles, uncaughtDuring } from './badAnswers.mjs';
import { FILE_NAME_ANSWERS, fileNameAnswer } from './fileNameAnswers.mjs';

// Boot the full server (helpers tmp root) with the fake plugin installed as
// a project and enabled — every test drives the real /plugins proxy.
async function setup(opts) {
  const boot = await bootServer(opts);
  const dir = path.join(boot.projectsRoot, 'fakeplug');
  await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
  await registerLocalProject('fakeplug', dir);
  await boot.pluginHost.enable('fake-plugin');
  return boot;
}

test('proxy: lazy start, prefix strip, query + X-Forwarded passthrough', async () => {
  const boot = await setup();
  try {
    // Enabled-but-stopped: the first request itself must lazy-start the child.
    const r = await fetch(`${boot.baseUrl}/plugins/fake-plugin/env?x=1`);
    assert.equal(r.status, 200);
    const env = await r.json();
    assert.equal(env.query, '?x=1');
    assert.equal(env.pluginId, 'fake-plugin');
    assert.equal(env.conductorUrl, boot.baseUrl);
    assert.equal(env.mcpUrl, boot.baseUrl + '/mcp', 'the plugin is handed the MCP URL');
  } finally {
    await boot.close();
  }
});

test('proxy: bare /plugins/<id> 301s to the trailing-slash form (query kept)', async () => {
  const boot = await setup();
  try {
    const r = await fetch(`${boot.baseUrl}/plugins/fake-plugin?a=1`, { redirect: 'manual' });
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), '/plugins/fake-plugin/?a=1');
  } finally {
    await boot.close();
  }
});

test('proxy: HTML page + relative asset resolve under the prefix', async () => {
  const boot = await setup();
  try {
    const page = await fetch(`${boot.baseUrl}/plugins/fake-plugin/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /img src="asset\.svg"/);
    const asset = await fetch(`${boot.baseUrl}/plugins/fake-plugin/asset.svg`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /svg/);
  } finally {
    await boot.close();
  }
});

// Invariant: a plugin that declares no `frontend` still serves its pages through the proxy (a chat widget's page), and the first request for one starts its backend.
test('proxy: a plugin with no frontend serves its page, starting the backend lazily', async () => {
  const boot = await bootServer();
  try {
    const dir = path.join(boot.projectsRoot, 'fakeplug');
    await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
    const file = path.join(dir, 'conductor.plugin.json');
    const { frontend, ...pageless } = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.ok(frontend, 'precondition: the fixture declares one');
    await fs.writeFile(file, JSON.stringify(pageless));
    await registerLocalProject('fakeplug', dir);
    await boot.pluginHost.enable('fake-plugin');
    const row = async () => (await (await fetch(`${boot.baseUrl}/api/plugins/fake-plugin/status`)).json());
    const before = await row();
    assert.deepEqual([before.hasFrontend, before.state], [false, 'stopped']);
    const page = await fetch(`${boot.baseUrl}/plugins/fake-plugin/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /html/);
    assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN', 'cc itself may frame it');
    assert.equal((await row()).state, 'ready');
  } finally {
    await boot.close();
  }
});

test('proxy: root-relative Location is re-prefixed; absolute passes through', async () => {
  const boot = await setup();
  try {
    const rel = await fetch(`${boot.baseUrl}/plugins/fake-plugin/redirect`, { redirect: 'manual' });
    assert.equal(rel.status, 302);
    assert.equal(rel.headers.get('location'), '/plugins/fake-plugin/somewhere');
    const abs = await fetch(`${boot.baseUrl}/plugins/fake-plugin/redirect-absolute`, { redirect: 'manual' });
    assert.equal(abs.headers.get('location'), 'https://example.com/elsewhere');
  } finally {
    await boot.close();
  }
});

test('proxy: request/response bodies stream incrementally (no buffering)', async () => {
  const boot = await setup();
  try {
    const port = Number(new URL(boot.baseUrl).port);
    const received = [];
    let onChunk = null;
    const done = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/plugins/fake-plugin/echo' }, (res) => {
        res.on('data', (d) => { received.push(d.toString()); onChunk?.(); });
        res.on('end', resolve);
      });
      req.on('error', reject);
      // First chunk must come back BEFORE the request body is finished —
      // proving both directions stream through the proxy unbuffered.
      req.write('chunk-one');
      onChunk = () => {
        onChunk = null;
        req.end('chunk-two');
      };
    });
    await done;
    assert.equal(received.join(''), 'chunk-onechunk-two');
    assert.ok(received.length >= 2, 'expected at least two separate chunks');
  } finally {
    await boot.close();
  }
});

test('proxy: WebSocket upgrade pipes through to the child (echo)', async () => {
  const boot = await setup();
  try {
    const wsUrl = boot.baseUrl.replace('http://', 'ws://') + '/plugins/fake-plugin/ws-echo';
    const ws = new WebSocket(wsUrl);
    const echoed = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('hello through the proxy'));
      ws.on('message', (d) => resolve(d.toString()));
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws echo timeout')), 15000).unref();
    });
    assert.equal(echoed, 'hello through the proxy');
    ws.close();
  } finally {
    await boot.close();
  }
});

test('regression: /ws still upgrades; unknown upgrade paths are destroyed', async () => {
  const boot = await setup();
  try {
    const ws = new WebSocket(boot.wsUrl);
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    ws.close();

    const bogus = new WebSocket(boot.baseUrl.replace('http://', 'ws://') + '/nope');
    await new Promise((resolve) => {
      bogus.on('error', resolve);
      bogus.on('close', resolve);
    });
    assert.notEqual(bogus.readyState, WebSocket.OPEN);
  } finally {
    await boot.close();
  }
});

test('proxy: unknown or disabled plugin → 404 JSON', async () => {
  const boot = await setup();
  try {
    const r1 = await fetch(`${boot.baseUrl}/plugins/ghost/x`);
    assert.equal(r1.status, 404);
    assert.ok((await r1.json()).error);

    await boot.pluginHost.disable('fake-plugin');
    const r2 = await fetch(`${boot.baseUrl}/plugins/fake-plugin/env`);
    assert.equal(r2.status, 404);
  } finally {
    await boot.close();
  }
});

test('proxy: killed child → 503 with crash status, then lazy restart serves again', async () => {
  const boot = await setup();
  try {
    const first = await fetch(`${boot.baseUrl}/plugins/fake-plugin/env`);
    assert.equal(first.status, 200);
    const { pid } = await boot.pluginHost.status('fake-plugin');
    process.kill(-pid, 'SIGKILL');
    await waitFor(() => !pidAlive(pid));
    await waitFor(async () => (await boot.pluginHost.status('fake-plugin')).state === 'crashed');

    // Inside the crash backoff window: 503 with structured body.
    const down = await fetch(`${boot.baseUrl}/plugins/fake-plugin/env`);
    assert.equal(down.status, 503);
    const body = await down.json();
    assert.equal(body.status, 'crashed');
    assert.ok(body.retryAfter >= 1);

    // Past the backoff: next demand lazy-restarts.
    await new Promise(r => setTimeout(r, 2200));
    const back = await fetch(`${boot.baseUrl}/plugins/fake-plugin/env`);
    assert.equal(back.status, 200);
  } finally {
    await boot.close();
  }
});

// Invariant: the proxy owns no plugin policy. A page that declares no framing
// policy is made same-origin-framable only, and cc's own CSP/nosniff never
// land on a plugin response.
test('proxy: a plugin page that declares no framing policy gets X-Frame-Options SAMEORIGIN and none of cc\'s CSP or nosniff', async () => {
  const boot = await setup();
  try {
    const r = await fetch(`${boot.baseUrl}/plugins/fake-plugin/`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(r.headers.get('content-security-policy'), null);
    assert.equal(r.headers.get('x-content-type-options'), null);
  } finally {
    await boot.close();
  }
});

// Invariant: a plugin's own CSP / X-Frame-Options / nosniff pass through
// byte-identical; X-Frame-Options is added only when no framing policy exists.
test("proxy: a plugin's own framing policy passes through unchanged", async (t) => {
  const boot = await setup();
  try {
    const hit = (query) => fetch(`${boot.baseUrl}/plugins/fake-plugin/headers?${new URLSearchParams(query)}`);
    await t.test('frame-ancestors in the CSP: CSP unchanged, no X-Frame-Options added', async () => {
      const csp = "default-src 'none'; frame-ancestors 'self'";
      const r = await hit({ 'content-security-policy': csp });
      assert.equal(r.headers.get('content-security-policy'), csp);
      assert.equal(r.headers.get('x-frame-options'), null);
    });
    await t.test("the plugin's own X-Frame-Options wins", async () => {
      const r = await hit({ 'x-frame-options': 'DENY' });
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    });
    // Invariant: a framing policy counts only when a browser enforces it, so an unusable
    // X-Frame-Options is replaced by the SAMEORIGIN default rather than trusted.
    await t.test('a blank X-Frame-Options is replaced by SAMEORIGIN', async () => {
      const r = await hit({ 'x-frame-options': '' });
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    await t.test('a legacy ALLOW-FROM X-Frame-Options is replaced by SAMEORIGIN', async () => {
      const r = await hit({ 'x-frame-options': 'ALLOW-FROM http://evil.test' });
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    // Invariant: recognition of an enforcing value is case-insensitive and passes through byte-identical.
    await t.test('a lowercase deny passes through unchanged', async () => {
      const r = await hit({ 'x-frame-options': 'deny' });
      assert.equal(r.headers.get('x-frame-options'), 'deny');
    });
    // Invariant: an X-Frame-Options counts only when it is exactly DENY or SAMEORIGIN, so a value
    // that merely contains one of those words is replaced by SAMEORIGIN, never passed through.
    await t.test('an X-Frame-Options that only contains deny is replaced by SAMEORIGIN', async () => {
      const r = await hit({ 'x-frame-options': 'ALLOW-FROM https://x.test/deny' });
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    await t.test('a list X-Frame-Options (DENY,SAMEORIGIN) is replaced by SAMEORIGIN', async () => {
      const r = await hit({ 'x-frame-options': 'DENY,SAMEORIGIN' });
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    // Invariant: only an actual frame-ancestors directive in the CSP counts, not the word anywhere in it.
    await t.test('a CSP that only mentions frame-ancestors in a host name still gets the framing default', async () => {
      const csp = 'default-src https://frame-ancestors.example';
      const r = await hit({ 'content-security-policy': csp });
      assert.equal(r.headers.get('content-security-policy'), csp);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    // Invariant: the CSP directive name matches case-insensitively, so FRAME-ANCESTORS counts as declared.
    await t.test('an upper-case FRAME-ANCESTORS directive counts as a declared policy', async () => {
      const csp = "FRAME-ANCESTORS 'self'";
      const r = await hit({ 'content-security-policy': csp });
      assert.equal(r.headers.get('content-security-policy'), csp);
      assert.equal(r.headers.get('x-frame-options'), null);
    });
    await t.test('a CSP without frame-ancestors still gets the framing default', async () => {
      const csp = "default-src 'none'";
      const r = await hit({ 'content-security-policy': csp });
      assert.equal(r.headers.get('content-security-policy'), csp);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    });
    await t.test("the plugin's own nosniff passes through", async () => {
      const r = await hit({ 'x-content-type-options': 'nosniff' });
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    });
  } finally {
    await boot.close();
  }
});

// Invariant: responses cc itself makes inside the /plugins mount carry cc's full policy.
test("proxy: cc-made proxy responses carry cc's policy", async (t) => {
  const boot = await setup();
  try {
    for (const [name, url, status] of [
      ['unknown plugin 404', '/plugins/nope/', 404],
      ['bare-id 301', '/plugins/fake-plugin', 301],
    ]) {
      await t.test(name, async () => {
        const r = await fetch(boot.baseUrl + url, { redirect: 'manual' });
        assert.equal(r.status, status);
        assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
        assert.equal(r.headers.get('content-security-policy'), "frame-ancestors 'self'");
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      });
    }
  } finally {
    await boot.close();
  }
});

// ── hosted under a base path (CC_BASE_PATH) ──

const BASE = '/p/q';
const rawGet = (port, p, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path: p, headers, method }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject).end();
});

test('base path: X-Forwarded-Prefix, Location and the bare-id redirect carry the base', async () => {
  // Invariant: a plugin that builds URLs from X-Forwarded-Prefix, or redirects, lands under the hosting prefix.
  const boot = await setup({ basePath: BASE });
  try {
    for (const prefix of ['', BASE]) {
      const h = await (await fetch(`${boot.baseUrl}${prefix}/plugins/fake-plugin/request-headers`, { headers: { 'accept-encoding': 'gzip' } })).json();
      assert.equal(h['x-forwarded-prefix'], `${BASE}/plugins/fake-plugin`, `via '${prefix}'`);
    }
    const rel = await fetch(`${boot.baseUrl}${BASE}/plugins/fake-plugin/redirect`, { redirect: 'manual' });
    assert.equal(rel.headers.get('location'), `${BASE}/plugins/fake-plugin/somewhere`);
    const bare = await fetch(`${boot.baseUrl}${BASE}/plugins/fake-plugin?a=1`, { redirect: 'manual' });
    assert.equal(bare.status, 301);
    assert.equal(bare.headers.get('location'), `${BASE}/plugins/fake-plugin/?a=1`);
  } finally { await boot.close(); }
});

test('base path: request headers and bodies are byte-identical to the no-base path', async () => {
  // Invariant: a base changes nothing the proxy sends or returns beyond X-Forwarded-Prefix, Location and the bare-id redirect; no body is parsed.
  const boot = await setup({ basePath: BASE });
  try {
    const port = Number(new URL(boot.baseUrl).port);
    const hdrs = { 'accept-encoding': 'gzip, br' };
    const parse = async (p) => JSON.parse((await rawGet(port, p, hdrs)).body.toString('utf8'));
    const root = await parse('/plugins/fake-plugin/request-headers');
    const based = await parse(`${BASE}/plugins/fake-plugin/request-headers`);
    assert.deepEqual(based, root);
    assert.equal(based['accept-encoding'], 'gzip, br');
    const direct = await rawGet(await childPort(port), '/legacy');
    const via = await rawGet(port, `${BASE}/plugins/fake-plugin/legacy`);
    assert.ok(direct.body.includes('src="/pluginBridge.js"') && !direct.body.includes(BASE), 'fixture check: root-absolute and base-free');
    assert.deepEqual(via.body, direct.body);
    assert.equal(via.headers['content-length'], direct.headers['content-length']);
    assert.equal(via.headers['transfer-encoding'], direct.headers['transfer-encoding']);
    const safe = (await rawGet(port, `${BASE}/plugins/fake-plugin/`)).body.toString('utf8');
    assert.match(safe, /src="\.\.\/\.\.\/pluginBridge\.js"/);
  } finally { await boot.close(); }
});

test('base path: a plugin WebSocket upgrades under the prefix', async () => {
  const boot = await setup({ basePath: BASE });
  try {
    const ws = new WebSocket(boot.baseUrl.replace('http://', 'ws://') + `${BASE}/plugins/fake-plugin/ws-echo`);
    const echoed = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('prefixed'));
      ws.on('message', (d) => resolve(d.toString()));
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws echo timeout')), 15000).unref();
    });
    assert.equal(echoed, 'prefixed');
    ws.close();
  } finally { await boot.close(); }
});

test('no base: the proxy forwards exactly as before (prefix, encoding, body)', async () => {
  // Invariant: with no CC_BASE_PATH nothing about a plugin request or response changes.
  const boot = await setup();
  try {
    const port = Number(new URL(boot.baseUrl).port);
    const h = JSON.parse((await rawGet(port, '/plugins/fake-plugin/request-headers', { 'accept-encoding': 'gzip' })).body.toString('utf8'));
    assert.equal(h['x-forwarded-prefix'], '/plugins/fake-plugin');
    assert.equal(h['accept-encoding'], 'gzip');
    const direct = await rawGet(await childPort(port), '/legacy');
    const legacy = await rawGet(port, '/plugins/fake-plugin/legacy');
    assert.deepEqual(legacy.body, direct.body);
    assert.match(legacy.body.toString('utf8'), /src="\/pluginBridge\.js"/);
  } finally { await boot.close(); }
});

// The fake plugin's own port, to read what the child sent before the proxy touched it.
const childPort = async (ccPort) => (await (await fetch(`http://127.0.0.1:${ccPort}/plugins/fake-plugin/env`)).json()).port;

test('upstream abort mid-body ends the client response (reset), with a base and without', async () => {
  // Invariant: an upstream that dies mid-body never leaves the client hanging with neither end nor error.
  const outcome = (port, p) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve('hang'), 8000);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.on('data', () => {});
      res.on('end', () => done(res.complete ? 'complete' : 'truncated'));
      res.on('error', () => done('reset'));
      res.on('close', () => done(res.complete ? 'complete' : 'reset'));
    }).on('error', () => done('reset'));
  });
  const withBase = await setup({ basePath: BASE });
  try {
    const port = Number(new URL(withBase.baseUrl).port);
    assert.equal(await outcome(port, `${BASE}/plugins/fake-plugin/abort-html?declared=100000&sent=65536`), 'reset', 'with a base');
  } finally { await withBase.close(); }
  const noBase = await setup();
  try {
    const port = Number(new URL(noBase.baseUrl).port);
    assert.equal(await outcome(port, '/plugins/fake-plugin/abort-html?declared=100000&sent=65536'), 'reset', 'no base');
  } finally { await noBase.close(); }
});

test('an upstream that over-sends past its Content-Length cannot crash cc, with a base and without', async () => {
  // Invariant: an upstream error once the body is streaming cuts the pair instead of ending the response while the pipe still writes; cc keeps answering.
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    for (const [name, opts, prefix] of [['with a base', { basePath: BASE }, BASE], ['no base', undefined, '']]) {
      const boot = await setup(opts);
      try {
        const port = Number(new URL(boot.baseUrl).port);
        for (let i = 0; i < 4; i++) {
          const outcome = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ hang: true }), 8000);
            http.get({ host: '127.0.0.1', port, path: `${prefix}/plugins/fake-plugin/oversend-html` }, (res) => {
              res.on('data', () => {});
              res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode }); });
              res.on('error', () => { clearTimeout(timer); resolve({ reset: true }); });
              res.on('close', () => { clearTimeout(timer); resolve({ reset: true }); });
            }).on('error', () => { clearTimeout(timer); resolve({ reset: true }); });
          });
          assert.ok(!outcome.hang, `${name}: never a hang`);
        }
        assert.deepEqual(uncaught, [], `${name}: no uncaught exception`);
        assert.equal((await fetch(`${boot.baseUrl}${prefix}/api/health`)).status, 200, `${name}: cc still answers`);
      } finally { await boot.close(); }
    }
  } finally { process.off('uncaughtException', onUncaught); }
});

// Invariant: cc leaves a plugin response's encoding to the plugin: one with its own Content-Encoding arrives byte-identical, and a large plain one is not compressed.
test('proxy: a plugin response is neither re-encoded nor compressed', async () => {
  const boot = await setup();
  try {
    const headers = { 'accept-encoding': 'gzip, br' };
    const own = await rawRequest(`${boot.baseUrl}/plugins/fake-plugin/headers?content-encoding=gzip`, { headers });
    assert.equal(own.headers['content-encoding'], 'gzip');
    assert.equal(own.body.toString(), '<!doctype html><html><body><h1>headers</h1></body></html>');
    await fs.writeFile(path.join(boot.projectsRoot, 'fakeplug', 'tools-report.json'), JSON.stringify({ bytes: 64 * 1024 }));
    const large = await rawRequest(`${boot.baseUrl}/plugins/fake-plugin/tools`, { headers });
    assert.equal(large.status, 200);
    assert.equal(large.headers['content-encoding'], undefined);
    assert.equal(large.body.length, 64 * 1024);
  } finally {
    await boot.close();
  }
});

// Invariant: behind another cc the plugin's external prefix is the one that cc names, whatever this one's own
// CC_BASE_PATH is, so a redirect never leaves the page it is shown on.
test('X-CC-Forwarded-Base replaces the base in X-Forwarded-Prefix, Location and the bare-id redirect, and is handed on extended', async () => {
  const mount = '/servers/s_ab12cd34';
  for (const opts of [undefined, { basePath: BASE }]) {
    const boot = await setup(opts);
    try {
      const get = (p) => fetch(`${boot.baseUrl}/plugins/fake-plugin${p}`, { redirect: 'manual', headers: { 'x-cc-forwarded-base': mount } });
      const seen = await (await get('/request-headers')).json();
      assert.equal(seen['x-forwarded-prefix'], `${mount}/plugins/fake-plugin`);
      assert.equal(seen['x-cc-forwarded-base'], `${mount}/plugins/fake-plugin`);
      assert.equal((await get('/redirect')).headers.get('location'), `${mount}/plugins/fake-plugin/somewhere`);
      assert.equal((await get('?a=1')).headers.get('location'), `${mount}/plugins/fake-plugin/?a=1`);
    } finally { await boot.close(); }
  }
});

test('an X-CC-Forwarded-Base that is no clean path prefix is ignored', async () => {
  const boot = await setup({ basePath: BASE });
  try {
    for (const bad of ['servers/x', '/', '//evil.example', '/a/../b', '/a/', '/a"b', '/a b', 'https://evil.example']) {
      const r = await fetch(`${boot.baseUrl}/plugins/fake-plugin`, { redirect: 'manual', headers: { 'x-cc-forwarded-base': bad } });
      assert.equal(r.headers.get('location'), `${BASE}/plugins/fake-plugin/`, bad);
    }
  } finally { await boot.close(); }
});

// Invariant: nothing a plugin answers can throw out of the relay or leave a request hanging. An answer that cannot
// be passed on is cc's own 502, with cc's headers and none of the plugin's, and the plugin's connection is ended.
test("proxy: a plugin answer that cannot be passed on is cc's own 502, its connection is ended, and cc keeps running", async (t) => {
  const boot = await setup();
  try {
    for (const [name, bytes] of Object.entries({ ...BAD_ANSWERS, ...TRAILER, 'an unasked 101': UNASKED_101 })) {
      await t.test(name, async () => {
        const uncaught = await uncaughtDuring(async () => {
          const r = await settles(rawRequest(`${boot.baseUrl}/plugins/fake-plugin/raw?${new URLSearchParams({ bytes })}`), name);
          assert.equal(r.status, 502);
          assert.match(JSON.parse(r.body.toString()).error, /^plugin upstream error: /);
          assert.equal(r.headers['x-upstream'], undefined, "none of the plugin's headers");
          assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'", "cc's own policy");
          assert.equal(r.headers['x-content-type-options'], 'nosniff');
          await waitFor(async () => (await (await fetch(`${boot.baseUrl}/plugins/fake-plugin/raw-open`)).json()).open === 0, { label: `${name}: connection ended` });
        });
        assert.deepEqual(uncaught, []);
      });
    }
  } finally { await boot.close(); }
});

// Invariant: an answer is refused only when writing it to the client's own response fails, so one Node can write is passed on.
test('proxy: a plugin answer naming a file beyond ASCII after its Content-Length is passed on with its body', async () => {
  const boot = await setup();
  try {
    for (const answer of FILE_NAME_ANSWERS) {
      const r = await settles(rawRequest(`${boot.baseUrl}/plugins/fake-plugin/raw?${new URLSearchParams({ bytes: fileNameAnswer(answer) })}`), answer.name);
      assert.deepEqual([r.status, r.body.toString(), r.headers['content-disposition']], [200, 'body', answer.received], answer.name);
    }
  } finally { await boot.close(); }
});

// What a plugin's backend receives for one upgrade sent as `lines`, byte for byte: buildPluginProxy itself, between
// a client and a backend that are bare sockets.
async function replayedUpgrade(lines, { basePath, body = '' } = {}) {
  const sockets = new Set();
  const keep = (s) => { sockets.add(s); s.on('error', () => {}); return s; };
  const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
  let got = '';
  const backend = net.createServer((s) => { keep(s).on('data', (d) => { got += d.toString('latin1'); }); });
  const port = await listen(backend);
  const proxy = buildPluginProxy({ basePath, pluginHost: { ensureStarted: async () => {}, runtimeInfo: () => ({ status: 'ready', port }), reportUpstreamFailure() {} } });
  const front = http.createServer();
  front.on('upgrade', (req, socket, head) => { keep(socket); void proxy.handleUpgrade(req, socket, head); });
  try {
    const client = keep(net.connect(await listen(front), '127.0.0.1'));
    client.write(`GET /plugins/demo/ws?x=1 HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n${body}`);
    await waitFor(() => got.includes('\r\n\r\n') && got.endsWith(body), { label: 'the upgrade reached the backend' });
    return got;
  } finally {
    for (const s of sockets) s.destroy();
    front.close();
    backend.close();
  }
}
const UPGRADE = ['hOST: main.example', 'Connection: Upgrade', 'upgrade: websocket', 'Sec-WebSocket-KEY: abc==', 'X-Twice: 1', 'x-twice: 2'];
const upgradeAs = (lines, body = '') => `GET /ws?x=1 HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n${body}`;

// Invariant: without X-CC-Forwarded-Base an upgrade is replayed byte for byte but for the request line, with a base path or not.
test('a plugin WebSocket upgrade without X-CC-Forwarded-Base is replayed byte for byte, order, casing and repeats kept', async () => {
  for (const basePath of ['', BASE]) assert.equal(await replayedUpgrade(UPGRADE, { basePath, body: 'early' }), upgradeAs(UPGRADE, 'early'), `base '${basePath}'`);
});

// Invariant: an upgrade names the same mount to the plugin as a request does (the test of X-CC-Forwarded-Base above).
test("a plugin WebSocket upgrade with X-CC-Forwarded-Base carries it once, extended to the plugin's own prefix, and nothing else changes", async () => {
  const sent = (...values) => [UPGRADE[0], ...values.map(v => `X-CC-Forwarded-Base: ${v}`), ...UPGRADE.slice(1)];
  const mount = '/servers/s_ab12cd34';
  for (const basePath of ['', BASE]) {
    assert.equal(await replayedUpgrade(sent(mount), { basePath }), upgradeAs(sent(`${mount}/plugins/demo`)), `base '${basePath}'`);
    assert.equal(await replayedUpgrade(sent('/a/../b'), { basePath }), upgradeAs(sent(`${basePath}/plugins/demo`)), 'an unclean one is replaced by the own base');
    assert.equal(await replayedUpgrade(sent(mount, mount), { basePath }), upgradeAs(sent(`${basePath}/plugins/demo`)), 'a repeated one is no clean prefix');
  }
});
