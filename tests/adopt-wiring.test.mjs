// src/adoptWiring.ts: the local-only git wiring adopt_project adds — the
// info/exclude entries and the seeded post-worktree-create hook.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import { projectStoreDir } from '../src/projects.ts';
import { localSystem } from '../src/systems/registry.ts';
import {
  ADOPT_EXCLUDES, withExcludeEntries, ensureExcludeEntries, seedWorktreeHook, wireAdoptedTree,
} from '../src/adoptWiring.ts';

const HOOK_ASSET = path.resolve(import.meta.dirname, '..', 'src', 'adoptedWorktreeHook.sh');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

let home, repo;
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  repo = path.join(home, 'repo');
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repo, 'README.md'), '# r\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});
afterEach(async () => { await rmrf(home); });

const excludeOf = (dir) => path.resolve(dir, git(dir, 'rev-parse', '--git-path', 'info/exclude').trim());

// INVARIANT: the pure exclude edit appends exactly what is missing, one per
// line, and answers null when there is nothing to write.
test('withExcludeEntries: appends only the missing entries, repairs a missing final newline, null when complete', () => {
  assert.equal(withExcludeEntries(null, ADOPT_EXCLUDES), ADOPT_EXCLUDES.map(e => `${e}\n`).join(''));
  assert.equal(withExcludeEntries('*.log', ['/a']), '*.log\n/a\n');
  assert.equal(withExcludeEntries('*.log\n/a\n', ['/a', '/b']), '*.log\n/a\n/b\n');
  assert.equal(withExcludeEntries('/a\r\n', ['/a']), null);
  assert.equal(withExcludeEntries(ADOPT_EXCLUDES.join('\n') + '\n', ADOPT_EXCLUDES), null);
});

// INVARIANT: the entries carry no trailing slash, so they also match the
// symlinks the worktree hook creates.
test('ADOPT_EXCLUDES are anchored names with no trailing slash', () => {
  for (const e of ADOPT_EXCLUDES) {
    assert.match(e, /^\/[^/]+$/);
  }
  assert.deepEqual([...ADOPT_EXCLUDES].sort(), ['/.code-conductor', '/CLAUDE.local.md', '/CONVENTIONS.md']);
});

// INVARIANT: run from a linked worktree, the write lands in the COMMON dir's
// info/exclude (the one every worktree honours), and a second run writes nothing.
test('ensureExcludeEntries from a linked worktree writes the common info/exclude, once', async () => {
  const wt = path.join(home, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'b', wt);
  await ensureExcludeEntries(localSystem(), wt);
  const common = path.join(repo, '.git', 'info', 'exclude');
  const first = await fs.readFile(common, 'utf8');
  for (const e of ADOPT_EXCLUDES) assert.equal(first.split('\n').filter(l => l === e).length, 1);
  await ensureExcludeEntries(localSystem(), wt);
  assert.equal(await fs.readFile(common, 'utf8'), first);
});

// INVARIANT: with no hook anywhere cc seeds its own, and re-adopting its own
// seed is `present` — never rewritten.
test('seedWorktreeHook: seeds when none exists; its own seed reads as present', async () => {
  const r = await seedWorktreeHook(localSystem(), 'wiring-a', repo);
  const hook = path.join(repo, '.code-conductor', 'post-worktree-create.sh');
  assert.deepEqual(r, { status: 'seeded', hook });
  assert.equal(await fs.readFile(hook, 'utf8'), await fs.readFile(HOOK_ASSET, 'utf8'));
  const again = await seedWorktreeHook(localSystem(), 'wiring-a', repo);
  assert.deepEqual(again, { status: 'present', hook });
});

// INVARIANT: a hook someone else wrote — in-tree or in the store — is never
// touched, and the result names it.
test('seedWorktreeHook: an untracked in-tree hook stays byte-identical -> skipped, naming it', async () => {
  const dir = path.join(repo, '.code-conductor');
  await fs.mkdir(dir);
  const hook = path.join(dir, 'post-worktree-create.sh');
  await fs.writeFile(hook, '#!/bin/bash\necho mine\n');
  const r = await seedWorktreeHook(localSystem(), 'wiring-b', repo);
  assert.deepEqual(r, { status: 'skipped', hook, source: 'in-tree' });
  assert.equal(await fs.readFile(hook, 'utf8'), '#!/bin/bash\necho mine\n');
});

test('seedWorktreeHook: a store hook stays byte-identical, nothing is seeded in-tree -> skipped, source store', async () => {
  const store = projectStoreDir('wiring-c');
  await fs.mkdir(store, { recursive: true });
  const hook = path.join(store, 'post-worktree-create.sh');
  await fs.writeFile(hook, 'echo store\n');
  const r = await seedWorktreeHook(localSystem(), 'wiring-c', repo);
  assert.deepEqual(r, { status: 'skipped', hook, source: 'store' });
  assert.equal(await fs.readFile(hook, 'utf8'), 'echo store\n');
  await assert.rejects(() => fs.stat(path.join(repo, '.code-conductor')));
});

// INVARIANT: a non-git target gets no git wiring at all.
test('wireAdoptedTree: not a git tree -> not-git and nothing written', async () => {
  const plain = path.join(home, 'plain');
  await fs.mkdir(plain);
  assert.deepEqual(await wireAdoptedTree(localSystem(), 'wiring-d', plain, false), { status: 'not-git' });
  assert.deepEqual(await fs.readdir(plain), []);
});

// INVARIANT: wiring a git tree writes the excludes before reporting seeded, and
// the tree then reads clean even with the files cc will write present.
test('wireAdoptedTree: git tree -> excludes + seed, and the cc files do not show in status', async () => {
  const r = await wireAdoptedTree(localSystem(), 'wiring-e', repo, true);
  assert.equal(r.status, 'seeded');
  await fs.writeFile(path.join(repo, 'CONVENTIONS.md'), 'x\n');
  await fs.writeFile(path.join(repo, 'CLAUDE.local.md'), '@CONVENTIONS.md\n');
  assert.equal(git(repo, 'status', '--porcelain').trim(), '');
  assert.match(await fs.readFile(excludeOf(repo), 'utf8'), /^\/\.code-conductor$/m);
});
