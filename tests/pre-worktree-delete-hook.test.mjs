// Integration tests for the per-project pre-worktree-delete hook: resolved like
// the other worktree hooks, run in the worktree being deleted after every other
// refusal and before anything is removed, reported as `preWorktreeDelete`, and
// — unlike create and merge — able to refuse its operation
// (PRE_DELETE_HOOK_FAILED), with `force` no way past it. Each hook body appends
// to a log outside every tree, so whether and where it ran survives the delete.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf, registerLocalProject } from './helpers.mjs';
import {
  createWorktree, getWorktree, listWorktrees, registeredWorktreeNames, removeWorktree, requirePreDeleteHook, runWorktreeHook,
} from '../src/worktrees.ts';
import { projectStoreDir } from '../src/projects.ts';
import { hookFailed } from '../shared/worktreeHook.ts';
import { LocalSystem } from '../src/systems/localSystem.ts';
import { posixPlatform } from '../src/platform/posix.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');
const HOOK = 'pre-worktree-delete.sh';

let ctx, baseUrl, instances, home, projectsRoot, log;
before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home, projectsRoot } = await freshProjectsRoot()); log = path.join(home, 'delete-hook.log'); });
afterEach(async () => { await instances.shutdown(); await rmrf(home); });

function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
      else resolve({ stdout, stderr });
    });
  });
}

async function makeRealRepo(name = 'demo') {
  const repoPath = path.join(projectsRoot, name);
  await fs.mkdir(repoPath, { recursive: true });
  await registerLocalProject(name, repoPath);
  await git(repoPath, 'init', '-q', '-b', 'main');
  await git(repoPath, 'config', 'user.email', 'test@example.com');
  await git(repoPath, 'config', 'user.name', 'test');
  await git(repoPath, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repoPath, 'README.md'), '# test\n');
  await git(repoPath, 'add', '.');
  await git(repoPath, 'commit', '-q', '-m', 'initial');
  return repoPath;
}

// An in-tree hook in the parent checkout, uncommitted: cc reads it from the
// parent's disk, and the parent's own cleanliness plays no part in a delete.
async function installHook(repoPath, body, script = HOOK) {
  const dir = path.join(repoPath, '.code-conductor');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, script), body);
}

async function installStoreHook(project, body) {
  await fs.mkdir(projectStoreDir(project), { recursive: true });
  await fs.writeFile(path.join(projectStoreDir(project), HOOK), body);
}

// A hook that logs one line, then exits `code`.
const logging = (line, code = 0) => `echo ${JSON.stringify(line)} >> ${JSON.stringify(log)}\nexit ${code}\n`;
const logLines = async () => (await fs.readFile(log, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e))))
  .split('\n').filter(Boolean);

async function exists(p) {
  try { await fs.lstat(p); return true; } catch { return false; }
}

