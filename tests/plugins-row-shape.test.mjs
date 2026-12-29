import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createPluginHost } from '../src/plugins/registry.ts';
import { makePluginRoot, readFixtureManifest, stopHosts } from './plugin-helpers.mjs';

// Characterization pin for the PluginRow view-model — the projection
// describeRow() builds, serialized verbatim by GET /api/plugins and consumed
// field-by-field by web/src/features/settings/PluginsSection.tsx and the app
// switcher (web/src/features/views/plugins.ts + AppSwitcher.tsx).
//
// Five of these fields (name, version, frontendPath, startedAt, crashTail) have
// no other assertion in the suite against a real host row, yet the Plugins
// section renders crashTail and the app switcher renders `navLabel || name`.
// A field dropped by a refactor would ship as a blank UI
// panel with every test still green.
//
// HAND-TYPED on purpose — deriving the expectation from the row itself would
// pass against any shape.
const ROW_FIELDS = [
  'activeVersion',
  'autoStart',
  'category',
  'conventions',
  'crashTail',
  'enabled',
  'errors',
  'exits',
  'frontendKeepAlive',
  'frontendPath',
  'gitHead',
  'hasBackend',
  'hasFrontend',
  'hasMcp',
  'icon',
  'id',
  'localOnly',
  'manifestSource',
  'menuItems',
  'name',
  'navLabel',
  'pid',
  'playbooks',
  'port',
  'project',
  'roles',
  'setup',
  'stale',
  'startedAt',
  'state',
  'system',
  'version',
  'warnings',
];

test('a discovered (never-enabled) row carries the full PluginRow field set', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    const row = (await host.list()).find(r => r.id === 'fake-plugin');
    assert.ok(row, 'the fixture plugin is discovered');
    assert.equal(row.state, 'discovered');
    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS,
      'the PluginRow projection changed — web/src/features/settings/PluginsSection.tsx and web/src/features/views/plugins.ts read these by name');
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('a running row carries the same field set, with the UI-read fields populated', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    await host.enable('fake-plugin');
    await host.ensureStarted('fake-plugin');
    const row = await host.status('fake-plugin');

    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS,
      'no field may appear or disappear with lifecycle state');

    // The five fields nothing else asserts on a real row, plus the healthy-state
    // crashTail contract the Plugins section branches on.
    assert.equal(row.state, 'ready');
    assert.equal(row.name, 'Fake Plugin');
    assert.equal(row.version, '1.0.0');
    assert.equal(row.frontendPath, '/');
    assert.equal(row.frontendKeepAlive, false);
    assert.equal(row.navLabel, 'Fake');
    assert.equal(row.hasMcp, true);
    assert.deepEqual(row.menuItems, []);
    assert.equal(row.icon, null);
    assert.equal(row.hasBackend, true);
    assert.equal(row.hasFrontend, true);
    assert.equal(typeof row.startedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(row.startedAt)), 'startedAt parses as a date');
    assert.ok(row.pid, 'pid is populated while running');
    assert.ok(row.port, 'port is populated while running');
    assert.equal(row.stale, false);
    assert.equal(row.crashTail, null, 'a healthy row reports no crash tail');
    assert.deepEqual(row.exits, [], 'a fresh row has no exit history');
  } finally {
    await stopHosts(host);
    await env.restore();
  }
});

