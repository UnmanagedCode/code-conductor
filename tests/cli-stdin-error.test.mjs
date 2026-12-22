// A CLI that has died can still be written to until its 'exit' arrives, and the
// write then surfaces as an 'error' on stdin (EPIPE). Every launch swallows it:
// the exit that follows reports the death and rejects pending control requests.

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