async function withEnv(vars, body) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await body(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

async function mcp(method, params) {
  const r = await fetch(`${baseUrl}/mcp?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await r.json()).result;
}
const mcpDelete = async (args) => JSON.parse((await mcp('tools/call', { name: 'delete_worktree', arguments: args })).content[0].text);
const restDelete = (name, force = false) => api(baseUrl, 'DELETE', `/api/projects/demo/worktrees/${name}${force ? '?force=1' : ''}`);

// The directory, the branch and the registration are all still there.
async function assertIntact(repo, wt) {
  assert.equal(await exists(wt.worktreePath), true, 'the worktree directory is intact');
  await git(repo, 'rev-parse', '--verify', '--quiet', wt.branch);
  assert.ok(await getWorktree('demo', wt.worktreeName), 'the registration is intact');
}

// ── Result and ordering ────────────────────────────────────────────────────

test('no hook: the delete succeeds and preWorktreeDelete.ran is false, on REST and MCP', async () => {
  await makeRealRepo();
  const a = await createWorktree('demo', { name: 'a' });
  const b = await createWorktree('demo', { name: 'b' });
  const r = await restDelete(a.worktreeName);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, preWorktreeDelete: { ran: false } });
  const m = await mcpDelete({ project: 'demo', worktree: b.worktreeName });
  assert.deepEqual(m, { project: 'demo', worktree: b.worktreeName, preWorktreeDelete: { ran: false } });
  assert.equal(await exists(a.worktreePath), false);
  assert.equal(await exists(b.worktreePath), false);
});

test('the hook runs before removal, with cwd = the worktree being deleted, and the delete then removes it', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, `[ -d "$CC_WORKTREE_PATH" ] && echo present >> ${JSON.stringify(log)}\npwd -P >> ${JSON.stringify(log)}\n`);
  const wt = await createWorktree('demo');
  const cwd = await fs.realpath(wt.worktreePath);
  const r = await removeWorktree('demo', wt.worktreeName);
  assert.equal(r.preWorktreeDelete.exitCode, 0, JSON.stringify(r.preWorktreeDelete));
  assert.deepEqual(await logLines(), ['present', cwd]);
  assert.equal(await exists(wt.worktreePath), false);
});

test('env: the five CC_* vars equal the worktree meta, and no merge vars', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, ['CC_WORKTREE_PATH', 'CC_PROJECT_NAME', 'CC_BRANCH', 'CC_BASE_BRANCH', 'CC_PARENT_PATH', 'CC_PRE_MERGE_SHA']
    .map((k) => `echo "${k}=\${${k}-unset}" >> ${JSON.stringify(log)}`).join('\n') + '\n');
  const wt = await createWorktree('demo');
  await removeWorktree('demo', wt.worktreeName);
  assert.deepEqual(await logLines(), [
    `CC_WORKTREE_PATH=${wt.worktreePath}`, 'CC_PROJECT_NAME=demo', `CC_BRANCH=${wt.branch}`,
    `CC_BASE_BRANCH=${wt.baseBranch}`, `CC_PARENT_PATH=${wt.parentPath}`, 'CC_PRE_MERGE_SHA=unset',
  ]);
});

// ── Resolution ─────────────────────────────────────────────────────────────

test('lookup: in-tree only runs in-tree, store only runs store, both → in-tree wins', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('in-tree'));
  const one = await createWorktree('demo', { name: 'one' });
  assert.equal((await removeWorktree('demo', one.worktreeName)).preWorktreeDelete.source, 'in-tree');

  await installStoreHook('demo', logging('store'));
  const two = await createWorktree('demo', { name: 'two' });
  assert.equal((await removeWorktree('demo', two.worktreeName)).preWorktreeDelete.source, 'in-tree');

  await fs.rm(path.join(repo, '.code-conductor', HOOK));
  const three = await createWorktree('demo', { name: 'three' });
  assert.equal((await removeWorktree('demo', three.worktreeName)).preWorktreeDelete.source, 'store');

  assert.deepEqual(await logLines(), ['in-tree', 'in-tree', 'store']);
});

test('lookup: an uncommitted in-tree hook in the parent is read, though the worktree has no copy', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('parent-only'));
  const wt = await createWorktree('demo');
  assert.equal(await exists(path.join(wt.worktreePath, '.code-conductor', HOOK)), false, 'premise: no copy in the worktree');
  await removeWorktree('demo', wt.worktreeName);
  assert.deepEqual(await logLines(), ['parent-only']);
});

test('the create hook is not the delete hook: a post-worktree-create.sh alone does not run on delete', async () => {
  const repo = await makeRealRepo();
  const wt = await createWorktree('demo');
  await installHook(repo, logging('create-script'), 'post-worktree-create.sh');
  const r = await removeWorktree('demo', wt.worktreeName);
  assert.deepEqual(r.preWorktreeDelete, { ran: false });
  assert.deepEqual(await logLines(), []);
});

test('the create kill switch does not disable the delete hook', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('delete-ran'));
  const wt = await createWorktree('demo');
  const r = await withEnv({ ORCH_DISABLE_POST_WORKTREE_HOOK: '1' }, () => removeWorktree('demo', wt.worktreeName));
  assert.equal(r.preWorktreeDelete.ran, true, JSON.stringify(r.preWorktreeDelete));
  assert.deepEqual(await logLines(), ['delete-ran']);
});

// ── A failing hook refuses ─────────────────────────────────────────────────

test('hook exits 1: REST 409 and MCP soft refusal PRE_DELETE_HOOK_FAILED carrying the report; tree intact', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, 'echo cannot-detach\nexit 1\n');
  const wt = await createWorktree('demo');

  const r = await restDelete(wt.worktreeName);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PRE_DELETE_HOOK_FAILED');
  assert.equal(r.body.preWorktreeDelete.exitCode, 1);
  assert.equal(r.body.preWorktreeDelete.output, 'cannot-detach');
  await assertIntact(repo, wt);

  const m = await mcpDelete({ project: 'demo', worktree: wt.worktreeName });
  assert.equal(m.ok, false, JSON.stringify(m));
  assert.equal(m.code, 'PRE_DELETE_HOOK_FAILED');
  assert.equal(m.preWorktreeDelete.exitCode, 1);
  await assertIntact(repo, wt);
});

test('hook timeout (ORCH_PRE_WORKTREE_DELETE_TIMEOUT_MS): refused, timedOut, tree intact', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, 'sleep 30\n');
  const wt = await createWorktree('demo');
  await withEnv({ ORCH_PRE_WORKTREE_DELETE_TIMEOUT_MS: '200' }, () => assert.rejects(
    removeWorktree('demo', wt.worktreeName),
    (e) => e.code === 'PRE_DELETE_HOOK_FAILED' && e.preWorktreeDelete.timedOut === true && e.preWorktreeDelete.exitCode === null,
  ));
  await assertIntact(repo, wt);
});

test('force runs a passing hook, and cannot override a failing one — REST ?force=1 and MCP force:true', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('passing'));
  const a = await createWorktree('demo', { name: 'a' });
  const b = await createWorktree('demo', { name: 'b' });
  const r = await restDelete(a.worktreeName, true);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.preWorktreeDelete.exitCode, 0);
  const m = await mcpDelete({ project: 'demo', worktree: b.worktreeName, force: true });
  assert.equal(m.preWorktreeDelete.exitCode, 0, JSON.stringify(m));
  assert.deepEqual(await logLines(), ['passing', 'passing']);

  await installHook(repo, logging('failing', 2));
  const c = await createWorktree('demo', { name: 'c' });
  await fs.writeFile(path.join(c.worktreePath, 'dirty.txt'), 'x\n'); // force's own business: skipped
  const rf = await restDelete(c.worktreeName, true);
  assert.equal(rf.status, 409, JSON.stringify(rf.body));
  assert.equal(rf.body.code, 'PRE_DELETE_HOOK_FAILED');
  const mf = await mcpDelete({ project: 'demo', worktree: c.worktreeName, force: true });
  assert.equal(mf.code, 'PRE_DELETE_HOOK_FAILED', JSON.stringify(mf));
  await assertIntact(repo, c);
  assert.equal(await exists(path.join(c.worktreePath, 'dirty.txt')), true);
});

// PINS the spawn-error arm: a hook found but impossible to start reports
// `ran:true, error:true`, and that refuses the delete with the "could not
// start" reason, carrying the report, with the tree intact. The platform's
// hook command is a binary that does not exist; every other command (the
// stat) goes through unchanged.
test('a hook that cannot be started refuses PRE_DELETE_HOOK_FAILED "could not start"; tree intact', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('ran'));
  const wt = await createWorktree('demo');
  const platform = {
    ...posixPlatform,
    commandFor: (spec) => (spec.argv?.includes(path.join(repo, '.code-conductor', HOOK))
      ? { command: path.join(home, 'no-such-binary'), args: [], options: {} }
      : posixPlatform.commandFor(spec)),
  };
  await assert.rejects(requirePreDeleteHook(new LocalSystem(platform), wt), (e) => {
    assert.equal(e.code, 'PRE_DELETE_HOOK_FAILED', e.message);
    assert.match(e.message, /pre-delete hook could not start/);
    assert.equal(e.preWorktreeDelete.ran, true);
    assert.equal(e.preWorktreeDelete.error, true);
    return true;
  });
  await assertIntact(repo, wt);
  assert.deepEqual(await logLines(), []);
});

// ── Refused deletes run no hook ────────────────────────────────────────────

test('a delete refused for another reason runs no hook: dirty, dependents, attached instance, MCP lock', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('ran'));

  const dirty = await createWorktree('demo', { name: 'dirty' });
  await fs.writeFile(path.join(dirty.worktreePath, 'wip.txt'), 'x\n');
  assert.equal((await restDelete(dirty.worktreeName)).status, 409);
  assert.equal((await mcpDelete({ project: 'demo', worktree: dirty.worktreeName })).code, 'WORKTREE_DIRTY');

  const feat = await createWorktree('demo', { name: 'feat' });
  await createWorktree('demo', { name: 'task', baseWorktree: feat.worktreeName });
  assert.equal((await restDelete(feat.worktreeName)).status, 409);
  assert.equal((await mcpDelete({ project: 'demo', worktree: feat.worktreeName })).code, 'WORKTREE_HAS_DEPENDENTS');

  const spawned = await api(baseUrl, 'POST', '/api/instances', { project: 'demo', mode: 'bypassPermissions', worktree: true });
  assert.equal(spawned.status, 201, JSON.stringify(spawned.body));
  const attached = spawned.body.worktree.worktreeName;
  assert.equal((await restDelete(attached)).status, 409);
  assert.equal((await mcpDelete({ project: 'demo', worktree: attached })).code, 'WORKTREE_ATTACHED');

  const locked = await createWorktree('demo', { name: 'locked', lock: true });
  assert.equal((await mcpDelete({ project: 'demo', worktree: locked.worktreeName, force: true })).code, 'WORKTREE_LOCKED');

  assert.deepEqual(await logLines(), [], 'no refused delete ran the hook');
});

// ── Not run ────────────────────────────────────────────────────────────────

test('a checkout already gone stays deletable: hook not run, skipped NO_CHECKOUT', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('ran', 1));
  const wt = await createWorktree('demo');
  await fs.rm(wt.worktreePath, { recursive: true, force: true });
  const r = await restDelete(wt.worktreeName, true);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.preWorktreeDelete, { ran: false, skipped: 'NO_CHECKOUT' });
  assert.deepEqual(await logLines(), []);
  assert.equal((await registeredWorktreeNames('demo')).includes(wt.worktreeName), false);
});

// PINS: only an ABSENT checkout reads as NO_CHECKOUT. A file where the
// checkout should be is not "already gone": the delete refuses 409
// CHECKOUT_NOT_A_DIRECTORY naming what is there, force or not — REST 409 and
// an MCP soft refusal — without running the hook, and the file and the
// registration both remain.
test('a file at the checkout path refuses CHECKOUT_NOT_A_DIRECTORY naming it, runs no hook, keeps everything', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, logging('ran'));
  const wt = await createWorktree('demo');
  await fs.rm(wt.worktreePath, { recursive: true, force: true });
  await fs.writeFile(wt.worktreePath, 'not a checkout\n');
  const r = await restDelete(wt.worktreeName, true);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'CHECKOUT_NOT_A_DIRECTORY');
  assert.match(r.body.error, /is a file, not a directory/);
  const m = await mcpDelete({ project: 'demo', worktree: wt.worktreeName, force: true });
  assert.equal(m.ok, false, JSON.stringify(m));
  assert.equal(m.code, 'CHECKOUT_NOT_A_DIRECTORY', 'MCP soft-refuses it, force or not');
  assert.match(m.reason, /is a file, not a directory/);
  assert.equal(await fs.readFile(wt.worktreePath, 'utf8'), 'not a checkout\n');
  assert.ok((await registeredWorktreeNames('demo')).includes(wt.worktreeName), 'the registration remains');
  assert.deepEqual(await logLines(), []);
});

// ── The project-delete cascade ─────────────────────────────────────────────

test('project DELETE: a passing hook runs once per worktree; a failing one refuses 409 with everything kept', async () => {
  const repo = await makeRealRepo();
  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\n`);
  const a = await createWorktree('demo', { name: 'a' });
  const b = await createWorktree('demo', { name: 'b' });
  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\nexit 3\n`);

  const refused = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PRE_DELETE_HOOK_FAILED');
  assert.ok(await exists(path.join(projectStoreDir('demo'), 'project.json')), 'the project is still registered');
  await assertIntact(repo, a);
  await assertIntact(repo, b);
  assert.equal((await logLines()).length, 1, 'the cascade stopped at the first refusal');

  await fs.rm(log);
  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\n`);
  const ok = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual((await logLines()).sort(), [a.worktreePath, b.worktreePath].sort());
});

