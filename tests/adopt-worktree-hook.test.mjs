// The seeded post-worktree-create hook (src/adoptedWorktreeHook.sh), run as
// cc runs it — `env CC_PARENT_PATH=… bash <hook>` with cwd in the new worktree —
// against real git fixtures. Pins the layout the Claude CLI was measured to
// load: CLAUDE.local.md links straight to the root's CONVENTIONS.md.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from './tmpRegistry.mjs';

const HOOK = path.resolve(import.meta.dirname, '..', 'src', 'adoptedWorktreeHook.sh');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

async function fixture() {
  const base = await fs.realpath(await mkdtemp('cc-hook-'));
  const root = path.join(base, 'root');
  await fs.mkdir(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  git(root, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(root, 'README.md'), '# r\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  await fs.writeFile(path.join(root, 'CONVENTIONS.md'), 'CONV\n');
  await fs.mkdir(path.join(root, '.code-conductor'));
  await fs.writeFile(path.join(root, '.code-conductor', 'post-worktree-create.sh'), '# seed\n');
  return { base, root };
}

function worktree(root, base, name) {
  const wt = path.join(base, name);
  git(root, 'worktree', 'add', '-q', '-b', name, wt);
  return wt;
}

function runHook(cwd, parent) {
  return execFileSync('env', [`CC_PARENT_PATH=${parent}`, 'bash', HOOK], { cwd, encoding: 'utf8' });
}

const link = (p) => fs.readlink(p);

// INVARIANT: all three names in a worktree link straight to the root's, and the
// worktree reads clean because the names are in the shared exclude.
test('hook links CLAUDE.local.md and CONVENTIONS.md to the root CONVENTIONS.md, .code-conductor to the root dir; status stays clean', async () => {
  const { base, root } = await fixture();
  const wt = worktree(root, base, 'wt1');
  const out = runHook(wt, root);
  assert.equal(await link(path.join(wt, 'CLAUDE.local.md')), path.join(root, 'CONVENTIONS.md'));
  assert.equal(await link(path.join(wt, 'CONVENTIONS.md')), path.join(root, 'CONVENTIONS.md'));
  assert.equal(await link(path.join(wt, '.code-conductor')), path.join(root, '.code-conductor'));
  assert.equal(git(wt, 'status', '--porcelain').trim(), '');
  assert.equal(git(root, 'status', '--porcelain').trim(), '', 'the root reads clean too');
  assert.match(out.trim().split('\n').pop(), /linked CLAUDE\.local\.md CONVENTIONS\.md \.code-conductor/);
});

// INVARIANT: a worktree derived from another worktree links to the ROOT's
// targets, never to the intermediate worktree's symlinks.
test('a derived worktree (parent = another worktree) links straight to the root targets', async () => {
  const { base, root } = await fixture();
  const first = worktree(root, base, 'wt1');
  runHook(first, root);
  const second = worktree(root, base, 'wt2');
  runHook(second, first);
  assert.equal(await link(path.join(second, 'CLAUDE.local.md')), path.join(root, 'CONVENTIONS.md'));
  assert.equal(await link(path.join(second, 'CONVENTIONS.md')), path.join(root, 'CONVENTIONS.md'));
  assert.equal(await link(path.join(second, '.code-conductor')), path.join(root, '.code-conductor'));
  assert.equal(git(second, 'status', '--porcelain').trim(), '');
});

// INVARIANT: idempotent — a re-run changes nothing, names nothing as linked,
// and adds no duplicate exclude line.
test('a re-run changes nothing and says so on the last line', async () => {
  const { base, root } = await fixture();
  const wt = worktree(root, base, 'wt1');
  runHook(wt, root);
  const exclude = path.resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude').trim());
  const before = await fs.readFile(exclude, 'utf8');
  const out = runHook(wt, root);
  assert.equal(await fs.readFile(exclude, 'utf8'), before);
  assert.match(out.trim().split('\n').pop(), /linked none; left alone: CLAUDE\.local\.md CONVENTIONS\.md \.code-conductor/);
  assert.equal(before.split('\n').filter(l => l === '/CONVENTIONS.md').length, 1);
});

// INVARIANT: real files already in the worktree (tracked by the repo) are never
// replaced; an exclude file lacking a final newline still gets well-formed lines.
test('pre-existing entries are left alone and an exclude without a final newline is repaired', async () => {
  const { base, root } = await fixture();
  const exclude = path.resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude').trim());
  await fs.mkdir(path.dirname(exclude), { recursive: true });
  await fs.writeFile(exclude, '*.log');
  const wt = worktree(root, base, 'wt1');
  await fs.writeFile(path.join(wt, 'CLAUDE.local.md'), 'mine\n');
  const out = runHook(wt, root);
  assert.equal(await fs.readFile(path.join(wt, 'CLAUDE.local.md'), 'utf8'), 'mine\n');
  assert.equal((await fs.lstat(path.join(wt, 'CLAUDE.local.md'))).isSymbolicLink(), false);
  assert.equal((await fs.readFile(exclude, 'utf8')), '*.log\n/CONVENTIONS.md\n/CLAUDE.local.md\n/.code-conductor\n');
  assert.match(out.trim().split('\n').pop(), /left alone: CLAUDE\.local\.md/);
});

// INVARIANT: always exits 0; a missing source is reported on stderr, not linked.
test('a missing root CONVENTIONS.md is warned about, not linked, and the hook still succeeds', async () => {
  const { base, root } = await fixture();
  await fs.rm(path.join(root, 'CONVENTIONS.md'));
  const wt = worktree(root, base, 'wt1');
  const out = runHook(wt, root);
  await assert.rejects(() => fs.lstat(path.join(wt, 'CLAUDE.local.md')));
  assert.equal(await link(path.join(wt, '.code-conductor')), path.join(root, '.code-conductor'));
  assert.match(out.trim().split('\n').pop(), /linked \.code-conductor;/);
});
