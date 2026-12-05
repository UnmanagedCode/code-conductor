// /api/links/{resolve,query,open} (src/routes/links.ts) through the real /api router over a stub plugin host whose
// handlers are throwaway node:http backends: the status/code table per route, and open refused for a non-handler.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { buildRoutes } from '../src/routes.ts';
import { freshProjectsRoot, rmrf, registerLocalProject } from './helpers.mjs';
import { addSystem } from '../src/appSettings.ts';
import { registerProject } from '../src/projects.ts';
import { disposeSystemHandles } from '../src/systems/registry.ts';

let server, base, home, projectsRoot;
const backends = [];
/** The stub host's handlers: {id, name, port, endpoint} rows. */
let handlers = [];
const stubHost = {
  linkHandlers: (kind) => (kind === 'file' ? handlers.map(({ id, name, endpoint }) => ({ id, name, navLabel: null, icon: null, endpoint })) : []),
  ensureStarted: async () => {},
  runtimeInfo: (id) => ({ status: 'ready', port: handlers.find((h) => h.id === id)?.port ?? null }),
  reportUpstreamFailure: () => {},
};

before(async () => {
  const app = express();
  app.use('/api', buildRoutes({ pluginHost: stubHost }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/links`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(async () => { ({ home, projectsRoot } = await freshProjectsRoot()); handlers = []; });
afterEach(async () => {
  for (const s of backends.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  disposeSystemHandles();
  await rmrf(home);
});

async function handler(id, reply) {
  const s = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { const out = reply(JSON.parse(raw)); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  backends.push(s);
  handlers.push({ id, name: `Name ${id}`, port: s.address().port, endpoint: '/open' });
}

async function post(route, body) {
  const r = await fetch(`${base}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const link = (params, extra = {}) => ({ verb: 'open', kind: 'file', params, ...extra });
const quiet = async (fn) => {
  const [w, e] = [console.warn, console.error];
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

// PINS: resolve answers the target and its label (absolute path form).
test('POST /links/resolve → {target, label}', async () => {
  const dir = path.join(projectsRoot, 'demo');
  await registerLocalProject('demo', dir);
  const r = await post('resolve', link({ project: 'demo', path: 'src/a.ts', line: '3', endLine: '4' }));
  assert.equal(r.status, 200);
  assert.equal(r.body.target.root, dir);
  assert.equal(r.body.target.path, 'src/a.ts');
  assert.equal(r.body.label, `${path.join(dir, 'src', 'a.ts')}:3-4`);
});

// PINS: every route refuses a bad body / bad link 400 LINK_INVALID and an unknown project 404 PROJECT_UNKNOWN.
test('the refusal table, per route', async () => {
  await registerLocalProject('demo', path.join(projectsRoot, 'demo'));
  const rows = [
    [link({ path: '/a' }, { verb: 'invoke' }), 400, 'LINK_INVALID'],
    [link({ path: '/a' }, { kind: 'folder' }), 400, 'LINK_INVALID'],
    [link({ path: '/a' }, { kind: 'toString' }), 400, 'LINK_INVALID'],
    [{ verb: 'open', kind: 'file' }, 400, 'LINK_INVALID'],
    [link({ path: 3 }), 400, 'LINK_INVALID'],
    [link({ path: '/a', extra: 'x' }), 400, 'LINK_INVALID'],
    [link({ project: 'demo', path: '../x' }), 400, 'LINK_INVALID'],
    [link({ project: 'nope', path: 'a' }), 404, 'PROJECT_UNKNOWN'],
  ];
  for (const route of ['resolve', 'query', 'open']) {
    for (const [body, status, code] of rows) {
      const r = await quiet(() => post(route, { ...body, pluginId: 'x' }));
      assert.deepEqual([r.status, r.body.code], [status, code], `${route} ${JSON.stringify(body)}`);
      assert.equal(typeof r.body.error, 'string');
    }
  }
});

// PINS: a non-string param is refused before URLSearchParams coercion, even one that would coerce to a valid link
// (['src/a.ts'] → 'src/a.ts', ['a','b'] → 'a,b').
test('a non-string param is refused 400 LINK_INVALID, per route', async () => {
  await registerLocalProject('demo', path.join(projectsRoot, 'demo'));
  const bodies = [
    link({ project: 'demo', path: ['src/a.ts'] }),
    link({ project: 'demo', path: ['a', 'b'] }),
    link({ project: ['demo'], path: 'src/a.ts' }),
  ];
  for (const route of ['resolve', 'query', 'open']) {
    for (const body of bodies) {
      const r = await quiet(() => post(route, { ...body, pluginId: 'x' }));
      assert.deepEqual([r.status, r.body.code], [400, 'LINK_INVALID'], `${route} ${JSON.stringify(body)}`);
      assert.match(r.body.error, /object of strings/, `${route} ${JSON.stringify(body)}`);
    }
  }
});

// PINS: a System refusal while resolving the project (a coded 5xx) reaches the client with its status and code unchanged.
test('a System 5xx from project resolution passes through, per route', async () => {
  await addSystem({ id: 'bare', label: 'bare' }); // registered, no provider: resolution refuses 501 SYSTEM_NO_PROVIDER
  await registerProject('far', { kind: 'remote', system: 'bare', remoteId: null, path: '/srv/far' });
  for (const route of ['resolve', 'query', 'open']) {
    const r = await quiet(() => post(route, link({ project: 'far', path: 'a.ts' }, { pluginId: 'x' })));
    assert.deepEqual([r.status, r.body.code], [501, 'SYSTEM_NO_PROVIDER'], `${route}: ${JSON.stringify(r.body)}`);
  }
});

// PINS: query answers how many handlers were asked and the willing ones in catalog order, with the target and label.
test('POST /links/query → asked + willing handlers', async () => {
  await handler('a', () => ({ willing: true }));
  await handler('b', () => ({ willing: false }));
  await handler('c', (b) => ({ willing: b.target.path === '/x/y.ts' }));
  const r = await post('query', link({ path: '/x/y.ts' }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.handlers, [{ id: 'a', name: 'Name a', navLabel: null, icon: null }, { id: 'c', name: 'Name c', navLabel: null, icon: null }]);
  assert.equal(r.body.asked, 3);
  assert.equal(r.body.label, '/x/y.ts');
  assert.equal(r.body.target.project, null);
});

// PINS: open relays route as a hash and handled as handled; a non-handler is 404 LINK_HANDLER_UNKNOWN; a plugin
// {error} is 502 LINK_OPEN_FAILED; a bad reply is 502 PLUGIN_REPLY_INVALID; a missing pluginId is 400 LINK_INVALID.
test('POST /links/open → the outcome table', async () => {
  await handler('r', () => ({ result: 'route', route: '/edit?f=1' }));
  await handler('h', () => ({ result: 'handled' }));
  await handler('e', () => ({ error: 'boom' }));
  await handler('bad', () => ({ result: 'route', route: 'x' }));
  const l = link({ path: '/x' });
  assert.deepEqual(await post('open', { ...l, pluginId: 'r' }), { status: 200, body: { result: 'route', hash: '#plugin/r/edit?f=1' } });
  assert.deepEqual(await post('open', { ...l, pluginId: 'h' }), { status: 200, body: { result: 'handled' } });
  const codes = async (body) => { const r = await quiet(() => post('open', body)); return [r.status, r.body.code]; };
  assert.deepEqual(await codes({ ...l, pluginId: 'nope' }), [404, 'LINK_HANDLER_UNKNOWN']);
  assert.deepEqual(await codes({ ...l, pluginId: 'e' }), [502, 'LINK_OPEN_FAILED']);
  assert.deepEqual(await codes({ ...l, pluginId: 'bad' }), [502, 'PLUGIN_REPLY_INVALID']);
  assert.deepEqual(await codes(l), [400, 'LINK_INVALID']);
  assert.deepEqual(await codes({ ...l, pluginId: '' }), [400, 'LINK_INVALID']);
});

// PINS: a server built without a plugin host resolves links and reports no handlers.
test('no plugin host → resolve works, query asks nobody, open is LINK_HANDLER_UNKNOWN', async () => {
  const app = express();
  app.use('/api', buildRoutes({}));
  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    const at = (route, body) => fetch(`http://127.0.0.1:${s.address().port}/api/links/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const q = await at('query', link({ path: '/x' }));
    assert.deepEqual([q.status, q.body.asked, q.body.handlers], [200, 0, []]);
    const o = await quiet(() => at('open', { ...link({ path: '/x' }), pluginId: 'a' }));
    assert.deepEqual([o.status, o.body.code], [404, 'LINK_HANDLER_UNKNOWN']);
  } finally { await new Promise((r) => s.close(r)); }
});
