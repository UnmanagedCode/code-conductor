// A System's `git` may spell absolute paths differently from the path cc holds
// (measured: `C:/Users/x/repo` where cc holds `/c/Users/x/repo`). Each site
// that reads a git-printed path must decide from git's answers RELATIVE to its
// cwd instead. `withForeignGitSpelling` (tests/remoteSystem.mjs) rewrites git's
// absolute output to `Z:/…` and leaves relative output alone — the measured
// remote's shape. One top-level test per row: a root afterEach runs around
// subtests.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { bootServer, freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  bindRemoteSystem, seedRepo, git, snapshotTree, assertTreeUnchanged, withForeignGitSpelling,
} from './remoteSystem.mjs';
import { adoptProject, createProject, readProjectRecord } from '../src/projects.ts';
import { createWorktree, listWorktrees } from '../src/worktrees.ts';
import { pullPastGeneratedConventions } from '../src/conventionsCheckout.ts';
import { disposeSystemHandles, systemById } from '../src/systems/registry.ts';

let ctx, home, remote, repo, realRepo;

before(async () => { ctx = await bootServer(); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  remote = await bindRemoteSystem();
  repo = await seedRepo(path.join(remote.root, 'app'));
  realRepo = await fs.realpath(repo);
});
afterEach(async () => {
  await ctx.instances.shutdown();
  disposeSystemHandles();
  await rmrf(home);
});

const GENERATED = ['CLAUDE.local.md', 'CONVENTIONS.md'];

// A linked worktree of `repo`, adopted as project 'wtp' BEFORE the wrapper is
// on, so adopt writes the generated CLAUDE.local.md / CONVENTIONS.md.
async function adoptedLinkedWorktree(at = path.join(remote.root, 'wt')) {
  const wt = at;
  await fs.mkdir(path.dirname(wt), { recursive: true });
  await git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  const real = await fs.realpath(wt);
  const r = await adoptProject('wtp', wt, { system: remote.id });
  assert.equal(r.ok, true, JSON.stringify(r));
  for (const f of GENERATED) {
    assert.ok(await fs.stat(path.join(real, f)).then(() => true, () => false), `precondition: ${f} generated`);
  }
  // Adopt keeps its files out of git through the shared info/exclude. Emptying
  // it makes them untracked, which is the dirt the pull discards.
  await fs.writeFile(path.join(realRepo, '.git', 'info', 'exclude'), '');
  return real;
}

async function startRebase() {
  const [id] = await fs.readdir(path.join(realRepo, '.git', 'worktrees'));
  await fs.mkdir(path.join(realRepo, '.git', 'worktrees', id, 'rebase-merge'));
}

async function pullWith(dir, body) {
  const system = await systemById(remote.id, null, 'test');
  let seen = null;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warnings.push(a.join(' ')); };
  try {
    await body(() => pullPastGeneratedConventions({
      system, dir, project: 'wtp', run: async () => { seen = await snapshotTree(dir); },
    }));
  } finally { console.warn = origWarn; }
  return { seen, warnings };
}

// PINS: toplevel-ness comes from git's relative answer (empty --show-cdup at
// the root), never from comparing a git-printed absolute path with cc's.
test('adopting the repo root on a foreign-spelling System is accepted', async () => {
  const r = await withForeignGitSpelling(remote.id, () => adoptProject('app', repo, { system: remote.id }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await readProjectRecord('app')).location.path, realRepo);
});

