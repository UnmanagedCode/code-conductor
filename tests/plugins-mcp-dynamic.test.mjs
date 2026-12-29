// Dynamic plugin MCP tools: a manifest with `mcp.toolsEndpoint` instead of
// `mcp.tools` has its backend report the tool set once per start (GET
// <toolsEndpoint> after readiness). The real registry, the real fake backend
// (tests/fixtures/fake-plugin/server.mjs, scripted through its
// tools-report.json) and the real MCP router. docs/plugins/tools.md →
// "Dynamic tools (reported by the backend)" is the contract.
//
// No root afterEach: every scenario sets up and tears down its own root and
// hosts, so a subtest proves red on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import express from 'express';
import { createPluginHost } from '../src/plugins/registry.ts';
import { pidAlive } from '../src/plugins/ports.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { buildMcpRouter } from '../src/mcp/server.ts';
import { createPluginLibrary } from '../src/plugins/library.ts';
import { makePluginRoot, readFixtureManifest, stopHosts, waitFor, FAKE_PLUGIN_DIR } from './plugin-helpers.mjs';

const ID = 'dynplug';
const PROJECT = 'dynproj';
const TOOLS_PENDING = 'mcp tools are reported by the backend and none have been received yet — start the backend to list them';

const OUT = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const ECHO_IN = { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false };
const tool = (name, extra = {}) => ({ name, description: `tool ${name}`, inputSchema: { type: 'object' }, ...extra });
const ECHO = tool('echo', { inputSchema: ECHO_IN });
const SET_A = [ECHO, tool('typed', { outputSchema: OUT }), tool('cond', { audience: 'conductor' })];
const SET_B = [ECHO, tool('typed'), tool('beta')];
const names = (set) => set.map(t => `${ID}__${t.name}`).sort();

async function dynManifest({ timeoutMs }) {
  const m = await readFixtureManifest();
  const { tools: _static, ...mcp } = m.mcp;
  return { ...m, id: ID, name: 'Dynamic', mcp: { ...mcp, toolsEndpoint: '/tools', timeoutMs } };
}

const reportFile = (dir) => path.join(dir, 'tools-report.json');
const writeReport = (dir, spec) => fs.writeFile(reportFile(dir), JSON.stringify(spec));
const removeReport = (dir) => fs.rm(reportFile(dir), { force: true });
const toolsJson = () => path.join(orchStoreRoot(), 'plugins', 'tools.json');
const readToolsJson = async () => JSON.parse(await fs.readFile(toolsJson(), 'utf8').catch(() => '{}'));

const pluginTools = (host) => host.toolsFor().filter(t => t.name.startsWith(`${ID}__`));
const toolNames = (host) => pluginTools(host).map(t => t.name).sort();

