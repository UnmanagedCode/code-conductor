// A control_request that cannot be written fails once, to its caller: it leaves
// no pending entry, and no timer that would later reject a promise nothing holds.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let ctx, baseUrl, instances, home;
before(async () => { ctx = await bootServer({ scenarioPath: path.join(__dirname, 'fixtures', 'scenario-instance.json') }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); await api(baseUrl, 'POST', '/api/projects', { name: 'p' }); });
afterEach(async () => { await instances.shutdown(); await settleSessionWrites(); await rmrf(home); });

test('a control_request to an unwritable process rejects and leaves nothing pending', async (t) => {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'plan', persistent: true });
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle');
  await inst.kill({ graceMs: 50 });

  const set = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const sent = inst._controlRequest({ subtype: 'set_permission_mode', mode: 'plan' });
  const timers = set.mock.calls.map(c => c.result);
  const cleared = new Set(clear.mock.calls.map(c => c.arguments[0]));
  set.mock.restore();
  clear.mock.restore();

  await assert.rejects(sent, /subprocess not writable/);
  assert.equal(inst._pending.size, 0);
  assert.deepEqual(timers.filter(timer => !cleared.has(timer)), [], 'a timer is still armed');
});