test('cascade: a checkout whose parent is no longer a repo gets the hook before its registration drops; a failing hook refuses', async () => {
  const repo = await makeRealRepo();
  const wt = await createWorktree('demo');
  await installHook(repo, `[ -d "$CC_WORKTREE_PATH" ] && echo present >> ${JSON.stringify(log)}\nexit 1\n`);
  await fs.rename(path.join(repo, '.git'), path.join(repo, '.git-aside'));

  const refused = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PRE_DELETE_HOOK_FAILED');
  assert.ok((await registeredWorktreeNames('demo')).includes(wt.worktreeName), 'the registration is kept');
  assert.equal(await exists(wt.worktreePath), true);

  await installHook(repo, `[ -d "$CC_WORKTREE_PATH" ] && echo present >> ${JSON.stringify(log)}\n`);
  const ok = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(await logLines(), ['present', 'present'], 'it ran both times, with the checkout still on disk');
});

// PINS: a project whose record cannot be read takes the cascade's
// registrations-only branch, yet deleteProject still sweeps its local worktree
// directories — so the hook runs there too, read from the worktree's own store
// record. A failing hook refuses the delete with the record, the registration
// and the checkout all kept; a passing one runs and the delete proceeds.
test('cascade: a malformed project record still runs the hook on its local checkouts; a failing one refuses with everything kept', async () => {
  const repo = await makeRealRepo();
  const wt = await createWorktree('demo');
  const record = path.join(projectStoreDir('demo'), 'project.json');
  await fs.writeFile(record, '{ not json');
  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\nexit 1\n`);

  const refused = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PRE_DELETE_HOOK_FAILED');
  assert.equal(await fs.readFile(record, 'utf8'), '{ not json', 'the record is kept');
  assert.ok((await registeredWorktreeNames('demo')).includes(wt.worktreeName), 'the registration is kept');
  assert.equal(await exists(wt.worktreePath), true, 'the checkout is kept');

  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\n`);
  const ok = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(await logLines(), [wt.worktreePath, wt.worktreePath]);
  assert.equal(await exists(wt.worktreePath), false, 'and the sweep removed it after the hook');
});