// The fake backend's own counters and its /tools hold, by port.
const backend = async (port, p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
const portOf = (host) => waitFor(() => host.runtimeInfo(ID).port, { label: 'a recorded port' });
const hits = async (port) => (await backend(port, '/tools-hits')).hits;
const waitHits = (port, n) => waitFor(async () => (await hits(port)) >= n, { label: `${n} /tools hit(s)` });
const release = (port) => backend(port, '/tools-release');

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

const settledFlag = (p) => {
  const flag = { settled: false };
  p.then(() => { flag.settled = true; }, () => { flag.settled = true; });
  return flag;
};

// One scenario: a fresh root holding the dynamic plugin project, and every
// host it makes stopped before the root goes.
async function scenario(fn, { timeoutMs = 10_000, manifest } = {}) {
  const env = await makePluginRoot();
  const hosts = [];
  try {
    const dir = await env.addPluginProject(PROJECT, { manifest: manifest ?? await dynManifest({ timeoutMs }) });
    await fn({ env, dir, mk: (opts) => { const h = createPluginHost(opts); hosts.push(h); return h; } });
  } finally {
    for (const h of hosts.reverse()) await h.stopAll().catch(() => {});
    await env.restore();
  }
}

// The real MCP router over a host. JSON-RPC calls are anonymous; `rest` calls
// as SESSION, a stub live session (run_code runs as its calling session).
const SESSION = 'sess1';
async function withRouter(host, fn, { cwd } = {}) {
  const sessions = { [SESSION]: { project: PROJECT, conducted: false, mode: 'bypassPermissions', cwd, transcriptPlace: { system: 'local' }, transition: { comingBack: false } } };
  const instances = {
    liveCallerForPublicId: id => (id in sessions ? id : null),
    liveForSession: id => sessions[id] ?? null,
    anyForSession: id => sessions[id],
  };
  const app = express();
  app.use('/mcp', buildMcpRouter({ instances, pluginHost: host, playbookGate: { check: async ({ args }) => ({ args }) } }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/mcp`;
  let rpcId = 0;
  const rpc = async (format, method, params) => (await fetch(`${base}?format=${format}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })).json();
  const call = (format, name, args = {}) => rpc(format, 'tools/call', { name: `${ID}__${name}`, arguments: args });
  const rest = async (name, args) => {
    const res = await fetch(`${base}/${SESSION}/tools/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    return { status: res.status, body: await res.json() };
  };
  try { await fn({ rpc, call, rest }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

// PINS (crit 2): the start counts as ready only once the report has arrived and been accepted; before that nothing is listed.
test('a dynamic plugin is ready only after its tools report arrives', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { hold: true, body: { tools: SET_A } });
  const host = mk();
  const enabling = host.enable(ID);
  const flag = settledFlag(enabling);
  const port = await portOf(host);
  await waitHits(port, 1);
  assert.equal((await host.status(ID)).state, 'starting');
  assert.equal(flag.settled, false, 'the start is still pending while the report is held');
  assert.deepEqual(toolNames(host), [], 'nothing listed before the first report');

  await release(port);
  const row = await enabling;
  assert.equal(row.state, 'ready');
  const listed = pluginTools(host);
  assert.deepEqual(listed.map(t => t.name).sort(), names(SET_A));
  const byName = Object.fromEntries(listed.map(t => [t.name, t]));
  assert.deepEqual(byName[`${ID}__echo`].inputSchema, ECHO_IN);
  assert.equal(byName[`${ID}__echo`].description, 'tool echo');
  assert.equal('outputSchema' in byName[`${ID}__echo`], false);
  assert.deepEqual(byName[`${ID}__typed`].outputSchema, OUT);
  assert.equal(byName[`${ID}__cond`].audience, 'conductor');
  assert.equal(byName[`${ID}__typed`].audience, 'all');
}));

// PINS (crit 3, A3): every kind of rejected report fails the start — row failed, the reason in the tail,
// the backend stopped — and the previously cached set is kept and still listed.
test('a rejected tools report fails the start and keeps the cached set', async t => {
  const { TOOLS_REPORT_MAX_BYTES } = await import('../src/plugins/toolsReport.ts');
  const cases = [
    ['HTTP 404', (dir) => removeReport(dir), /tools report answered HTTP 404/],
    ['not JSON', (dir) => writeReport(dir, { rawBody: 'nope' }), /tools report is not JSON/],
    ['a schema-invalid tool', (dir) => writeReport(dir, { body: { tools: [tool('bad name')] } }), /tools report invalid: .*'tools\[0\]\.name'/],
    ['a redirect, not followed', (dir) => writeReport(dir, { status: 302, location: '/tools-elsewhere', body: { tools: SET_B } }), /tools report answered HTTP 302/],
    // Declares one byte over the cap but sends a short body and drops the connection: only the header check refuses it.
    ['over the byte cap, declared', (dir) => writeReport(dir, { declaredBytes: TOOLS_REPORT_MAX_BYTES + 1 }), /tools report exceeds TOOLS_REPORT_MAX_BYTES/],
    ['over the byte cap, streamed', (dir) => writeReport(dir, { bytes: TOOLS_REPORT_MAX_BYTES + 1, chunked: true }), /tools report exceeds TOOLS_REPORT_MAX_BYTES/],
    ['held past mcp.timeoutMs', (dir) => writeReport(dir, { hold: true, body: { tools: SET_B } }), /tools report timed out after/, { timeoutMs: 400 }],
  ];
  for (const [name, breakReport, re, opts] of cases) {
    await t.test(name, () => scenario(async ({ dir, mk }) => {
      await writeReport(dir, { body: { tools: SET_A } });
      const host = mk();
      const first = await host.enable(ID);
      assert.equal(first.state, 'ready');
      const pidA = first.pid;
      await breakReport(dir);

      const err = await host.restart(ID).then(() => null, e => e);
      assert.ok(err, 'the restart rejects');
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /its tools report was rejected/);
      assert.match(err.message, re);

      const row = await host.status(ID);
      assert.equal(row.state, 'failed');
      assert.match(row.crashTail, /^tools report rejected: /);
      assert.match(row.crashTail, re);
      assert.equal(row.pid, null, 'no runtime record is left');
      const pidB = await waitFor(async () => (await host.status(ID)).exits.find(e => e.pid !== pidA)?.pid, { label: 'the rejected run exited' });
      assert.equal(pidAlive(pidB), false, 'the rejected run was stopped');
      assert.deepEqual(toolNames(host), names(SET_A), 'the cached set is kept');
      assert.deepEqual((await readToolsJson())[ID].tools.map(x => x.name), SET_A.map(x => x.name));
    }, opts));
  }
});

// PINS (empty set, A3 boundary): a report of exactly TOOLS_REPORT_MAX_BYTES is accepted, and an empty set is a
// valid report — cached, listed as no tools, the backend still running.
test('an empty report at exactly the byte cap is accepted: no tools, backend running', () => scenario(async ({ dir, mk }) => {
  const { TOOLS_REPORT_MAX_BYTES } = await import('../src/plugins/toolsReport.ts');
  await writeReport(dir, { bytes: TOOLS_REPORT_MAX_BYTES });
  const host = mk();
  const row = await host.enable(ID);
  assert.equal(row.state, 'ready');
  assert.ok(pidAlive(row.pid));
  assert.deepEqual(toolNames(host), []);
  assert.deepEqual((await readToolsJson())[ID].tools, []);
  assert.equal(row.warnings.includes(TOOLS_PENDING), false, 'an empty set is a received set');
}));

// PINS (crit 4): the set is fixed for a start's lifetime — no re-fetch on use, no list_changed — and a restart re-learns it.
test('the reported set is fixed until the next start', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk();
  await host.enable(ID);
  const port = host.runtimeInfo(ID).port;
  const before = await hits(port);
  assert.equal(before, 1, 'one report per start');

  await writeReport(dir, { body: { tools: SET_B } });
  const echo = pluginTools(host).find(x => x.name === `${ID}__echo`);
  await echo.handler({ message: 'hi' }, { callerId: null, format: 'text', callerKind: 'anonymous' });
  assert.deepEqual(toolNames(host), names(SET_A));
  assert.equal(await hits(port), before, 'a call does not re-fetch the report');

  await withRouter(host, async ({ rpc }) => {
    const init = await rpc('text', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.ok(init.result.capabilities.tools, JSON.stringify(init));
    assert.equal('listChanged' in init.result.capabilities.tools, false, 'tools/list_changed is never advertised');
  });

  await host.restart(ID);
  assert.deepEqual(toolNames(host), names(SET_B));
}));

// PINS (crit 5 + lazy start): the last set is listed by a fresh host while the backend is stopped, and a call starts it.
test('the last reported set is listed while stopped, across a cc restart, and a call lazily starts', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host1 = mk();
  await host1.enable(ID);
  await host1.stop(ID);

  const host2 = mk();
  assert.equal((await host2.status(ID)).state, 'stopped');
  assert.deepEqual(toolNames(host2), names(SET_A));
  await withRouter(host2, async ({ call }) => {
    const r = await call('text', 'echo', { message: 'lazy hello' });
    assert.equal(r.result?.isError, undefined, JSON.stringify(r));
    assert.match(JSON.stringify(r.result.content), /lazy hello/);
  });
  assert.equal((await host2.status(ID)).state, 'ready');
}));

// PINS (crit 6): after a cc restart an adopted dynamic backend is re-asked in the background — init() does not wait
// for it, tools/list serves the cached set meanwhile, and a call waits for the refresh and is checked against the new set.
test('adoption re-fetches the report in the background; calls wait for it', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host1 = mk();
  await host1.enable(ID);
  const port = host1.runtimeInfo(ID).port;
  const before = await hits(port);
  await writeReport(dir, { hold: true, body: { tools: SET_B } });

  const host2 = mk();
  await host2.init();
  await waitHits(port, before + 1);
  assert.equal((await host2.status(ID)).state, 'starting');
  const typedA = pluginTools(host2).find(x => x.name === `${ID}__typed`);
  assert.deepEqual(typedA?.outputSchema, OUT, 'the cached set A is listed during the refresh');
  const mcpBefore = (await backend(port, '/mcp-hits')).hits;

  await withRouter(host2, async ({ call }) => {
    const pending = call('json', 'typed');
    const flag = settledFlag(pending);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(flag.settled, false, 'the call waits for the refresh');
    await release(port);
    const r = await pending;
    assert.equal(r.result?.structuredContent?.code, 'TOOL_UNAVAILABLE_IN_FORMAT', JSON.stringify(r));
  });
  assert.equal((await host2.status(ID)).state, 'ready');
  assert.deepEqual(toolNames(host2), names(SET_B));
  assert.equal('outputSchema' in pluginTools(host2).find(x => x.name === `${ID}__typed`), false);
  assert.equal((await backend(port, '/mcp-hits')).hits, mcpBefore, 'the refused call never reached the backend');
}));

// PINS (crit 6 failure side): a rejected report on adoption fails the plugin, stops its backend and keeps the cached set.
test('a rejected report on adoption fails the plugin and keeps the cached set', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host1 = mk();
  const { pid } = await host1.enable(ID);
  await removeReport(dir);

  const host2 = mk();
  await host2.init();
  const row = await waitFor(async () => { const r = await host2.status(ID); return r.state !== 'starting' && r; }, { label: 'the refresh settled' });
  assert.equal(row.state, 'failed');
  assert.match(row.crashTail, /^tools report rejected: tools report answered HTTP 404/);
  await waitFor(() => !pidAlive(pid), { label: 'the adopted backend was stopped' });
  assert.deepEqual(toolNames(host2), names(SET_A));
}));

// PINS (concurrency): a Stop landing during the adoption refresh wins — stopped, not failed, cache unwritten.
test('a stop during the adoption refresh leaves the plugin stopped and the cache untouched', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host1 = mk();
  const { pid } = await host1.enable(ID);
  const port = host1.runtimeInfo(ID).port;
  const before = await hits(port);
  await writeReport(dir, { hold: true, body: { tools: SET_B } });

  const warned = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warned.push(a.join(' ')); };
  try {
    const host2 = mk();
    await host2.init();
    await waitHits(port, before + 1);
    await host2.stop(ID);
    await waitFor(() => !pidAlive(pid), { label: 'the backend was stopped' });
    const msg = await waitFor(() => warned.find(w => w.includes(`refreshing ${ID}'s tools after adoption failed`)), { label: 'the refresh settled' });
    assert.match(msg, /was stopped while starting/);
    assert.equal((await host2.status(ID)).state, 'stopped');
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual((await readToolsJson())[ID].tools.map(x => x.name), SET_A.map(x => x.name));
}));