// PINS: a subdirectory still refuses, and the reason names the toplevel in
// cc's spelling (a path the user can adopt next), not git's `Z:/…`.
test('adopting a subdirectory there is refused and names the toplevel in cc\'s spelling', async () => {
  const sub = path.join(repo, 'sub', 'deep');
  await fs.mkdir(sub, { recursive: true });
  const r = await withForeignGitSpelling(remote.id, () => adoptProject('deep', sub, { system: remote.id }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TARGET_INSIDE_REPO');
  assert.ok(r.reason.includes(`toplevel is '${realRepo}'`), r.reason);
});

// PINS: the scaffold-commit identity guard accepts the project's own fresh repo
// whatever spelling git prints absolute paths in.
test('createProject on a foreign-spelling System makes the scaffold commit', async () => {
  const tree = path.join(remote.root, 'fresh');
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warnings.push(a.join(' ')); };
  try {
    await withForeignGitSpelling(remote.id, () => createProject('fresh', { system: remote.id, systemPath: tree }));
  } finally { console.warn = origWarn; }
  await git(tree, 'rev-parse', '--verify', 'HEAD');
  assert.equal(warnings.some(w => w.includes('different repository')), false, warnings.join('\n'));
});

// PINS: in-progress detection works when git's absolute git dir is foreign-
// spelled — nothing is discarded mid-rebase.
test('a mid-rebase linked-worktree project on a foreign-spelling System has nothing discarded', async () => {
  const wt = await adoptedLinkedWorktree();
  await startRebase();
  const before = await snapshotTree(wt);
  const { seen } = await pullWith(wt, (go) => withForeignGitSpelling(remote.id, go));
  assertTreeUnchanged(assert, before, seen, 'run saw the tree untouched');
});

// PINS: the fixture really produces discardable dirt (control for the row
// above), so that row is not vacuous.
test('control: without a rebase the same fixture has its generated files discarded', async () => {
  const wt = await adoptedLinkedWorktree();
  const { seen } = await pullWith(wt, (go) => withForeignGitSpelling(remote.id, go));
  for (const f of GENERATED) assert.equal(seen.has(f), false, `${f} discarded`);
});

// PINS: git computes its relative --git-path answer from its PHYSICAL cwd, so a
// checkout reached through a symlinked ancestor must resolve that answer against
// realpath(dir). The link and its target sit at different depths, so resolving
// against the symlinked spelling lands on a missing parent and fails closed;
// that leaves the tree untouched too, so the row also asserts that no
// `--git-path` warning was printed — only a correct resolution passes both.
test('a mid-rebase worktree reached through a symlinked ancestor is detected, not failed closed', async () => {
  const physical = path.join(remote.root, 'x', 'y');
  await fs.mkdir(physical, { recursive: true });
  await fs.symlink(physical, path.join(remote.root, 'lnk'));
  const wt = await adoptedLinkedWorktree(path.join(physical, 'wt'));
  await startRebase();
  const before = await snapshotTree(wt);
  const { seen, warnings } = await pullWith(path.join(remote.root, 'lnk', 'wt'),
    (go) => withForeignGitSpelling(remote.id, go));
  assertTreeUnchanged(assert, before, seen, 'run saw the tree untouched');
  assert.equal(warnings.some(w => w.includes('--git-path')), false, warnings.join('\n'));
});

// PINS: a git-path answer that does not resolve on the System is
// can't-classify (warned, pulled as-is), never "no rebase in progress".
test('a git that ignores --path-format fails closed: tree untouched and --git-path warned', async () => {
  const wt = await adoptedLinkedWorktree();
  await startRebase();
  const before = await snapshotTree(wt);
  const { seen, warnings } = await pullWith(wt, (go) => withForeignGitSpelling(remote.id, go, { ignorePathFormat: true }));
  assertTreeUnchanged(assert, before, seen, 'run saw the tree untouched');
  assert.ok(warnings.some(w => w.includes('--git-path')), warnings.join('\n'));
});

// PINS: listWorktrees stays spelling-safe: the basename filter still keeps a
// live worktree (positive) and still prunes a removed one (negative, so it is
// not degraded to "no filter").
test('listWorktrees lists exactly the surviving worktree on a foreign-spelling System', async () => {
  assert.equal((await adoptProject('app', repo, { system: remote.id })).ok, true);
  await withForeignGitSpelling(remote.id, async () => {
    const keep = await createWorktree('app', { name: 'keep' });
    const drop = await createWorktree('app', { name: 'drop' });
    await git(realRepo, 'worktree', 'remove', '--force', drop.worktreePath);
    assert.deepEqual((await listWorktrees('app')).map(w => w.name ?? w.worktreeName), [keep.worktreeName]);
  });
});
