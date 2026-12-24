// The git facts of the project listings (src/projectFacts.ts): one command per
// project on its own System, through one shared pool, under one deadline.
// Read through both surfaces that serve them, GET /api/projects and MCP
// list_projects.
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { bootServer, api, freshProjectsRoot, rmrf, waitFor, registerLocalProject } from './helpers.mjs';
import { bindRemoteSystem, seedRepo, git } from './remoteSystem.mjs';
import { withSystemEnv } from './systemEnv.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { liveSystemProto } from './systemHandle.mjs';
import { adoptProject } from '../src/projects.ts';
import { createWorktree } from '../src/worktrees.ts';
import { disposeSystemHandles, localSystem, systemById } from '../src/systems/registry.ts';
import { LocalSystem } from '../src/systems/localSystem.ts';
import { listProjects as mcpListProjects } from '../src/mcp/handlers.ts';
import { _resetForTest as resetProjectsCache } from '../src/projectsCache.ts';
import * as projectFacts from '../src/projectFacts.ts';

const NO_UPSTREAM = { ahead: null, behind: null, upstream: null };

let ctx, baseUrl, home, projectsRoot;
before(async () => { ctx = await bootServer(); ({ baseUrl } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => { ({ home, projectsRoot } = await freshProjectsRoot()); });
afterEach(async () => {
  await ctx.instances.shutdown();
  projectFacts._setProbeLimitsForTest();
  disposeSystemHandles();
  await rmrf(home);
});

const restRows = async () => {
  const r = await api(baseUrl, 'GET', '/api/projects');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const mcpRows = async () => (await mcpListProjects({}, { instances: ctx.instances })).json.projects;
const SURFACES = { REST: restRows, MCP: mcpRows };
const rowOf = async (name, read = restRows) => (await read()).find((p) => p.name === name);

/** A committed repo at `<projects root>/<dir>`, registered as `name`. */
async function repoProject(name, dir = name) {
  const tree = await seedRepo(path.join(projectsRoot, dir));
  await registerLocalProject(name, tree);
  return tree;
}

/** Commit an empty change in `dir`. */
const commit = (dir, msg) => git(dir, 'commit', '-q', '--allow-empty', '-m', msg);

/** Give `tree` an upstream it is `ahead` in front of and `behind` behind. */
async function withUpstream(tree, { ahead, behind }) {
  const branch = (await git(tree, 'symbolic-ref', '--short', 'HEAD')).stdout.trim();
  const other = `${tree}-upstream`;
  await git(path.dirname(tree), 'clone', '-q', tree, other);
  await git(other, 'config', 'user.email', 'test@example.com');
  await git(other, 'config', 'user.name', 'Test');
  for (let i = 0; i < behind; i++) await commit(other, `theirs ${i}`);
  await git(tree, 'remote', 'add', 'origin', other);
  await git(tree, 'fetch', '-q', 'origin');
  await git(tree, 'branch', '-q', '-u', `origin/${branch}`);
  for (let i = 0; i < ahead; i++) await commit(tree, `ours ${i}`);
  return `origin/${branch}`;
}

/** Run `body` with every `exec` on `sys`'s implementation going through `wrap(run, spec, opts)`. */
async function withExec(sys, wrap, body) {
  const proto = liveSystemProto(sys);
  const orig = proto.exec;
  proto.exec = function (spec, opts) { return wrap(() => orig.call(this, spec, opts), spec, opts); };
  try { return await body(); } finally { proto.exec = orig; }
}
const execResult = (over) => ({
  code: 0, stdout: '', stderr: '', output: '', timedOut: false, truncated: false, durationMs: 1, spawnError: null, ...over,
});

describe('what a row says about its tree', () => {
  // PINS: the ordinary row — a repo with an upstream and a worktree reports both
  // divergences with ahead and behind the right way round, on both surfaces.
  test('a repo with an upstream and a worktree reports each divergence, ahead and behind not swapped', async () => {
    const tree = await repoProject('full');
    const wt = await createWorktree('full', { name: 'feature' });
    await commit(tree, 'base moved');
    for (const m of ['one', 'two', 'three']) await commit(wt.worktreePath, m);
    const upstream = await withUpstream(tree, { ahead: 1, behind: 2 });
    for (const [surface, read] of Object.entries(SURFACES)) {
      const row = await rowOf('full', read);
      assert.equal(row.isGitRepo, true, surface);
      assert.equal(row.unbornHead, false, surface);
      assert.equal(row.systemUnreachable, null, surface);
      assert.equal(row.gitRefusal, null, surface);
      assert.deepEqual(row.worktrees.map((w) => [w.worktreeName, w.mergeStatus]), [[wt.worktreeName, { ahead: 3, behind: 2 }]], surface);
    }
    assert.deepEqual((await rowOf('full')).mergeStatus, { ahead: 1, behind: 2, upstream });
  });

  // PINS: a repo with no commit is `unbornHead`, one with a commit and no
  // upstream has an all-null mergeStatus, and so does a detached HEAD whose
  // branch HAS an upstream.
  test('unborn, no-upstream and detached repos', async () => {
    const unborn = path.join(projectsRoot, 'unborn');
    await fs.mkdir(unborn);
    await git(unborn, 'init', '-q');
    await registerLocalProject('unborn', unborn);
    await repoProject('lonely');
    const detached = await repoProject('detached');
    await withUpstream(detached, { ahead: 1, behind: 1 });
    await git(detached, 'checkout', '-q', '--detach');
    const rows = Object.fromEntries((await restRows()).map((p) => [p.name, p]));
    assert.deepEqual([rows.unborn.isGitRepo, rows.unborn.unbornHead, rows.unborn.mergeStatus], [true, true, NO_UPSTREAM]);
    assert.deepEqual([rows.lonely.isGitRepo, rows.lonely.unbornHead, rows.lonely.mergeStatus], [true, false, NO_UPSTREAM]);
    assert.deepEqual([rows.detached.isGitRepo, rows.detached.unbornHead, rows.detached.mergeStatus], [true, false, NO_UPSTREAM]);
  });

  // PINS: "not a repo" is a measured answer about a plain directory and about a
  // directory that is gone, and neither row claims its system is unreachable.
  test('a plain directory and a missing directory are not repos, on a reachable system', async () => {
    const plain = path.join(projectsRoot, 'plain');
    const gone = path.join(projectsRoot, 'gone');
    for (const [name, dir] of [['plain', plain], ['gone', gone]]) {
      await fs.mkdir(dir);
      await registerLocalProject(name, dir);
    }
    await fs.rmdir(gone);
    for (const [surface, read] of Object.entries(SURFACES)) {
      for (const name of ['plain', 'gone']) {
        const row = await rowOf(name, read);
        assert.equal(row.isGitRepo, false, `${surface} ${name}`);
        assert.equal(row.systemUnreachable, null, `${surface} ${name}`);
        assert.equal(row.unbornHead, false, `${surface} ${name}`);
      }
    }
    assert.deepEqual((await rowOf('gone')).conventions, { mode: 'unset', unresolved: [] });
  });

  // PINS: one worktree whose comparison fails is unknown alone — its sibling and
  // the project's own facts stay measured.
  test('a worktree whose base branch is gone is unknown, and its sibling is still measured', async () => {
    const tree = await repoProject('pair');
    const main = (await git(tree, 'symbolic-ref', '--short', 'HEAD')).stdout.trim();
    await git(tree, 'checkout', '-q', '-b', 'side');
    const lost = await createWorktree('pair', { name: 'lost' });
    await git(tree, 'checkout', '-q', main);
    await git(tree, 'branch', '-q', '-D', 'side');
    const kept = await createWorktree('pair', { name: 'kept' });
    await commit(kept.worktreePath, 'work');
    const row = await rowOf('pair');
    assert.deepEqual(Object.fromEntries(row.worktrees.map((w) => [w.worktreeName, w.mergeStatus])), {
      [lost.worktreeName]: { ahead: null, behind: null },
      [kept.worktreeName]: { ahead: 1, behind: 0 },
    });
    assert.equal(row.isGitRepo, true);
  });

  // PINS: a registration git no longer lists is hidden, and one it lists is not.
  test('a worktree removed outside cc stops listing', async () => {
    const tree = await repoProject('pruned');
    const gone = await createWorktree('pruned', { name: 'gone' });
    const kept = await createWorktree('pruned', { name: 'kept' });
    await git(tree, 'worktree', 'remove', '--force', gone.worktreePath);
    for (const [surface, read] of Object.entries(SURFACES)) {
      assert.deepEqual((await rowOf('pruned', read)).worktrees.map((w) => w.worktreeName), [kept.worktreeName], surface);
    }
  });

  // PINS: paths and branch names are data. Names made of shell syntax are
  // measured correctly and nothing in them runs.
  test('shell syntax in a path and in branch names is measured, never run', async () => {
    const canary = path.join(home, 'canary');
    const dir = `a'b"c $(touch ${canary.replaceAll('/', '\\057')}) \`touch canary\`; touch canary`;
    const tree = await seedRepo(path.join(projectsRoot, dir));
    await registerLocalProject('hostile', tree);
    const base = "q'$(touch${IFS}canary)`touch${IFS}canary`\";touch${IFS}canary";
    await git(tree, 'checkout', '-q', '-b', base);
    const wt = await createWorktree('hostile', { name: 'wt' });
    await commit(wt.worktreePath, 'work');
    await withUpstream(tree, { ahead: 2, behind: 0 });
    const row = await rowOf('hostile');
    assert.equal(row.isGitRepo, true);
    assert.deepEqual(row.mergeStatus, { ahead: 2, behind: 0, upstream: `origin/${base}` });
    assert.equal(row.worktrees[0].baseBranch, base);
    assert.deepEqual(row.worktrees[0].mergeStatus, { ahead: 1, behind: 2 });
    for (const at of [home, projectsRoot, tree]) {
      assert.equal((await fs.readdir(at)).some((n) => n === 'canary'), false, `nothing ran in ${at}`);
    }
  });

  // PINS: line 1 of CONVENTIONS.md is read whatever its ending, and a missing
  // file is "unset" rather than an error.
  test('the convention selection: LF, CRLF, no trailing newline, empty, missing', async () => {
    const marker = '<!-- cc:conventions design-guidelines -->';
    const files = { lf: `${marker}\nbody\n`, crlf: `${marker}\r\nbody\r\n`, bare: marker, empty: '', missing: null };
    for (const [name, text] of Object.entries(files)) {
      const tree = await repoProject(name);
      if (text !== null) await fs.writeFile(path.join(tree, 'CONVENTIONS.md'), text);
    }
    const rows = Object.fromEntries((await restRows()).map((p) => [p.name, p.conventions]));
    const chosen = { mode: 'selected', slugs: ['design-guidelines'], unresolved: [] };
    const unset = { mode: 'unset', unresolved: [] };
    assert.deepEqual(rows, { lf: chosen, crlf: chosen, bare: chosen, empty: unset, missing: unset });
  });

  // PINS: a CONVENTIONS.md that cannot be read is that field's error, and the
  // git facts beside it are still measured.
  test('an unreadable CONVENTIONS.md touches only its own field', async (t) => {
    const asDir = await repoProject('as-dir');
    await fs.mkdir(path.join(asDir, 'CONVENTIONS.md'));
    const looped = await repoProject('looped');
    await fs.symlink('CONVENTIONS.md', path.join(looped, 'CONVENTIONS.md'));
    const names = ['as-dir', 'looped'];
    // Root reads a mode-0 file, so that shape proves nothing there.
    if (process.getuid?.() !== 0) {
      const locked = await repoProject('locked');
      await fs.writeFile(path.join(locked, 'CONVENTIONS.md'), 'x\n');
      await fs.chmod(path.join(locked, 'CONVENTIONS.md'), 0);
      names.push('locked');
    }
    const rows = await restRows();
    for (const name of names) {
      await t.test(name, () => {
        const row = rows.find((p) => p.name === name);
        assert.deepEqual(Object.keys(row.conventions), ['error']);
        assert.ok(row.conventions.error.length > 0);
        assert.equal(row.isGitRepo, true);
        assert.equal(row.unbornHead, false);
        assert.equal(row.systemUnreachable, null);
      });
    }
  });
});

describe('one command per project', () => {
  // PINS: a listing costs each project exactly ONE command on its System,
  // however many worktrees it has — local and remote, REST and MCP.
  for (const [surface, read] of Object.entries(SURFACES)) {
    test(`a local and a remote project with two worktrees each cost one exec apiece: ${surface}`, async () => {
      await repoProject('near');
      const remote = await bindRemoteSystem();
      const tree = await seedRepo(path.join(remote.root, 'far'));
      assert.equal((await adoptProject('far', tree, { system: remote.id })).ok, true);
      for (const p of ['near', 'far']) for (const name of ['a', 'b']) await createWorktree(p, { name });
      const cwds = [];
      const count = (run, _spec, opts) => { cwds.push(opts.cwd); return run(); };
      const local = localSystem();
      const far = await systemById(remote.id, null, 'test');
      const both = liveSystemProto(local) === liveSystemProto(far);
      const rows = await withExec(local, count, () => (both ? read() : withExec(far, count, read)));
      assert.deepEqual(rows.map((p) => [p.name, p.isGitRepo, p.worktrees.length]), [['far', true, 2], ['near', true, 2]]);
      assert.deepEqual(cwds.sort(), [path.join(projectsRoot, 'near'), tree].sort());
    });
  }

  // PINS: the pool. However many projects list at once, over both surfaces
  // together, at most 8 commands run at a time, and all of them get their turn.
  test('two listings of twenty projects run at most 8 commands at once and finish', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    for (const n of names) await repoProject(n);
    let active = 0, peak = 0, open;
    const gate = new Promise((r) => { open = r; });
    const held = async (run) => {
      peak = Math.max(peak, ++active);
      try { await gate; return await run(); } finally { active--; }
    };
    await withExec(localSystem(), held, async () => {
      const reads = Promise.all([restRows(), mcpRows()]);
      await waitFor(() => active >= 8);
      open();
      for (const rows of await reads) {
        assert.deepEqual(rows.map((p) => [p.name, p.isGitRepo]), names.map((n) => [n, true]));
      }
    });
    assert.equal(peak, 8);
  });
});

describe('an answer that never arrived is not an answer', () => {
  // PINS: a probe that could not finish says so on its own row — cut-off or
  // garbled output, a shell that failed, a dead transport — and never reads as
  // "not a repo", nor costs another project its facts.
  const FULL = '\0absent\0\0.git\n\0' + '0\0\0';
  for (const [what, result] of Object.entries({
    'no output at all': { stdout: '' },
    'a run cut inside a record': { stdout: FULL.slice(0, -2) },
    'a repo whose later records are missing': { stdout: FULL },
    'a shell that exited non-zero': { stdout: FULL, code: 2, stderr: 'sh: boom' },
    'output past the fence': { stdout: FULL, code: 1, outputOverflowed: true },
    'a dead transport': { code: 1, spawnError: 'provider exited (code 9): ENOENT', transportFailure: true },
  })) {
    test(`${what} leaves isGitRepo absent and names a reason`, async () => {
      const broken = await repoProject('broken');
      await repoProject('healthy');
      const answer = (run, _spec, opts) => (opts.cwd === broken ? Promise.resolve(execResult(result)) : run());
      await withExec(localSystem(), answer, async () => {
        for (const [surface, read] of Object.entries(SURFACES)) {
          const rows = await read();
          const row = rows.find((p) => p.name === 'broken');
          assert.equal(row.isGitRepo, undefined, `${surface}: ${JSON.stringify(row)}`);
          assert.equal(typeof row.systemUnreachable, 'string', surface);
          assert.equal(row.unbornHead, false, surface);
          assert.equal(rows.find((p) => p.name === 'healthy').isGitRepo, true, surface);
        }
      });
    });
  }
});

describe('two surfaces, two freshness rules', () => {
  // PINS: MCP list_projects never answers from the REST listing's cache. The
  // REST read beside it proves the cache was warm and stale.
  test('list_projects measures again while the REST listing serves its cached row', async () => {
    await repoProject('p');
    const wt = await createWorktree('p', { name: 'w' });
    const ahead = async (read) => (await rowOf('p', read)).worktrees[0].mergeStatus.ahead;
    resetProjectsCache(60_000);
    try {
      assert.equal(await ahead(restRows), 0);
      await commit(wt.worktreePath, 'work');
      assert.equal(await ahead(restRows), 0, 'premise: the cache is warm');
      assert.equal(await ahead(mcpRows), 1);
    } finally { resetProjectsCache(0); }
  });
});

describe('the deadline and the pool', () => {
  // Without process-group signalling a provider reaches only the shell cc started,
  // not the git under it.
  const killsTree = (sys) => sys instanceof LocalSystem || sys.capabilities.processGroupSignal;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const facts = (name, signal) => projectFacts.measureProjectFacts({ name, path: path.join(projectsRoot, name) }, { signal });

  // PINS: a probe past its deadline is really killed — the process is gone, not
  // merely abandoned — and the row states the missed deadline, on both surfaces,
  // with no git fact beside it.
  test('a git that never returns is killed at the deadline and the row says so', async () => {
    await repoProject('stuck');
    const bin = await mkdtemp('cc-stuck-git-');
    const pids = path.join(bin, 'pids');
    await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\necho $$ >> '${pids}'\nexec sleep 600\n`, { mode: 0o755 });
    projectFacts._setProbeLimitsForTest({ deadlineMs: 700 });
    await withSystemEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
      for (const [surface, read] of Object.entries(SURFACES)) {
        await fs.rm(pids, { force: true });
        const row = await rowOf('stuck', read);
        assert.match(String(row.systemUnreachable), /did not arrive within/, surface);
        assert.equal(row.isGitRepo, undefined, surface);
        const started = (await fs.readFile(pids, 'utf8')).trim().split('\n').map(Number);
        assert.equal(started.length, 1, `${surface}: premise, the probe reached git`);
        if (killsTree(localSystem())) await waitFor(() => !started.some(alive));
        else process.kill(started[0], 'SIGKILL');
      }
    });
  });

  // PINS: whatever way a probe ends — dead transport, reported timeout, a throw,
  // a command that never settles — its slot comes back. More projects of each
  // kind than there are slots, and the healthy one queued last is still measured.
  for (const [how, end] of Object.entries({
    'a dead transport': async () => execResult({ code: 1, spawnError: 'provider exited', transportFailure: true }),
    'a reported timeout': async () => execResult({ code: 124, timedOut: true }),
    'a throw': async () => { throw new Error('boom'); },
    'a command that never settles': () => new Promise(() => {}),
  })) {
    test(`more projects than slots ending in ${how} do not starve the next one`, async () => {
      const bad = Array.from({ length: projectFacts.PROBE_POOL_SIZE + 2 }, (_, i) => `bad${i}`);
      for (const n of [...bad, 'healthy']) await repoProject(n);
      projectFacts._setProbeLimitsForTest({ deadlineMs: 1500, slackMs: 50 });
      const answer = (run, _spec, opts) => (path.basename(opts.cwd) === 'healthy' ? run() : end());
      await withExec(localSystem(), answer, async () => {
        const lost = bad.map((n) => facts(n));
        const healthy = await facts('healthy');
        assert.equal(healthy.facts?.isGitRepo, true, JSON.stringify(healthy));
        for (const m of await Promise.all(lost)) assert.equal(m.facts?.isGitRepo, undefined, JSON.stringify(m));
      });
    });
  }

  // PINS: a missed deadline is its own outcome and an established failure is
  // not one: only the first may leave earlier facts standing.
  test('a timeout is `missed`, a dead transport is facts that say unreachable', async () => {
    await repoProject('p');
    const as = (r) => withExec(localSystem(), async () => execResult(r), () => facts('p'));
    const timedOut = await as({ code: 124, timedOut: true });
    assert.equal(typeof timedOut.missed, 'string');
    assert.equal('facts' in timedOut, false);
    const dead = await as({ code: 1, spawnError: 'provider exited', transportFailure: true });
    assert.equal('missed' in dead, false);
    assert.equal(typeof dead.facts.systemUnreachable, 'string');
  });

  // PINS: a probe abandoned while it waits for a slot never runs.
  test('an aborted probe still in the queue starts no command', async () => {
    const names = Array.from({ length: projectFacts.PROBE_POOL_SIZE }, (_, i) => `busy${i}`);
    for (const n of [...names, 'late']) await repoProject(n);
    const ran = [];
    let open;
    const gate = new Promise((r) => { open = r; });
    await withExec(localSystem(), async (run, _spec, opts) => { ran.push(path.basename(opts.cwd)); await gate; return run(); }, async () => {
      const busy = names.map((n) => facts(n));
      await waitFor(() => ran.length === names.length);
      const ctl = new AbortController();
      const late = facts('late', ctl.signal);
      await waitFor(() => projectFacts._queuedProbes() === 1);
      ctl.abort();
      assert.equal(typeof (await late).missed, 'string');
      open();
      for (const m of await Promise.all(busy)) assert.equal(m.facts.isGitRepo, true);
      assert.deepEqual(ran.sort(), names.sort());
    });
  });

  // PINS: abandoning queued probes, more of them than there are slots, costs the
  // pool nothing: once the busy ones end, exactly a full pool runs at once again.
  test('probes aborted in the queue leave the pool at full capacity', async () => {
    const size = projectFacts.PROBE_POOL_SIZE;
    await repoProject('p');
    const start = (n, signal) => Array.from({ length: n }, () => facts('p', signal));
    let started = 0;
    let open;
    let gate;
    const hold = () => { started = 0; gate = new Promise((r) => { open = r; }); };
    hold();
    await withExec(localSystem(), async (run) => { started++; await gate; return run(); }, async () => {
      try {
        const busy = start(size);
        await waitFor(() => started === size);
        const ctl = new AbortController();
        const abandoned = start(size + 1, ctl.signal);
        await waitFor(() => projectFacts._queuedProbes() === size + 1);
        ctl.abort();
        for (const m of await Promise.all(abandoned)) assert.equal(typeof m.missed, 'string');
        open();
        await Promise.all(busy);

        hold();
        const next = start(size + 1);
        await waitFor(() => started === size && projectFacts._queuedProbes() === 1);
        open();
        for (const m of await Promise.all(next)) assert.equal(m.facts?.isGitRepo, true, JSON.stringify(m));
      } finally { open(); }
    });
  });
});
