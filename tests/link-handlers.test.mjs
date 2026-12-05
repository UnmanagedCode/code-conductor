// The link-handler fan-out (src/links/handlers.ts) against throwaway node:http backends: the query/open wire bodies,
// parallel asking, every failure counted as "can't", and the open reply's coded outcomes. Timeouts are injected short.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { queryHandlers, openWithHandler } from '../src/links/handlers.ts';

const TARGET = { project: 'p', worktree: null, system: 'local', remoteId: null, root: '/r', path: 'a.ts', absPath: '/r/a.ts', line: 3, endLine: null, col: null, endCol: null };
const ASK = { verb: 'open', kind: 'file', target: TARGET };
const servers = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

/** A backend whose handler `fn(body, res)` answers; records every body it got. */
async function backend(fn) {
  const got = [];
  const s = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { const body = JSON.parse(raw); got.push({ url: req.url, ct: req.headers['content-type'], body }); fn(body, res); });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { port: s.address().port, got };
}
const send = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };

/** Deps over `handlers` ({id, port|null, endpoint?, start?}). */
function deps(handlers) {
  const reported = [];
  const started = [];
  return {
    reported, started,
    linkHandlers: (kind) => (kind === 'file' ? handlers.map((h) => ({ id: h.id, name: `N-${h.id}`, navLabel: null, icon: null, endpoint: h.endpoint ?? '/open' })) : []),
    ensureStarted: async (id) => { started.push(id); const h = handlers.find((x) => x.id === id); if (h.start) await h.start(); },
    portFor: (id) => handlers.find((x) => x.id === id).port,
    reportUpstreamFailure: (id) => { reported.push(id); },
  };
}

// PINS: the query POSTs {phase:'query', verb, kind, target} as JSON to the declared endpoint, after a lazy start.
test('query: the wire body, the endpoint and the lazy start', async () => {
  const a = await backend((_b, res) => send(res, { willing: true }));
  const d = deps([{ id: 'a', port: a.port, endpoint: '/api/cc-open' }]);
  const r = await queryHandlers(ASK, d, 500);
  assert.deepEqual(a.got, [{ url: '/api/cc-open', ct: 'application/json', body: { phase: 'query', verb: 'open', kind: 'file', target: TARGET } }]);
  assert.deepEqual(d.started, ['a']);
  assert.deepEqual(r, { asked: 1, handlers: [{ id: 'a', name: 'N-a', navLabel: null, icon: null }] });
});

// PINS: every handler is asked before any answers (parallel, not sequential).
test('query: handlers are asked in parallel', async () => {
  const pending = [];
  let release;
  const allAsked = new Promise((r) => { release = r; });
  const hold = (_b, res) => { pending.push(res); if (pending.length === 2) release(); };
  const a = await backend(hold);
  const b = await backend(hold);
  const q = queryHandlers(ASK, deps([{ id: 'a', port: a.port }, { id: 'b', port: b.port }]), 5000);
  await allAsked;
  for (const res of pending) send(res, { willing: true });
  assert.deepEqual((await q).handlers.map((h) => h.id), ['a', 'b']);
});