// PINS (crit 7): a reported tool behaves exactly like a static one — json gating, structured replies, reply
// validation, argument validation before forwarding, audience, and run_code exposure.
test('reported tools have parity with static tools', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: [
    tool('typed', { outputSchema: OUT }), ECHO, tool('cond', { audience: 'conductor' }), tool('typed-bad', { outputSchema: OUT }),
  ] } });
  const host = mk();
  await host.enable(ID);
  const port = host.runtimeInfo(ID).port;
  await withRouter(host, async ({ rpc, call, rest }) => {
    const jsonListed = (await rpc('json', 'tools/list', {})).result.tools.map(x => x.name);
    assert.ok(jsonListed.includes(`${ID}__typed`));
    assert.equal(jsonListed.includes(`${ID}__echo`), false, 'an untyped tool is text-only');

    assert.equal((await call('json', 'echo', { message: 'x' })).error?.data?.code, 'TOOL_UNAVAILABLE_IN_FORMAT');
    const typed = await call('json', 'typed');
    assert.deepEqual(typed.result?.structuredContent, { ok: true }, JSON.stringify(typed));
    const bad = await call('json', 'typed-bad');
    assert.equal(bad.result?.structuredContent?.code, 'PLUGIN_REPLY_INVALID', JSON.stringify(bad));

    const mcpBefore = (await backend(port, '/mcp-hits')).hits;
    const unknownArg = await call('json', 'typed', { bogus: 1 });
    assert.equal(unknownArg.error?.data?.code ?? unknownArg.result?.structuredContent?.code, 'ARGS_INVALID', JSON.stringify(unknownArg));
    assert.equal((await backend(port, '/mcp-hits')).hits, mcpBefore, 'refused before forwarding');

    const cond = pluginTools(host).find(x => x.name === `${ID}__cond`);
    await assert.rejects(cond.handler({}, { callerId: null, format: 'text', callerKind: 'worker' }), e => e.code === 'TOOL_UNAVAILABLE_TO_CALLER');

    const described = await rest('run_code', { code: `return await cc.describe_tools({ namespace: '${ID}' })` });
    assert.equal(typeof described.body.result, 'string', JSON.stringify(described));
    assert.ok(JSON.parse(described.body.result).map(e => e.name).includes(`${ID}__typed`), JSON.stringify(described.body));
    const ran = await rest('run_code', { code: `return await cc.${ID}.typed({})` });
    assert.deepEqual(JSON.parse(ran.body.result), { ok: true }, JSON.stringify(ran.body));
  }, { cwd: dir });
}));

