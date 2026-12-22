// A write to the CLI's stdin can fail (EPIPE): the CLI died and its 'exit' has
// not arrived yet, or it closed stdin and lives on. No launch lets that throw, and
// each says so once in its transcript unless it is being stopped. When the CLI did
// die, the exit that follows rejects pending control requests.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';

const launcher = new ControllableLauncher();
let ctx, baseUrl, instances, home;
before(async () => { ctx = await bootServer({ claudeLauncher: launcher }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); await api(baseUrl, 'POST', '/api/projects', { name: 'p' }); });
afterEach(async () => { await instances.shutdown(); await settleSessionWrites(); await rmrf(home); });

test('an error on stdin does not throw, on a first launch or a respawn', async () => {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'plan', persistent: true });
  const inst = instances.get(r.body.id);
  for (const launch of ['first launch', 'respawn']) {
    if (launch === 'respawn') await instances.respawn(inst.id);
    await waitFor(() => inst.status === 'idle');
    const child = launcher.last;
    const pending = inst.setMode('bypassPermissions');
    assert.doesNotThrow(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), launch);
    child.crash('boom');
    await assert.rejects(pending, /subprocess exited/, launch);
    await waitFor(() => inst.status === 'crashed');
  }
});

const epipe = (child) => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
const reported = (inst) => inst.ringSnapshot()
  .filter(e => e.kind === 'system' && e.subtype === 'stderr' && /EPIPE/.test(e.data.line));

async function live() {
  const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'plan', persistent: true });
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle');
  return { inst, child: launcher.last };
}

test('a stdin error on a live session is reported once in its transcript', async () => {
  const { inst, child } = await live();
  epipe(child);
  epipe(child);
  assert.equal(reported(inst).length, 1);
});

test('a stdin error during a deliberate stop is not reported', async () => {
  const { inst, child } = await live();
  const stopped = inst.kill({ graceMs: 50 });
  epipe(child);
  await stopped;
  assert.equal(reported(inst).length, 0);
});

test('a late stdin error from a replaced process is not reported', async () => {
  const { inst, child } = await live();
  child.crash('boom');
  await waitFor(() => inst.status === 'crashed');
  await instances.respawn(inst.id);
  await waitFor(() => inst.status === 'idle');
  epipe(child);
  assert.equal(reported(inst).length, 0);
});
