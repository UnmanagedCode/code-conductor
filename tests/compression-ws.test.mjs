// Compression of /ws (src/compression.ts's WS_DEFLATE), seen from behind a proxy
// that forwards the upgrade the way code-hub's share proxy does.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { startReplayProxy } from './replayProxy.mjs';
import { connectTerminal } from './hostTerminalRows.mjs';
import { expectedLocalTerminalRefusal } from './terminalBattery.mjs';
import { LOCAL_SYSTEM_ID, systemById } from '../src/systems/registry.ts';
import { COMPRESS_MIN_BYTES } from '../src/compression.ts';

const SCENARIO = path.join(import.meta.dirname, 'fixtures', 'scenario-ws.json');
const LARGE = 'compressible snapshot line. '.repeat(COMPRESS_MIN_BYTES / 4);

let ctx, proxy, id, inst;
before(async () => {
  ctx = await bootServer({ scenarioPath: SCENARIO });
  proxy = await startReplayProxy(Number(new URL(ctx.baseUrl).port));
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'a' });
  ({ body: { id } } = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'a', mode: 'bypassPermissions' }));
  await waitFor(() => ctx.instances.get(id).status === 'idle');
  inst = ctx.instances.get(id);
  inst._emitUi({ kind: 'user_echo', text: LARGE });
});
after(async () => { await proxy.close(); await ctx.close(); });

/** A client through the proxy. `raw` holds each message's text, in arrival order. */
async function connect(t, options) {
  const ws = new WebSocket(proxy.wsUrl, options);
  const raw = [];
  ws.on('message', (d) => raw.push(d.toString()));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  t.after(() => ws.terminate());
  const { sent } = proxy.upgrades.at(-1);
  const messages = () => raw.map((s) => JSON.parse(s));
  return {
    ws, raw, messages,
    wire: () => Buffer.concat(sent),
    async subscribe() {
      ws.send(JSON.stringify({ t: 'subscribe', id, reqId: 'sub' }));
      await waitFor(() => messages().some((m) => m.t === 'ack' && m.reqId === 'sub'));
      return raw.find((s) => JSON.parse(s).t === 'snapshot');
    },
  };
}

test('a large snapshot is compressed through the proxy and arrives intact', async (t) => {
  const offering = await connect(t);
  const refusing = await connect(t, { perMessageDeflate: false });
  assert.match(offering.ws.extensions, /permessage-deflate/);
  assert.equal(refusing.ws.extensions, '');
  const compressed = await offering.subscribe();
  const plain = await refusing.subscribe();
  assert.equal(compressed, plain, 'the client offering nothing gets the same snapshot');
  assert.ok(plain.includes(LARGE));
  assert.ok(refusing.wire().length > Buffer.byteLength(plain));
  assert.ok(offering.wire().length < Buffer.byteLength(compressed) / 2, `${offering.wire().length} wire bytes`);
});

test('a small live event crosses in clear text', async (t) => {
  const c = await connect(t);
  await c.subscribe();
  const marker = `marker-${randomBytes(8).toString('hex')}`;
  inst._emitUi({ kind: 'user_echo', text: marker });
  await waitFor(() => c.raw.some((s) => s.includes(marker)));
  assert.ok(c.wire().includes(marker));
});

test('events emitted right after a large snapshot or a large event arrive after it, in order', async (t) => {
  const c = await connect(t);
  const original = inst.reconstructActiveTasks;
  t.after(() => { inst.reconstructActiveTasks = original; });
  let release, entered;
  const held = new Promise((r) => { release = r; });
  const building = new Promise((r) => { entered = r; });
  inst.reconstructActiveTasks = () => { entered(); return held; };
  const subscribed = c.subscribe();
  await building;
  // Held during the build, so flushed in the same tick as the snapshot's send.
  for (const text of ['held-1', 'held-2']) inst._emitUi({ kind: 'user_echo', text });
  release([]);
  await subscribed;
  const live = [`big-${LARGE}`, 'live-1', 'live-2'];
  for (const text of live) inst._emitUi({ kind: 'user_echo', text });
  await waitFor(() => c.messages().some((m) => m.ev?.text === 'live-2'));
  const seen = c.messages().flatMap((m) => (m.t === 'snapshot' ? ['snapshot'] : m.t === 'event' && m.ev.kind === 'user_echo' ? [m.ev.text] : []));
  assert.deepEqual(seen, ['snapshot', 'held-1', 'held-2', ...live]);
});

test('/api/terminal negotiates no extension', async (t) => {
  const sys = await systemById(LOCAL_SYSTEM_ID, null, 'the compression test');
  if (typeof sys.connect === 'function') await sys.connect();
  if (expectedLocalTerminalRefusal(sys) !== null) return t.skip('this configuration has no terminals');
  const cwd = await mkdtemp('cc-compression-terminal-');
  const session = await connectTerminal(ctx.baseUrl, { system: LOCAL_SYSTEM_ID, cwd, cols: 80, rows: 24, argv: ['cat'] });
  assert.ok(session.ws, `the terminal did not open: ${JSON.stringify(session.refused ?? String(session.error))}`);
  t.after(() => session.ws.terminate());
  assert.equal(session.ws.extensions, '');
});