// PINS: on the cascade's sweep path a stray non-directory at a registered
// checkout path is skipped, not refused CHECKOUT_NOT_A_DIRECTORY — it has no
// checkout and no links — so a project with a malformed record and a stray file
// stays deletable, the hook never runs for it, and the sweep removes the file.
test('cascade: a malformed record plus a stray file at a checkout path is deletable; no hook runs for the file', async () => {
  const repo = await makeRealRepo();
  const wt = await createWorktree('demo');
  await fs.rm(wt.worktreePath, { recursive: true, force: true });
  await fs.writeFile(wt.worktreePath, 'stray\n');
  await fs.writeFile(path.join(projectStoreDir('demo'), 'project.json'), '{ not json');
  await installHook(repo, logging('ran', 1));
  const r = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await logLines(), []);
  assert.equal(await exists(wt.worktreePath), false, 'the sweep removed the stray file');
});

// PINS: a registered worktree git no longer lists (its admin dir is gone, the
// checkout is not) is missing from the git-filtered listing the cascade walks,
// but deleteProject's sweep removes its directory — so it gets the hook first,
// and a failing hook refuses the delete with the registration kept.
test('cascade: a registered checkout git no longer lists gets the hook before the sweep; a failing one refuses', async () => {
  const repo = await makeRealRepo();
  const wt = await createWorktree('demo');
  const adminDir = (await fs.readFile(path.join(wt.worktreePath, '.git'), 'utf8')).replace(/^gitdir: /, '').trim();
  await fs.rm(adminDir, { recursive: true });
  assert.deepEqual((await listWorktrees('demo')).map((w) => w.worktreeName), [], 'premise: git no longer lists it');
  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\nexit 1\n`);

  const refused = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PRE_DELETE_HOOK_FAILED');
  assert.ok((await registeredWorktreeNames('demo')).includes(wt.worktreeName), 'the registration is kept');
  assert.equal(await exists(wt.worktreePath), true);

  await installHook(repo, `echo "$CC_WORKTREE_PATH" >> ${JSON.stringify(log)}\n`);
  const ok = await api(baseUrl, 'DELETE', '/api/projects/demo');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(await logLines(), [wt.worktreePath, wt.worktreePath]);
});

// ── Lookup fails closed ────────────────────────────────────────────────────

// A System whose stat faults on `faultOn` paths and answers absence elsewhere.
const faultingSystem = (faultOn) => ({
  id: 'local',
  stat: async (p) => { if (faultOn(p)) throw new Error(`stat fault: ${p}`); return null; },
  exec: async () => { throw new Error('exec must not be reached'); },
});
const META = (parent) => ({
  parentProject: 'demo', parentPath: parent, worktreeName: 'wt', worktreePath: path.join(parent, 'wt'),
  branch: 'code-conductor/wt', baseBranch: 'main', baseSha: 'a'.repeat(40), createdAt: new Date().toISOString(),
});

test('a hook lookup whose stat faults reports ran:false, error:true on every event, and hookFailed reads it as failed', async () => {
  const sys = faultingSystem(() => true);
  for (const event of ['create', 'merge', 'delete']) {
    const h = await runWorktreeHook(sys, event, META(home), { cwd: home });
    assert.equal(h.ran, false, `${event}: ${JSON.stringify(h)}`);
    assert.equal(h.error, true, event);
    assert.match(h.output, /stat fault/);
    assert.equal(hookFailed(h), true, event);
  }
});

test('requirePreDeleteHook: a lookup fault refuses PRE_DELETE_HOOK_FAILED; a stat fault on the checkout is a system refusal, never NO_CHECKOUT', async () => {
  const meta = META(home);
  const dirSystem = { ...faultingSystem((p) => p.endsWith(HOOK)), stat: async (p) => {
    if (p === meta.worktreePath) return { kind: 'dir' };
    throw new Error(`stat fault: ${p}`);
  } };
  await assert.rejects(requirePreDeleteHook(dirSystem, meta),
    (e) => e.code === 'PRE_DELETE_HOOK_FAILED' && e.preWorktreeDelete.error === true);
  await assert.rejects(requirePreDeleteHook(faultingSystem(() => true), meta), (e) => {
    assert.equal(e.code, 'PRE_DELETE_STAT_FAILED', e.message);
    assert.equal(e.statusCode, 502);
    assert.equal(e.systemRefusal, true);
    assert.match(e.message, /stat fault/);
    return true;
  });
});

// PINS: a checkout stat whose answer never arrived (ETIMEDOUT, as a provider
// past its operation deadline throws) maps to runGit's timed-out family: 504,
// systemRefusal, a code naming the pre-delete stat.
test('requirePreDeleteHook: a timed-out checkout stat is 504 PRE_DELETE_STAT_TIMED_OUT with systemRefusal', async () => {
  const sys = { id: 'wbox', stat: async () => { throw Object.assign(new Error('deadline'), { code: 'ETIMEDOUT' }); } };
  await assert.rejects(requirePreDeleteHook(sys, META(home)), (e) => {
    assert.equal(e.code, 'PRE_DELETE_STAT_TIMED_OUT', e.message);
    assert.equal(e.statusCode, 504);
    assert.equal(e.systemRefusal, true);
    return true;
  });
});

test('the delete_worktree description names preWorktreeDelete and PRE_DELETE_HOOK_FAILED', async () => {
  const { tools } = await mcp('tools/list', {});
  const tool = tools.find((t) => t.name === 'delete_worktree');
  assert.match(tool.description, /preWorktreeDelete/);
  assert.match(tool.description, /PRE_DELETE_HOOK_FAILED/);
});