// PINS (A1): enabling a dynamic plugin with no cached set awaits one learning start.
test('enable: a dynamic plugin with no cached set is started once to learn its tools', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk();
  const row = await host.enable(ID);
  assert.equal(row.state, 'ready');
  assert.ok(pidAlive(row.pid));
  assert.deepEqual(toolNames(host), names(SET_A));
}));

// PINS (A1): enabling a dynamic plugin that already has a cached set is start-neutral, and lists the set at once.
test('enable: a dynamic plugin with a cached set is start-neutral', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk();
  await host.enable(ID);
  await host.stop(ID);
  await host.disable(ID);
  const row = await host.enable(ID);
  assert.equal(row.state, 'stopped');
  assert.equal(row.pid, null);
  assert.equal(host.runtimeInfo(ID).port, null, 'no runtime record');
  assert.deepEqual(toolNames(host), names(SET_A));
}));

// PINS (A1): enabling a static plugin stays start-neutral.
test('enable: a static plugin is start-neutral', async () => {
  const fixture = await readFixtureManifest();
  await scenario(async ({ mk }) => {
    const host = mk();
    const row = await host.enable('fake-plugin');
    assert.equal(row.state, 'stopped');
    assert.equal(row.pid, null);
    assert.equal(host.runtimeInfo('fake-plugin').port, null);
  }, { manifest: fixture });
});