// PINS: only a clean willing:true counts; non-200, non-JSON, a missing/non-boolean willing, a refused start, no port,
// an unreachable backend and one that never answers (at the injected timeout) are each "can't" — and asked still counts them.
test('query: every failure is a can\'t; only willing:true handlers return', async () => {
  const yes = await backend((_b, res) => send(res, { willing: true }));
  const no = await backend((_b, res) => send(res, { willing: false }));
  const s500 = await backend((_b, res) => send(res, { willing: true }, 500));
  const s204 = await backend((_b, res) => { res.writeHead(204); res.end(); });
  const text = await backend((_b, res) => send(res, 'not json'));
  const missing = await backend((_b, res) => send(res, { ok: true }));
  const truthy = await backend((_b, res) => send(res, { willing: 'yes' }));
  const silent = await backend(() => {});
  const stall = await backend((_b, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"willing":'); });
  const dead = await backend(() => {});
  const deadPort = dead.port;
  await new Promise((r) => { servers.splice(servers.length - 1, 1)[0].close(r); });
  const d = deps([
    { id: 'yes', port: yes.port }, { id: 'no', port: no.port }, { id: 's500', port: s500.port }, { id: 's204', port: s204.port },
    { id: 'text', port: text.port }, { id: 'missing', port: missing.port }, { id: 'truthy', port: truthy.port },
    { id: 'silent', port: silent.port }, { id: 'stall', port: stall.port }, { id: 'dead', port: deadPort },
    { id: 'refused', port: yes.port, start: async () => { throw Object.assign(new Error('remote'), { statusCode: 501 }); } },
    { id: 'noport', port: null },
  ]);
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(m);
  let r;
  try { r = await queryHandlers(ASK, d, 50); } finally { console.warn = warn; }
  assert.deepEqual(r, { asked: 12, handlers: [{ id: 'yes', name: 'N-yes', navLabel: null, icon: null }] });
  const warnedIds = warned.map((m) => /handler '([^']+)'/.exec(m)[1]).sort();
  assert.deepEqual(warnedIds, ['dead', 'missing', 'noport', 'refused', 's204', 's500', 'silent', 'stall', 'text', 'truthy'], 'a clean willing:false is silent; every failure warns once');
  assert.deepEqual(d.reported, ['dead'], 'only a connection error reports an upstream failure');
});

// PINS: a kind no plugin declares asks nobody.
test('query: no handlers → asked 0', async () => {
  assert.deepEqual(await queryHandlers({ ...ASK, kind: 'folder' }, deps([]), 50), { asked: 0, handlers: [] });
});

// PINS: open POSTs {phase:'open', verb, kind, target} (no pluginId) and a route reply becomes the plugin view hash.
test('open: route → #plugin/<id><route>', async () => {
  const a = await backend((_b, res) => send(res, { result: 'route', route: '/edit?file=src%2Fa.ts&line=3' }));
  const r = await openWithHandler({ ...ASK, pluginId: 'a' }, deps([{ id: 'a', port: a.port }]), 500);
  assert.deepEqual(r, { result: 'route', hash: '#plugin/a/edit?file=src%2Fa.ts&line=3' });
  assert.deepEqual(a.got[0].body, { phase: 'open', verb: 'open', kind: 'file', target: TARGET });
});

// PINS: a handled reply returns handled.
test('open: handled', async () => {
  const a = await backend((_b, res) => send(res, { result: 'handled' }));
  assert.deepEqual(await openWithHandler({ ...ASK, pluginId: 'a' }, deps([{ id: 'a', port: a.port }]), 500), { result: 'handled' });
});

const openRejects = async (fn, { pluginId = 'a', start, timeout = 500 } = {}) => {
  const a = await backend(fn);
  const err = console.error;
  console.error = () => {};
  try {
    return await openWithHandler({ ...ASK, pluginId }, deps([{ id: 'a', port: a.port, start }]), timeout).then(() => assert.fail('expected a refusal'), (e) => e);
  } finally { console.error = err; }
};

// PINS: each open failure is its coded refusal; an {error} reply's message reaches the caller with the plugin's name.
test('open: coded refusals', async () => {
  let e = await openRejects((_b, res) => send(res, { error: 'no such file' }));
  assert.deepEqual([e.statusCode, e.code], [502, 'LINK_OPEN_FAILED']);
  assert.match(e.message, /N-a.*no such file/);
  e = await openRejects((_b, res) => send(res, {}, 500));
  assert.deepEqual([e.statusCode, e.code], [502, 'LINK_OPEN_FAILED']);
  e = await openRejects((_b, res) => send(res, 'nope'));
  assert.deepEqual([e.statusCode, e.code], [502, 'LINK_OPEN_FAILED']);
  e = await openRejects((_b, res) => send(res, { result: 'handled' }), { start: async () => { throw new Error('crashed'); } });
  assert.deepEqual([e.statusCode, e.code], [502, 'LINK_OPEN_FAILED']);
  assert.match(e.message, /crashed/);
  e = await openRejects(() => {}, { timeout: 50 });
  assert.deepEqual([e.statusCode, e.code], [504, 'LINK_OPEN_TIMEOUT']);
  e = await openRejects((_b, res) => send(res, { result: 'redirect', route: '/x' }));
  assert.deepEqual([e.statusCode, e.code], [502, 'PLUGIN_REPLY_INVALID']);
  for (const route of ['edit', 5, undefined, '/a\nb', '/' + 'a'.repeat(2000)]) {
    e = await openRejects((_b, res) => send(res, { result: 'route', route }));
    assert.deepEqual([e.statusCode, e.code], [502, 'PLUGIN_REPLY_INVALID'], JSON.stringify(route)?.slice(0, 20));
  }
  const max = await backend((_b, res) => send(res, { result: 'route', route: '/' + 'a'.repeat(1999) }));
  assert.equal((await openWithHandler({ ...ASK, pluginId: 'm' }, deps([{ id: 'm', port: max.port }]), 500)).result, 'route', 'a 2000-char route is accepted');
});

// PINS: open to a plugin that is not a current handler of the kind is refused before any request.
test('open: not a handler → 404 LINK_HANDLER_UNKNOWN', async () => {
  const a = await backend((_b, res) => send(res, { result: 'handled' }));
  const d = deps([{ id: 'a', port: a.port }]);
  const e = await openWithHandler({ ...ASK, pluginId: 'b' }, d, 500).then(() => null, (x) => x);
  assert.deepEqual([e.statusCode, e.code], [404, 'LINK_HANDLER_UNKNOWN']);
  assert.deepEqual(d.started, []);
  assert.equal(a.got.length, 0);
});
