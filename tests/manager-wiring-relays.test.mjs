// Relays InstanceManager attaches to every Instance it creates
// (src/instances/managerWiring.ts → wireInstance), driven through a real
// manager-created Instance so the production listener is the only bridge.
// Rigs that install their own bridge for an event (tests/cliQueueRig.mjs does
// for `prompts_unblocked`) mask that listener; nothing here does.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');

let ctx, instances;

before(async () => {
  ctx = await bootServer({ scenarioPath: SCENARIO });
  ({ instances } = ctx);
  const created = await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'demo' });
  assert.equal(created.status, 201);
});
after(async () => { await ctx.close(); });
afterEach(async () => { await instances.shutdown(); });

async function spawnIdle() {
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle');
  return inst;
}

// Invariant: an Instance's `prompts_unblocked` (emitted by `_openPrompts`)
// reaches the manager's idle hub for that instance's id, which flushes the
// wake held while its rewrite made prompt() refuse.
test('ending a mutation delivers the wake the hub held for that caller', async () => {
  const caller = await spawnIdle();
  const echoes = [];
  caller.on('event', (ev) => { if (ev.kind === 'user_echo') echoes.push(ev.text); });
  const hub = instances._idleHub;

  const prune = caller.transition.beginPrune();
  assert.equal(caller.transition.blockedBy('prompt') !== null, true, 'premise: prompt() refuses during a prune');
  hub.deliver(caller.id, 'w-gone', { exited: { sessionId: 'ws-gone', code: 1, signal: null } });
  assert.equal(hub._deferredWakes.get(caller.id)?.length, 1, 'premise: the wake is held, not sent');

  caller._openPrompts(prune);
  prune.end();
  assert.equal(hub._deferredWakes.has(caller.id), false, 'the unblock flushed the hold');
  await waitFor(() => echoes.some((t) => t.includes('Worker `ws-gone` EXITED')));
});