// PINS (A1 + no silent empty listing): a failed learning start never rejects enable; the row shows the failure and the
// "no tools received yet" warning.
test('enable: a failed learning start resolves with a failed row and the tools-pending warning', () => scenario(async ({ mk }) => {
  const host = mk();
  const row = await host.enable(ID);
  assert.equal(row.enabled, true);
  assert.equal(row.state, 'failed');
  assert.match(row.crashTail, /tools report answered HTTP 404/);
  assert.ok(row.warnings.includes(TOOLS_PENDING), JSON.stringify(row.warnings));
  assert.deepEqual(toolNames(host), []);
}));

// PINS (toolsPending lifecycle): the warning clears once a start succeeds.
test('the tools-pending warning clears after a successful start', () => scenario(async ({ dir, mk }) => {
  const host = mk();
  assert.ok((await host.enable(ID)).warnings.includes(TOOLS_PENDING));
  await writeReport(dir, { body: { tools: SET_A } });
  const row = await host.start(ID);
  assert.equal(row.state, 'ready');
  assert.equal(row.warnings.includes(TOOLS_PENDING), false);
}));

// PINS (concurrency): a Stop landing while the report is in flight wins — the starter gets a 409, the plugin stays
// stopped (not failed), and nothing is cached.
test('a stop during the tools report: 409 for the starter, stopped, nothing cached', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { hold: true, body: { tools: SET_A } });
  const host = mk();
  const enabling = host.enable(ID);
  const port = await portOf(host);
  await waitHits(port, 1);
  const starting = host.ensureStarted(ID).then(() => null, e => e);
  await host.stop(ID);
  const err = await starting;
  assert.equal(err?.statusCode, 409, String(err));
  assert.match(err.message, /was stopped while starting/);
  assert.equal((await enabling).state, 'stopped', 'a completed stop is never followed by a starting row');
  assert.equal((await host.status(ID)).state, 'stopped');
  assert.equal(ID in await readToolsJson(), false);
}));

// PINS (concurrency): concurrent starts share one spawn and one report fetch.
test('concurrent starts share one report fetch', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk();
  await host.enable(ID);
  await host.stop(ID);
  await writeReport(dir, { hold: true, body: { tools: SET_A } });
  const a = host.ensureStarted(ID);
  const b = host.ensureStarted(ID);
  const port = await portOf(host);
  await waitHits(port, 1);
  await release(port);
  await Promise.all([a, b]);
  assert.equal(await hits(port), 1);
}));

// ── Stop ownership ──────────────────────────────────────────────────────────
// A Stop, Disable or stopAll takes ownership of the plugin from any start in
// flight. The superseded attempt changes nothing after that — not the status,
// not the cache — and stops being the start a new caller joins.

// PINS (A1): a stop during a held report retires that start; a fresh start() spawns a new backend instead of joining
// the dead attempt (the old backend ignores SIGTERM, so its held response is still deliverable afterwards).
test('a stop during a held report: a fresh start() starts the backend', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { hold: true, ignoreTerm: true, body: { tools: SET_A } });
  const host = mk();
  const enabling = host.enable(ID);
  const oldPort = await portOf(host);
  await waitHits(oldPort, 1);
  await host.stop(ID);
  assert.equal((await host.status(ID)).state, 'stopped');

  await writeReport(dir, { body: { tools: SET_B } });
  const starting = host.start(ID);
  await release(oldPort).catch(() => {});
  const row = await starting;
  assert.equal(row.state, 'ready');
  assert.notEqual(row.port, oldPort, 'a new backend');
  assert.deepEqual(toolNames(host), names(SET_B));
  await enabling;
}));