test('frontendKeepAlive mirrors the manifest\'s frontend.keepAlive', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const manifest = await readFixtureManifest();
    manifest.frontend.keepAlive = true;
    await env.addPluginProject('aplug', { manifest });
    const row = await host.status('fake-plugin');
    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS);
    assert.equal(row.frontendKeepAlive, true);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('menuItems mirrors the manifest\'s validated entries', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const manifest = await readFixtureManifest();
    manifest.menuItems = [
      { label: '  Board  ', scope: 'project', path: '/board' },
      { label: 'Diff', scope: 'worktree', path: '/diff' },
    ];
    await env.addPluginProject('aplug', { manifest });
    const row = await host.status('fake-plugin');
    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS);
    assert.deepEqual(row.menuItems, [
      { label: 'Board', scope: 'project', path: '/board' },
      { label: 'Diff', scope: 'worktree', path: '/diff' },
    ]);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('icon mirrors the manifest\'s frontend.icon', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const manifest = await readFixtureManifest();
    manifest.frontend = { ...manifest.frontend, icon: 'square-kanban' };
    await env.addPluginProject('aplug', { manifest });
    const row = await host.status('fake-plugin');
    assert.equal(row.icon, 'square-kanban');
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('icon: only the winning row of a duplicate id carries it', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const winner = await readFixtureManifest();
    winner.frontend = { ...winner.frontend, icon: 'package' };
    const loser = await readFixtureManifest();
    loser.frontend = { ...loser.frontend, icon: 'git-branch' };
    await env.addPluginProject('aplug', { manifest: winner });
    await env.addPluginProject('bdup', { manifest: loser });
    await host.enable('fake-plugin');
    const rows = Object.fromEntries((await host.list()).map(r => [r.project, r]));
    assert.equal(rows.bdup.state, 'conflict');
    assert.equal(rows.bdup.enabled, true, 'fixture check: the conflict row reads the shared id\'s enabled flag');
    assert.equal(rows.aplug.icon, 'package', 'positive control: the winning row carries its icon');
    assert.equal(rows.bdup.icon, null);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('category mirrors the manifest\'s frontend.category', async () => {
  // Invariant: I1
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const manifest = await readFixtureManifest();
    manifest.frontend = { ...manifest.frontend, category: 'Planning' };
    await env.addPluginProject('aplug', { manifest });
    const row = await host.status('fake-plugin');
    assert.equal(row.category, 'Planning');
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('category is null when the manifest declares none', async () => {
  // Invariant: I1
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    await env.addPluginProject('aplug');
    const row = await host.status('fake-plugin');
    assert.equal(row.category, null);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('category: only the winning row of a duplicate id carries it', async () => {
  // Invariant: I1
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const winner = await readFixtureManifest();
    winner.frontend = { ...winner.frontend, category: 'Planning' };
    const loser = await readFixtureManifest();
    loser.frontend = { ...loser.frontend, category: 'Review' };
    await env.addPluginProject('aplug', { manifest: winner });
    await env.addPluginProject('bdup', { manifest: loser });
    await host.enable('fake-plugin');
    const rows = Object.fromEntries((await host.list()).map(r => [r.project, r]));
    assert.equal(rows.bdup.state, 'conflict');
    assert.equal(rows.bdup.enabled, true, 'fixture check: the conflict row reads the shared id\'s enabled flag');
    assert.equal(rows.aplug.category, 'Planning', 'positive control: the winning row carries its category');
    assert.equal(rows.bdup.category, null);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

const WARNING = (name) => `'frontend.icon' "${name}" is not a built-in icon of this cc; the generic plug is shown`;

test('an ok plugin with an unknown icon shows no icon, is not invalid, and carries the warning', async () => {
  // Invariant: I9
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const manifest = await readFixtureManifest();
    manifest.frontend = { ...manifest.frontend, icon: 'rocket-ship' };
    await env.addPluginProject('aplug', { manifest });
    const row = await host.status('fake-plugin');
    assert.equal(row.state, 'discovered', 'fixture check: the plugin is usable, not invalid');
    assert.equal(row.icon, null);
    assert.deepEqual(row.warnings, [WARNING('rocket-ship')]);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('a start that re-reads a changed manifest refreshes warnings with it, in both directions', async () => {
  // Invariant: I9 — the row's warnings come from the same manifest as its icon and category
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const bad = await readFixtureManifest();
    bad.frontend = { ...bad.frontend, icon: 'rocket-ship' };
    const dir = await env.addPluginProject('aplug', { manifest: bad });
    assert.deepEqual((await host.status('fake-plugin')).warnings, [WARNING('rocket-ship')], 'fixture check: discovery saw the unknown icon');

    // The active checkout now names a known icon: the old warning must go.
    const fixed = await readFixtureManifest();
    fixed.frontend = { ...fixed.frontend, icon: 'package' };
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(fixed));
    await host.enable('fake-plugin');
    await host.ensureStarted('fake-plugin');
    let row = await host.status('fake-plugin');
    assert.equal(row.icon, 'package', 'fixture check: the row follows the re-read manifest');
    assert.deepEqual(row.warnings, []);

    // And an unknown icon introduced in the running checkout shows its warning.
    await host.stop('fake-plugin');
    const worse = await readFixtureManifest();
    worse.frontend = { ...worse.frontend, icon: 'space-ship' };
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(worse));
    await host.ensureStarted('fake-plugin');
    row = await host.status('fake-plugin');
    assert.equal(row.icon, null, 'fixture check: the row follows the re-read manifest');
    assert.deepEqual(row.warnings, [WARNING('space-ship')]);
  } finally {
    await stopHosts(host);
    await env.restore();
  }
});

test('warnings: only the winning row of a duplicate id carries them', async () => {
  // Invariant: I9
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const winner = await readFixtureManifest();
    winner.frontend = { ...winner.frontend, icon: 'rocket-ship' };
    const loser = await readFixtureManifest();
    loser.frontend = { ...loser.frontend, icon: 'space-ship' };
    await env.addPluginProject('aplug', { manifest: winner });
    await env.addPluginProject('bdup', { manifest: loser });
    await host.enable('fake-plugin');
    const rows = Object.fromEntries((await host.list()).map(r => [r.project, r]));
    assert.equal(rows.bdup.state, 'conflict');
    assert.equal(rows.bdup.enabled, true, 'fixture check: the conflict row reads the shared id\'s enabled flag');
    assert.deepEqual(rows.aplug.warnings, [WARNING('rocket-ship')], 'positive control: the winner carries its warning');
    assert.deepEqual(rows.bdup.warnings, []);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('menuItems: only the winning row of a duplicate id carries them', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost();
  try {
    const items = [{ label: 'Board', scope: 'project', path: '/board' }];
    const winner = await readFixtureManifest();
    winner.menuItems = items;
    const loser = await readFixtureManifest();
    loser.menuItems = [{ label: 'Evil', scope: 'project', path: '/evil' }];
    await env.addPluginProject('aplug', { manifest: winner });
    await env.addPluginProject('bdup', { manifest: loser });
    await host.enable('fake-plugin');
    const rows = Object.fromEntries((await host.list()).map(r => [r.project, r]));
    assert.equal(rows.bdup.state, 'conflict');
    assert.equal(rows.bdup.enabled, true, 'fixture check: the conflict row reads the shared id\'s enabled flag');
    assert.deepEqual(rows.aplug.menuItems, items, 'positive control: the winning row carries its items');
    assert.deepEqual(rows.bdup.menuItems, []);
  } finally {
    await host.stopAll();
    await env.restore();
  }
});

test('crashTail carries the child output after a crash', async () => {
  const env = await makePluginRoot();
  const host = createPluginHost({ _backoffUnitMs: 1 });
  try {
    await env.addPluginProject('crasher', {
      manifest: { id: 'crasher', name: 'Crasher', version: '1', pluginApi: 1, backend: { start: 'node crash.mjs' } },
    });
    await host.enable('crasher');
    await assert.rejects(host.ensureStarted('crasher'));

    const row = await host.status('crasher');
    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS);
    assert.equal(typeof row.crashTail, 'string');
    assert.match(row.crashTail, /boom/, 'the crash tail is what the Plugins section renders as its crash output');
  } finally {
    await stopHosts(host);
    await env.restore();
  }
});
