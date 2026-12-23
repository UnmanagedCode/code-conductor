// resolveFileTarget (src/links/fileTarget.ts): a parsed `#open/file/` link → the FileTarget handlers receive. Explicit
// project/worktree links resolve through the one project resolver; an absolute path is matched to the deepest local
// project or worktree containing it and then resolves exactly as the explicit spelling would.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { freshProjectsRoot, rmrf, registerLocalProject } from './helpers.mjs';
import { createWorktree } from '../src/worktrees.ts';
import { resolveFileTarget } from '../src/links/fileTarget.ts';
import { resolveLinkRequest } from '../src/links/kinds.ts';
import { localSystem } from '../src/systems/registry.ts';

const run = promisify(execFile);
let home, projectsRoot;
beforeEach(async () => { ({ home, projectsRoot } = await freshProjectsRoot()); });
afterEach(async () => { await rmrf(home); });

async function makeRepo(name, dir = path.join(projectsRoot, name)) {
  await registerLocalProject(name, dir);
  const git = (...a) => run('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a]);
  await git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, 'README.md'), '# r\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'init');
  return dir;
}

const params = (over = {}) => ({ project: null, worktree: null, path: '', line: null, endLine: null, col: null, endCol: null, ...over });
const rejectsCode = async (p, code) => {
  const e = await p.then(() => null, (err) => err);
  assert.ok(e, `expected a ${code} refusal`);
  assert.equal(e.code, code, e.message);
  return e;
};

// PINS: an explicit project link resolves to the main checkout, the '/'-separated normalised relative path and its absolute twin.
// The target is the local handle's own: null in-process (tests/systems-local.test.mjs), the bound one under a gate row.
test('explicit project: root is the main checkout, path normalised', async () => {
  const dir = await makeRepo('demo');
  assert.deepEqual(await resolveFileTarget(params({ project: 'demo', path: './src//a.ts', line: 3, endLine: 5, col: 2, endCol: 9 })), {
    project: 'demo', worktree: null, system: 'local', remoteId: localSystem().remoteId, root: dir,
    path: 'src/a.ts', absPath: path.join(dir, 'src', 'a.ts'), line: 3, endLine: 5, col: 2, endCol: 9,
  });
});

// PINS: one spelling per target — a trailing '/' is stripped and a path normalising to the root is '.'.
test('explicit project: trailing-slash and root-only paths arrive canonical', async () => {
  const dir = await makeRepo('demo');
  for (const [raw, canon] of [['./', '.'], ['a/../', '.'], ['src/', 'src'], ['src/./lib//', 'src/lib']]) {
    const t = await resolveFileTarget(params({ project: 'demo', path: raw }));
    assert.deepEqual(t, await resolveFileTarget(params({ project: 'demo', path: canon })), raw);
    assert.equal(t.path, canon, raw);
  }
  assert.equal((await resolveFileTarget(params({ project: 'demo', path: './' }))).absPath, dir);
});

// PINS: an explicit worktree link resolves to that checkout and reports the worktree's canonical name.
test('explicit worktree: root is the worktree checkout', async () => {
  await makeRepo('demo');
  const wt = await createWorktree('demo', { name: 'feature' });
  const t = await resolveFileTarget(params({ project: 'demo', worktree: 'feature', path: 'b.ts' }));
  assert.equal(t.root, wt.worktreePath);
  assert.equal(t.worktree, wt.worktreeName);
  assert.equal(t.absPath, path.join(wt.worktreePath, 'b.ts'));
});

// PINS: an unknown project or worktree is a coded refusal, never a target.
test('unknown project → PROJECT_UNKNOWN; unknown worktree → WORKTREE_UNKNOWN', async () => {
  await makeRepo('demo');
  await rejectsCode(resolveFileTarget(params({ project: 'nope', path: 'a' })), 'PROJECT_UNKNOWN');
  await rejectsCode(resolveFileTarget(params({ project: 'demo', worktree: 'nope', path: 'a' })), 'WORKTREE_UNKNOWN');
});

// PINS: an escaping path, and an absolute path given with a project, are refused LINK_INVALID before any resolution.
test('a ../ escape and an absolute path with a project are refused LINK_INVALID', async () => {
  await makeRepo('demo');
  const req = (p) => resolveLinkRequest({ verb: 'open', kind: 'file', params: { project: 'demo', ...p } });
  const e = await rejectsCode(req({ path: 'src/../../x' }), 'LINK_INVALID');
  assert.equal(e.statusCode, 400);
  assert.match(e.message, /escapes the project root/);
  await rejectsCode(req({ path: '/etc/passwd' }), 'LINK_INVALID');
});

// PINS: without a project the path must be absolute on cc's host, re-checked against the host flavour.
test('a non-host-absolute path without a project is refused LINK_INVALID', { skip: process.platform === 'win32' }, async () => {
  const e = await rejectsCode(resolveFileTarget(params({ path: 'C:/x/y' })), 'LINK_INVALID');
  assert.equal(e.statusCode, 400);
});