// PINS (A1, adopt side): a stop during the adoption refresh retires it; a fresh start() starts a new backend.
test('a stop during the adoption refresh: a fresh start() starts the backend', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host1 = mk();
  await host1.enable(ID);
  const oldPort = host1.runtimeInfo(ID).port;
  const before = await hits(oldPort);
  await writeReport(dir, { hold: true, ignoreTerm: true, body: { tools: SET_B } });

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const host2 = mk();
    await host2.init();
    await waitHits(oldPort, before + 1);
    await host2.stop(ID);
    await writeReport(dir, { body: { tools: SET_B } });
    const starting = host2.start(ID);
    await release(oldPort).catch(() => {});
    const row = await starting;
    assert.equal(row.state, 'ready');
    assert.notEqual(row.port, oldPort);
    assert.deepEqual(toolNames(host2), names(SET_B));
  } finally {
    console.warn = origWarn;
  }
}));

// PINS (success-path guards + cache decision): a report that arrived, but whose commit a Stop preempted — before the
// commit, or while tools.json is being written — is not cached, in memory or on disk; the starter gets 409, stopped.
test('a stop landing at the tools commit: 409, stopped, cache unchanged', async t => {
  for (const seam of ['beforeToolsCommit', 'afterToolsWrite']) {
    await t.test(seam, () => scenario(async ({ dir, mk }) => {
      let hook = null;
      await writeReport(dir, { body: { tools: SET_A } });
      const host = mk({ _seams: { [seam]: async () => { const h = hook; hook = null; await h?.(); } } });
      await host.enable(ID);
      await writeReport(dir, { body: { tools: SET_B } });
      hook = () => host.stop(ID);

      const err = await host.restart(ID).then(() => null, e => e);
      assert.equal(err?.statusCode, 409, String(err));
      assert.match(err.message, /was stopped while starting/);
      assert.equal(hook, null, 'the seam ran');
      assert.equal((await host.status(ID)).state, 'stopped');
      assert.deepEqual(toolNames(host), names(SET_A), 'in memory: unchanged');
      assert.deepEqual((await readToolsJson())[ID].tools.map(x => x.name), SET_A.map(x => x.name), 'on disk: unchanged');
    }));
  }
});

// PINS (A3): a Stop landing while a rejected report's own stop runs wins — 409 and stopped, never failed/502.
test('a stop during the rejection path\'s own stop: 409, stopped, not failed', () => scenario(async ({ dir, mk }) => {
  let hook = null;
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk({ _seams: { afterRejectStop: async () => { const h = hook; hook = null; await h?.(); } } });
  await host.enable(ID);
  await removeReport(dir);
  hook = () => host.stop(ID);

  const err = await host.restart(ID).then(() => null, e => e);
  assert.equal(hook, null, 'the seam ran');
  assert.equal(err?.statusCode, 409, String(err));
  const row = await host.status(ID);
  assert.equal(row.state, 'stopped');
  assert.doesNotMatch(row.crashTail ?? '', /tools report rejected/);
}));

// PINS (A2): a spawned child that exits while its report is held is a crash — 502 "failed to start", `crashed`, the
// child's exit in the tail — never a user stop (409) or a rejected report, whichever of the socket close and the exit
// event cc sees first.
test('a child crash during a held report is a crash, every time', async t => {
  for (const round of [1, 2, 3]) {
    await t.test(`round ${round}`, () => scenario(async ({ dir, mk }) => {
      await writeReport(dir, { body: { tools: SET_A } });
      const host = mk();
      const first = await host.enable(ID);
      await writeReport(dir, { hold: true, body: { tools: SET_B } });
      const restarting = host.restart(ID).then(() => null, e => e);
      const port = await waitFor(() => { const p = host.runtimeInfo(ID).port; return p !== first.port && p; }, { label: 'the new backend' });
      await waitHits(port, 1);
      await backend(port, '/exit?code=3');

      const err = await restarting;
      assert.equal(err?.statusCode, 502, String(err));
      assert.match(err.message, /failed to start/);
      assert.doesNotMatch(err.message, /tools report was rejected/);
      const row = await host.status(ID);
      assert.equal(row.state, 'crashed');
      assert.match(row.crashTail, /exited \(code=3/);
      assert.deepEqual(toolNames(host), names(SET_A), 'the cache is kept');
    }));
  }
});

// PINS (round 2, C): a broken report connection to a spawned backend that stays alive is a rejected report once the
// exit grace runs out — 502 naming the unreachable report, `failed`, the backend stopped — never a hang.
test('a broken report connection from a live backend is rejected after the exit grace', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk({ _reportExitGraceMs: 200 });
  const first = await host.enable(ID);
  await writeReport(dir, { breakConnection: true });

  const err = await host.restart(ID).then(() => null, e => e);
  assert.equal(err?.statusCode, 502, String(err));
  assert.match(err.message, /its tools report was rejected — tools report unreachable/);
  const row = await host.status(ID);
  assert.equal(row.state, 'failed');
  assert.match(row.crashTail, /^tools report rejected: tools report unreachable/);
  const pidB = await waitFor(async () => (await host.status(ID)).exits.find(e => e.pid !== first.pid)?.pid, { label: 'the rejected run exited' });
  assert.equal(pidAlive(pidB), false, 'the live backend was stopped');
  assert.deepEqual(toolNames(host), names(SET_A));
}));

