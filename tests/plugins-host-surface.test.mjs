import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPluginHost, WORKSPACE_AUTO_ASSIGN } from '../src/plugins/registry.ts';

// Characterization pin for createPluginHost()'s PUBLIC SURFACE.
//
// The plugin host is the single service layer behind the REST api
// (src/plugins/api.ts), the reverse proxy (src/plugins/proxy.ts), the MCP
// server (src/mcp/server.ts) and four server.ts provider wirings — each of
// which pins a *subset* of it through a structural `…Like` interface. Nothing
// pinned the WHOLE set, so a member silently renamed or dropped by a refactor
// only failed at the one consumer that happened to name it.
//
// The expected list below is HAND-TYPED on purpose. Deriving it from the host
// at runtime (Object.keys compared against Object.keys) passes against any
// surface and pins nothing.
const PUBLIC_MEMBERS = [
  'autoStartAll',
  'backendLog',
  'claudePluginDirs',
  'conventions',
  'disable',
  'enable',
  'ensureStarted',
  'init',
  'linkHandlers',
  'list',
  'notices',
  'playbooks',
  'recordSetup',
  'reportUpstreamFailure',
  'rescan',
  'restart',
  'roles',
  'runCodeMembers',
  'runCodeModule',
  'runtimeInfo',
  'setActiveVersion',
  'setAutoStart',
  'setServerPort',
  'setupRecord',
  'start',
  'status',
  'stop',
  'stopAll',
  'toolsFor',
];

test('createPluginHost() returns exactly the documented member set, all functions', () => {
  const host = createPluginHost();
  assert.deepEqual(Object.keys(host).sort(), PUBLIC_MEMBERS,
    'the plugin host surface changed — every consumer interface in api.ts / proxy.ts / library.ts / mcp/server.ts is pinned to it');
  for (const name of PUBLIC_MEMBERS) {
    assert.equal(typeof host[name], 'function', `${name} must stay a function, not degrade into a property`);
  }
});

// server.ts:21 imports this literal to seed the conductor's own project into
// the same workspace discovery auto-assigns to. It must keep resolving from
// this module.
test('WORKSPACE_AUTO_ASSIGN is exported from registry.ts and is CC-Dev', () => {
  assert.equal(WORKSPACE_AUTO_ASSIGN, 'CC-Dev');
});

// roles() is the one accessor that MUST stay synchronous and init-free:
// server.ts installs the provider (setPluginRolesProvider) BEFORE init(), and
// appSettings.getPluginRoles() calls it synchronously while resolving a
// role→backend binding at spawn time. An `await ensureInit()` added here would
// make every role resolution see a Promise instead of an array — and no other
// test would catch it, because they all call host.list() first.
test('roles() on a never-inited host is synchronous and returns []', () => {
  const host = createPluginHost();
  const out = host.roles();
  assert.equal(typeof out?.then, 'undefined', 'roles() must not return a Promise');
  assert.ok(Array.isArray(out));
  assert.deepEqual(out, []);
});

// playbooks() is the INVERSE of the roles() pin above: it must await discovery
// itself. Its consumer (loadPlaybooks, via setPluginPlaybooksProvider) runs on
// every governed MCP call and resume, and one landing at boot before anything
// has called list() would otherwise see no plugin playbooks and refuse a good
// binding PLAYBOOK_UNKNOWN.
test('playbooks() on a never-inited host returns a Promise and resolves to the enabled plugin\'s records without a prior list()', async () => {
  const { makePluginRoot } = await import('./plugin-helpers.mjs');
  const { promises: fs } = await import('node:fs');
  const path = await import('node:path');
  const env = await makePluginRoot();
  try {
    const dir = await env.addPluginProject('bootpb', {
      manifest: { id: 'bootpb', name: 'Boot', version: '1.0.0', pluginApi: 1, playbooks: [{ slug: 'flow', file: 'flow.json' }] },
      withFixtureFiles: false,
    });
    await fs.writeFile(path.join(dir, 'flow.json'), '{}');
    // Enable through one host, then read through a FRESH one — the boot shape:
    // the enable is persisted, discovery has not run in this process.
    const first = createPluginHost();
    await first.list();
    await first.enable('bootpb');
    await first.stopAll();

    const host = createPluginHost();
    const out = host.playbooks();
    assert.equal(typeof out?.then, 'function', 'playbooks() must return a Promise');
    assert.deepEqual((await out).map(r => r.id), ['bootpb/flow']);
    await host.stopAll();
  } finally {
    await env.restore();
  }
});

// notices() hands out a copy; the caller (GET /api/plugins) must not be able
// to mutate the host's own load-notice list.
test('notices() returns a fresh array each call', () => {
  const host = createPluginHost();
  const first = host.notices();
  assert.deepEqual(first, []);
  first.push({ file: 'bogus.json', reason: 'injected by the test', backup: null });
  assert.deepEqual(host.notices(), [], 'mutating a returned notices array must not reach the host');
});