// PINS: an absolute path inside a project is inferred to that project and equals the explicit spelling's target.
test('absolute inside a project → inferred, deepEqual the explicit target', async () => {
  const dir = await makeRepo('demo');
  const inferred = await resolveFileTarget(params({ path: path.join(dir, 'src', 'a.ts'), line: 4 }));
  const explicit = await resolveFileTarget(params({ project: 'demo', path: 'src/a.ts', line: 4 }));
  assert.deepEqual(inferred, explicit);
  assert.equal(inferred.project, 'demo');
  assert.equal(inferred.path, 'src/a.ts');
});

// PINS: the project root itself resolves to path '.'.
test('the project root itself → path "."', async () => {
  const dir = await makeRepo('demo');
  const t = await resolveFileTarget(params({ path: dir }));
  assert.equal(t.project, 'demo');
  assert.equal(t.path, '.');
});

// PINS: inside a worktree, the worktree wins over a project that also contains it (the deepest root).
test('inside a worktree → the worktree wins', async () => {
  await makeRepo('demo');
  const wt = await createWorktree('demo', { name: 'feature' });
  // A project whose tree contains every local worktree checkout competes for the same path.
  await registerLocalProject('outer', path.dirname(path.dirname(wt.worktreePath)));
  const t = await resolveFileTarget(params({ path: path.join(wt.worktreePath, 'x', 'y.ts') }));
  assert.equal(t.project, 'demo');
  assert.equal(t.worktree, wt.worktreeName);
  assert.equal(t.path, 'x/y.ts');
  assert.deepEqual(t, await resolveFileTarget(params({ project: 'demo', worktree: 'feature', path: 'x/y.ts' })));
});

// PINS: the deepest containing root wins even when a shallower one is considered first. Local worktrees live under
// <projectsRoot>/.worktrees and localRoots lists a project's main checkout before its worktrees, so a project
// checked out AT projectsRoot is a container guaranteed to precede its own worktree — no readdir order involved.
test('a containing root considered first still loses to the deeper worktree', async () => {
  await makeRepo('demo', projectsRoot);
  const wt = await createWorktree('demo', { name: 'feature' });
  assert.ok(wt.worktreePath.startsWith(projectsRoot + path.sep), 'fixture: the main checkout contains the worktree');
  const t = await resolveFileTarget(params({ path: path.join(wt.worktreePath, 'x', 'y.ts') }));
  assert.deepEqual([t.project, t.worktree, t.root, t.path], ['demo', wt.worktreeName, wt.worktreePath, 'x/y.ts']);
  // The container still owns a path outside the worktree.
  const m = await resolveFileTarget(params({ path: path.join(projectsRoot, 'src', 'a.ts') }));
  assert.deepEqual([m.project, m.worktree, m.path], ['demo', null, 'src/a.ts']);
});

// PINS: a project nested inside another project wins for paths inside it; the container keeps the rest.
test('a nested project → the deepest wins', async () => {
  const outer = await makeRepo('outer');
  const inner = await makeRepo('inner', path.join(outer, 'packages', 'inner'));
  const t = await resolveFileTarget(params({ path: path.join(inner, 'i.ts') }));
  assert.equal(t.project, 'inner');
  assert.equal(t.path, 'i.ts');
  const o = await resolveFileTarget(params({ path: path.join(outer, 'packages', 'o.ts') }));
  assert.equal(o.project, 'outer');
  assert.equal(o.path, 'packages/o.ts');
});

// PINS: a path outside every project resolves with no project and the normalised absolute path.
test('outside every project → project null, absolute path', async () => {
  await makeRepo('demo');
  const outside = path.join(home, 'elsewhere', '..', 'loose', 'f.txt');
  const norm = path.join(home, 'loose', 'f.txt');
  assert.deepEqual(await resolveFileTarget(params({ path: outside, line: 1 })), {
    project: null, worktree: null, system: 'local', remoteId: null, root: null,
    path: norm, absPath: norm, line: 1, endLine: null, col: null, endCol: null,
  });
});

// PINS: a literal unnormalised absolute path (built by concatenation, so nothing normalises it before the resolver)
// arrives normalised when outside every project, and is inferred to the project it normalises into.
test('an unnormalised absolute path is normalised before matching and in the target', { skip: process.platform === 'win32' }, async () => {
  const dir = await makeRepo('demo');
  const norm = path.join(home, 'loose', 'f.txt');
  const t = await resolveFileTarget(params({ path: `${home}/elsewhere/../loose/./f.txt` }));
  assert.deepEqual([t.project, t.path, t.absPath], [null, norm, norm]);
  const into = await resolveFileTarget(params({ path: `${projectsRoot}/elsewhere/../demo//src/./a.ts`, line: 2 }));
  assert.deepEqual(into, await resolveFileTarget(params({ project: 'demo', path: 'src/a.ts', line: 2 })));
  assert.equal(into.absPath, path.join(dir, 'src', 'a.ts'));
});

// PINS: a sibling whose name only shares a prefix with a project is not inside it.
test('a prefix-sharing sibling dir is not inside the project', async () => {
  const dir = await makeRepo('demo');
  const t = await resolveFileTarget(params({ path: `${dir}-other/f.ts` }));
  assert.equal(t.project, null);
});