// PINS (round 2, C): a Stop during the exit grace ends the wait at once — 409 and `stopped` while the backend (which
// ignores SIGTERM) is still alive, so the wait ended on the stop, not on the backend's exit or the grace timer.
test('a stop during the exit grace: 409 at once, stopped', () => scenario(async ({ dir, mk }) => {
  let hook = null;
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk({ _reportExitGraceMs: 60_000, _seams: { exitGraceStarted: async () => { const h = hook; hook = null; await h?.(); } } });
  await host.enable(ID);
  await writeReport(dir, { breakConnection: true, ignoreTerm: true });
  let pid = null;
  hook = async () => { pid = (await host.status(ID)).pid; await host.stop(ID); };

  const err = await host.restart(ID).then(() => null, e => e);
  assert.equal(err?.statusCode, 409, String(err));
  assert.match(err.message, /was stopped while starting/);
  assert.ok(pid, 'the seam ran');
  assert.equal(pidAlive(pid), true, 'the backend has not exited yet: the stop ended the wait');
  const row = await host.status(ID);
  assert.equal(row.state, 'stopped');
  assert.doesNotMatch(row.crashTail ?? '', /tools report rejected/);
}));

// PINS (round 2, S4): a reported tool whose name is also a runCode member of the plugin is a rejected report, end to
// end — the start fails and the reason names the collision.
test('a reported tool colliding with a runCode member fails the start', async () => {
  const manifest = { ...await dynManifest({ timeoutMs: 10_000 }), runCode: { module: 'server.mjs', members: [{ name: 'echo', description: 'd', inputSchema: { type: 'object' } }] } };
  await scenario(async ({ dir, mk }) => {
    await writeReport(dir, { body: { tools: SET_A } });
    const host = mk();
    const row = await host.enable(ID);
    assert.equal(row.state, 'failed');
    assert.match(row.crashTail, /^tools report rejected: tools report invalid: .*'echo' is also a runCode member/);
    assert.deepEqual(toolNames(host), []);
  }, { manifest });
});

// PINS (round 2, S7): an empty reported set is a received set — a stopped plugin that cached `[]` has no
// tools-pending warning.
test('a stopped plugin with a cached empty set has no tools-pending warning', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: [] } });
  const host = mk();
  assert.equal((await host.enable(ID)).state, 'ready');
  const row = await host.stop(ID);
  assert.equal(row.state, 'stopped');
  assert.equal(row.warnings.includes(TOOLS_PENDING), false, JSON.stringify(row.warnings));
}));

