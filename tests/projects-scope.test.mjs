// Embedding: the Projects-lens host scope's validator and matching rule (shared/projectsScope.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parseProjectsScope, projectInScope } = await import(pathToFileURL(path.join(__dirname, '..', 'shared', 'projectsScope.ts')).href);

const proj = (p, over = {}) => ({ system: 'local', remoteId: null, path: p, ...over });
const scope = (paths, over = {}) => ({ system: 'local', remoteId: null, paths, ...over });

test('parseProjectsScope accepts a well-formed scope and drops unknown fields', () => {
  assert.deepEqual(parseProjectsScope({ system: 'box', remoteId: 'r1', paths: ['/a'], extra: 1 }), { system: 'box', remoteId: 'r1', paths: ['/a'] });
  assert.deepEqual(parseProjectsScope({ system: 'local', remoteId: null, paths: [] }), { system: 'local', remoteId: null, paths: [] });
});

test('parseProjectsScope refuses every malformed shape', async (t) => {
  const ok = { system: 'local', remoteId: null, paths: ['/a'] };
  const bad = {
    'non-object': 'x', null: null, array: [ok], number: 3,
    'missing system': { remoteId: null, paths: [] },
    'empty system': { ...ok, system: '' },
    'non-string system': { ...ok, system: 1 },
    'missing remoteId': { system: 'local', paths: [] },
    'empty remoteId': { ...ok, remoteId: '' },
    'numeric remoteId': { ...ok, remoteId: 2 },
    'missing paths': { system: 'local', remoteId: null },
    'paths not an array': { ...ok, paths: '/a' },
    'non-string path': { ...ok, paths: ['/a', 3] },
    'empty path': { ...ok, paths: ['/a', ''] },
  };
  for (const [name, v] of Object.entries(bad)) await t.test(name, () => assert.equal(parseProjectsScope(v), null));
});

test('projectInScope requires system and remoteId to match exactly, null included', () => {
  const s = scope([], { system: 'box', remoteId: null });
  assert.equal(projectInScope(proj('/a', { system: 'box' }), [], s), true);
  assert.equal(projectInScope(proj('/a'), [], s), false, 'another System');
  assert.equal(projectInScope(proj('/a', { system: 'box', remoteId: 'r1' }), [], s), false, 'a named target is not the default');
  assert.equal(projectInScope(proj('/a', { system: 'box', remoteId: null }), [], scope([], { system: 'box', remoteId: 'r1' })), false);
});

test('empty paths filter by System only', () => {
  assert.equal(projectInScope(proj('/anything'), [], scope([])), true);
  assert.equal(projectInScope(proj(''), [], scope([])), true);
});

test('a project at, under, or above a scope path matches', async (t) => {
  await t.test('at', () => assert.equal(projectInScope(proj('/w/a'), [], scope(['/w/a'])), true));
  await t.test('under', () => assert.equal(projectInScope(proj('/w/a/sub'), [], scope(['/w/a'])), true));
  await t.test('above', () => assert.equal(projectInScope(proj('/w'), [], scope(['/w/a'])), true));
  await t.test('beside', () => assert.equal(projectInScope(proj('/w/b'), [], scope(['/w/a'])), false));
});

test('whole segments only: /a/b and /a/bc never match each other', () => {
  assert.equal(projectInScope(proj('/a/bc'), [], scope(['/a/b'])), false);
  assert.equal(projectInScope(proj('/a/b'), [], scope(['/a/bc'])), false);
  assert.equal(projectInScope(proj('/a/bc/d'), [], scope(['/a/b'])), false);
});

test('trailing and repeated separators are tolerated', () => {
  assert.equal(projectInScope(proj('/a/b/'), [], scope(['/a/b'])), true);
  assert.equal(projectInScope(proj('/a//b'), [], scope(['/a/b///'])), true);
});

test('backslash-separated paths compare by segment', () => {
  assert.equal(projectInScope(proj('C:\\w\\a'), [], scope(['C:\\w\\a\\sub'])), true);
  assert.equal(projectInScope(proj('C:\\w\\a'), [], scope(['C:/w/a'])), true);
  assert.equal(projectInScope(proj('C:\\w\\ab'), [], scope(['C:\\w\\a'])), false);
});

test('a worktree path at, under, or above a scope path matches the project', async (t) => {
  const p = proj('/w/proj');
  await t.test('at', () => assert.equal(projectInScope(p, ['/w/.worktrees/proj/wt'], scope(['/w/.worktrees/proj/wt'])), true));
  await t.test('under', () => assert.equal(projectInScope(p, ['/w/.worktrees/proj/wt'], scope(['/w/.worktrees/proj/wt/sub'])), true));
  await t.test('above: the project\'s worktrees root', () => assert.equal(projectInScope(p, ['/w/.worktrees/proj/wt'], scope(['/w/.worktrees/proj'])), true));
  await t.test('unrelated worktree', () => assert.equal(projectInScope(p, ['/w/.worktrees/other/wt'], scope(['/x'])), false));
});

test('an empty project path (a degraded row) never matches non-empty paths', () => {
  assert.equal(projectInScope(proj(''), [], scope(['/a'])), false);
  assert.equal(projectInScope(proj(''), [''], scope(['/'])), false);
});

test('a root scope path matches every project on its System', () => {
  assert.equal(projectInScope(proj('/w/a'), [], scope(['/'])), true);
  assert.equal(projectInScope(proj('/w/a', { system: 'box' }), [], scope(['/'])), false);
});
