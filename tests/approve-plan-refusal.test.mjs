import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { approvePlan } from '../src/mcp/handlers.ts';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let ctx, baseUrl, instances, home;
before(async () => { ctx = await bootServer({ scenarioPath: path.join(__dirname, 'fixtures', 'scenario-instance.json') }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); await api(baseUrl, 'POST', '/api/projects', { name: 'p' }); });
afterEach(async () => { await instances.shutdown(); await settleSessionWrites(); await rmrf(home); });
async function spawn(mode) {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode, persistent: true });
  const inst = instances.get(r.body.id); await waitFor(() => inst.status === 'idle'); return inst;
}
const HOLD = {
  unarmed: ['OVERAGE_STOPPED_UNARMED', (i) => { i._overageStoppedUnarmed = true; i._overageGate = () => ({ active: true, resetsAt: 1 }); }],
  rewind: ['SESSION_ROTATING', (i) => i._beginMutation('rewind')],
  prune: ['SESSION_ROTATING', (i) => i._beginMutation('prune')],
  'prune, process gone': ['SESSION_ROTATING', async (i) => { i._beginMutation('prune'); i._beginRelaunch(); await i.kill({ graceMs: 50 }); }],
  switch: ['SESSION_SWITCHING_MODEL', (i) => { i._modelSwitch = { from: 'a', to: 'b', fromBackend: 'claude', toBackend: 'ollama' }; i._beginMutation('model_switch'); }],
};
for (const [name, [code, hold]] of Object.entries(HOLD)) test(`approve_plan refuses (${name}) with ${code} and changes nothing`, async () => {
  const cond = await spawn('plan'); const w = await spawn('plan');
  await hold(w);
  const res = await approvePlan({ sessionId: w.sessionId }, { instances, callerId: cond.sessionId }).catch(e => ({ thrown: e.message }));
  assert.equal(res.code, code, JSON.stringify(res)); assert.equal(res.ok, false);
  if (code === 'SESSION_SWITCHING_MODEL') {
    assert.deepEqual([res.from, res.to, res.fromBackend, res.toBackend], ['a', 'b', 'claude', 'ollama']);
  }
  assert.equal(w.mode, 'plan');
  assert.deepEqual(instances.ownedWakeTargetsOf(cond.id), []);
  assert.equal(w.ringSnapshot().filter(e => e.kind === 'user_echo').length, 0);
});
test('approve_plan still approves a worker under a fork hold', async () => {
  const w = await spawn('plan'); w._beginMutation('fork');
  const res = await approvePlan({ sessionId: w.sessionId }, { instances });
  assert.equal(res.mode, 'bypassPermissions');
});