// PINS (round 2, A1): a start superseded after it re-read the manifest installs nothing from that read — 409, and
// the row keeps the manifest it had.
test('a stop after the manifest re-read: 409, the entry keeps its manifest', () => scenario(async ({ dir, mk }) => {
  let hook = null;
  await writeReport(dir, { body: { tools: SET_A } });
  const host = mk({ _seams: { afterReadManifest: async () => { const h = hook; hook = null; await h?.(); } } });
  await host.enable(ID);
  await host.stop(ID);
  const file = path.join(dir, 'conductor.plugin.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), name: 'Renamed' }));
  hook = () => host.stop(ID);

  const err = await host.start(ID).then(() => null, e => e);
  assert.equal(hook, null, 'the seam ran');
  assert.equal(err?.statusCode, 409, String(err));
  const row = await host.status(ID);
  assert.equal(row.state, 'stopped');
  assert.equal(row.name, 'Dynamic', 'the superseded read was not installed');
}));

// PINS (round 2, A1): a start superseded after a failed spawn has cleared its record records no crash — 409,
// `stopped`, no crash tail — on both failure branches.
test('a stop after a failed start clears its record: 409, stopped, no crash recorded', async t => {
  const cases = [
    ['the backend exits before readiness', async (dir) => {
      const file = path.join(dir, 'conductor.plugin.json');
      const m = JSON.parse(await fs.readFile(file, 'utf8'));
      await fs.writeFile(file, JSON.stringify({ ...m, backend: { ...m.backend, start: 'node crash.mjs' } }));
    }],
    ['the spawn itself throws', async (_dir, ctl) => { ctl.refuse = true; }],
  ];
  for (const [name, breakStart] of cases) {
    await t.test(name, () => scenario(async ({ dir, mk }) => {
      let hook = null;
      const ctl = { refuse: false };
      await writeReport(dir, { body: { tools: SET_A } });
      const host = mk({
        _seams: { afterCrashClear: async () => { const h = hook; hook = null; await h?.(); } },
        _supervisorOpts: { _spawn: (...a) => { if (ctl.refuse) throw new Error('spawn refused'); return spawn(...a); } },
      });
      await host.enable(ID);
      await host.stop(ID);
      await breakStart(dir, ctl);
      hook = () => host.stop(ID);

      const err = await host.start(ID).then(() => null, e => e);
      assert.equal(hook, null, 'the seam ran');
      assert.equal(err?.statusCode, 409, String(err));
      const row = await host.status(ID);
      assert.equal(row.state, 'stopped');
      assert.equal(row.crashTail, null, 'no crash recorded');
    }));
  }
});

// PINS (round 2, A2 + S2/S3): a Stop landing while the supervisor is between the spawn and its return kills the child
// at once; a fresh start() neither joins the retired attempt's 409 nor spawns before it settles, and the retired
// attempt cannot stop the newer child.
test('a stop in the spawn window: the child dies at once, a fresh start waits and then spawns its own', () => scenario(async ({ dir, mk }) => {
  await writeReport(dir, { body: { tools: SET_A } });
  const pids = [];
  let gate = null;
  const host = mk({ _supervisorOpts: { _afterSpawn: async (_id, pid) => { pids.push(pid); const g = gate; if (g) await g.promise; } } });
  await host.enable(ID);
  await host.stop(ID);

  const parked = gate = deferred();
  const first = host.start(ID).then(() => null, e => e);
  const oldPid = await waitFor(() => pids[1], { label: 'the second spawn' });
  await host.stop(ID);
  await waitFor(() => !pidAlive(oldPid), { label: 'the parked child was killed by the stop' });
  gate = null;

  const fresh = host.start(ID);
  const freshFlag = settledFlag(fresh);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(freshFlag.settled, false, 'the fresh start waits for the retired attempt');
  assert.equal(pids.length, 2, 'and spawns nothing meanwhile');

  parked.resolve();
  const err = await first;
  assert.equal(err?.statusCode, 409, String(err));
  const row = await fresh;
  assert.equal(row.state, 'ready');
  assert.equal(pids.length, 3);
  assert.equal(row.pid, pids[2]);
  assert.ok(pidAlive(pids[2]), 'the retired attempt did not stop the newer child');
}));

// PINS: an install whose setup failed leaves a dynamic plugin with no tools; a successful setup re-run learns them.
test('a successful setup re-run learns the tools a failed install setup left unreported', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const libraryDir = path.join(orchStoreRoot(), 'plugins', 'library');
    await fs.mkdir(libraryDir, { recursive: true });
    await fs.writeFile(path.join(libraryDir, 'dyn.json'), JSON.stringify(
      { id: 'dyn', name: 'Dyn', repo: `https://example.com/org/${PROJECT}`, postClone: 'setup-deps' }));
    const manifest = await dynManifest({ timeoutMs: 10_000 });
    let fail = true;
    const lib = createPluginLibrary({
      pluginHost: host,
      _cloneImpl: async (_url, dir) => {
        await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(manifest));
        await removeReport(dir);
        return { code: 0, stdout: '', stderr: '' };
      },
      // The report file stands in for the dependencies the setup installs.
      _runHookImpl: async (_command, cwd) => {
        if (fail) return { code: 1, output: 'boom' };
        await writeReport(cwd, { body: { tools: SET_A } });
        return { code: 0, output: '' };
      },
    });
    await lib.install('dyn');
    const rowOf = async () => (await host.list()).find(r => r.id === ID);
    assert.equal((await rowOf()).state, 'failed');
    assert.equal((await rowOf()).setup.state, 'failed');
    assert.deepEqual(toolNames(host), []);

    fail = false;
    await lib.setup('dyn');
    assert.equal((await rowOf()).setup.state, 'ok');
    assert.deepEqual(toolNames(host), names(SET_A));
  } finally {
    await stopHosts(host);
    await env.restore();
  }
});
