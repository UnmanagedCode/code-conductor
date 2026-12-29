// `gitIdentityMissing` and its `gitIdentityHint` on the create and adopt
// results: which fields they name, which tree and system are asked, and when
// they stay absent.
//
// THIS FILE OWNS ITS GLOBAL GIT CONFIG, the way
// tests/project-initial-commit.test.mjs does and for its reasons: the variables
// are set at MODULE SCOPE, before any provider child inherits them, and a test
// varies the identity by rewriting the file.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from './tmpRegistry.mjs';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import { git, referenceLaunch } from './remoteSystem.mjs';
import { liveSystemProto } from './systemHandle.mjs';
import { createProject, adoptProject } from '../src/projects.ts';
import { hasUnbornHead } from '../src/worktrees.ts';
import { addSystem } from '../src/appSettings.ts';
import { localSystem, disposeSystemHandles } from '../src/systems/registry.ts';
import { hostPlatform } from '../src/platform/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');

const cfgDir = await mkdtemp('cc-gitident-');
const CFG_FILE = path.join(cfgDir, 'gitconfig');
const GIT_ISOLATION = '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n';
const NAME_LINE = '\tname = Dev Person\n';
const EMAIL_LINE = '\temail = dev@example.invalid\n';
const BOTH = `[user]\n${NAME_LINE}${EMAIL_LINE}`;
// git refuses to guess an identity, so a commit cc cannot make stays unmade.
const NONE = '[user]\n\tuseConfigOnly = true\n';
const ALL_MISSING = ['user.name', 'user.email'];

function gitConfig(extra = '', file = CFG_FILE) {
  writeFileSync(file, GIT_ISOLATION + extra);
}

const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
gitConfig(NONE);
process.env.GIT_CONFIG_GLOBAL = CFG_FILE;
process.env.GIT_CONFIG_NOSYSTEM = '1';

let ctx, home;

before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); });
after(async () => {
  await ctx.close();
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
});
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  ctx.projectsRoot = r.projectsRoot;
  ctx.claudeProjectsRoot = r.claudeProjectsRoot;
  gitConfig(NONE);
});
afterEach(async () => {
  await ctx.instances.shutdown();
  disposeSystemHandles();
  await rmrf(home);
});

// A repo outside the projects root with no identity of its own.
async function outsideRepo() {
  const dir = await mkdtemp('cc-gitident-repo-');
  await git(dir, 'init', '-q');
  return dir;
}

async function adopted(name, dir, opts) {
  const res = await adoptProject(name, dir, opts);
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

async function withWarnings(fn) {
  const warnings = [];
  const orig = console.warn;
  console.warn = (...a) => { warnings.push(a.map(String).join(' ')); };
  try {
    return { result: await fn(), warnings };
  } finally {
    console.warn = orig;
  }
}

// Answer for git on the local system wherever `answer(argv)` returns a result;
// every other exec runs for real.
async function withGitStub(answer, body) {
  const proto = liveSystemProto(localSystem());
  const orig = proto.exec;
  proto.exec = async function (spec, opts) {
    const argv = spec?.argv ?? [];
    const fault = argv[0] === 'git' ? answer(argv) : null;
    if (!fault) return orig.call(this, spec, opts);
    return {
      code: 1, stdout: '', stderr: '', output: '', truncated: false, durationMs: 1,
      timedOut: false, spawnError: null, ...fault,
    };
  };
  try { return await body(); } finally { proto.exec = orig; }
}

test('create and adopt name exactly the unset identity fields', async (t) => {
  const rows = [
    ['none', NONE, ALL_MISSING],
    ['name only', `${NONE}${NAME_LINE}`, ['user.email']],
    ['email only', `${NONE}${EMAIL_LINE}`, ['user.name']],
    ['both', BOTH, undefined],
    ['blank name', `${NONE}\tname = "  "\n${EMAIL_LINE}`, ['user.name']],
  ];
  for (const [i, [label, config, missing]] of rows.entries()) {
    for (const [verb, run] of [
      ['create', () => createProject(`row-create-${i}`)],
      ['adopt', async () => adopted(`row-adopt-${i}`, await outsideRepo())],
    ]) {
      await t.test(`${verb}: ${label}`, async () => {
        // Inside the subtest: the root beforeEach runs ahead of each one.
        gitConfig(config);
        const res = await run();
        assert.deepEqual(res.gitIdentityMissing, missing);
        assert.equal('gitIdentityMissing' in res, missing !== undefined);
        // The two keys never appear apart.
        assert.equal('gitIdentityHint' in res, missing !== undefined);
        if (!missing) return;
        // The hint names exactly the missing fields, and how the caller sets them.
        assert.deepEqual(res.gitIdentityHint.match(/user\.\w+/g), missing);
        assert.match(res.gitIdentityHint, /git config --global/);
        assert.match(res.gitIdentityHint, /project_bash/);
      });
    }
  }
});

test('an identity set only in the adopted repository\'s own config counts', async () => {
  const dir = await outsideRepo();
  await git(dir, 'config', 'user.name', 'Local Person');
  await git(dir, 'config', 'user.email', 'local@example.invalid');
  assert.equal('gitIdentityMissing' in await adopted('local-ident', dir), false);
});

test('the adopted repository\'s own value decides over the global one, blank included', async (t) => {
  const blankGlobal = `${NONE}\tname = ""\n\temail = ""\n`;
  const rows = [
    ['blank local over a set global', BOTH, ['', ''], ALL_MISSING],
    ['set local over a blank global', blankGlobal, ['Local Person', 'local@example.invalid'], undefined],
  ];
  for (const [i, [label, global, [name, email], missing]] of rows.entries()) {
    await t.test(label, async () => {
      gitConfig(global);
      const dir = await outsideRepo();
      await git(dir, 'config', 'user.name', name);
      await git(dir, 'config', 'user.email', email);
      assert.deepEqual((await adopted(`precedence-${i}`, dir)).gitIdentityMissing, missing);
    });
  }
});

test('the REST create and adopt routes carry both keys', async () => {
  const created = await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'rest-create' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.gitIdentityMissing, ALL_MISSING);
  assert.equal(typeof created.body.gitIdentityHint, 'string');
  const res = await api(ctx.baseUrl, 'POST', '/api/projects/external', { name: 'rest-adopt', path: await outsideRepo() });
  assert.equal(res.body.ok, true, JSON.stringify(res.body));
  assert.deepEqual(res.body.gitIdentityMissing, ALL_MISSING);
  assert.equal(typeof res.body.gitIdentityHint, 'string');
});

test('relocating and replacing a stale record report the field', async (t) => {
  for (const action of ['relocate', 'replace']) {
    await t.test(action, async () => {
      const gone = await outsideRepo();
      await adopted(`stale-${action}`, gone);
      await rmrf(gone);
      const res = await adopted(`stale-${action}`, await outsideRepo(), { onStaleRecord: action });
      assert.deepEqual(res.gitIdentityMissing, ALL_MISSING);
    });
  }
});

test('adopting a directory that is not a git repo reports nothing', async () => {
  const res = await adopted('plain', await mkdtemp('cc-gitident-plain-'));
  assert.equal('gitIdentityMissing' in res, false);
  assert.equal('gitIdentityHint' in res, false);
});

test('a create whose git init fails reports gitSkipped and no identity field', async () => {
  const res = await withGitStub(
    argv => argv.includes('init') ? { code: 128, stderr: 'fatal: no' } : null,
    () => createProject('skipped'),
  );
  assert.ok(res.gitSkipped);
  assert.equal('gitIdentityMissing' in res, false);
  assert.equal('gitIdentityHint' in res, false);
});

test('a create whose scaffold commit fails or is refused still reports the field', async (t) => {
  await t.test('failing pre-commit hook', async () => {
    const hooks = path.join(home, 'hooks');
    await fs.mkdir(hooks, { recursive: true });
    await fs.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    gitConfig(`${NONE}[core]\n\thooksPath = ${hooks}\n`);
    const res = await createProject('hooked');
    assert.equal(await hasUnbornHead(localSystem(), res.path), true);
    assert.deepEqual(res.gitIdentityMissing, ALL_MISSING);
  });
  await t.test('work tree redirected by the init template', async () => {
    const foreign = path.join(home, 'someones-tree');
    const template = path.join(home, 'git-template');
    await fs.mkdir(foreign, { recursive: true });
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, 'config'), `[core]\n\tworktree = ${foreign}\n`);
    gitConfig(`${NONE}[init]\n\ttemplateDir = ${template}\n`);
    const { result: res, warnings } = await withWarnings(() => createProject('redirected'));
    assert.ok(warnings.some(w => /different repository/.test(w)), JSON.stringify(warnings));
    assert.deepEqual(res.gitIdentityMissing, ALL_MISSING);
  });
});

test('the identity is read on the system that holds the project', { skip: !hostPlatform.capabilities.remoteSystems }, async (t) => {
  const rows = [
    ['set there, unset here', BOTH, NONE, undefined],
    ['unset there, set here', NONE, BOTH, ALL_MISSING],
  ];
  for (const [i, [label, there, here, missing]] of rows.entries()) {
    await t.test(label, async () => {
      const farConfig = path.join(cfgDir, `far-${i}`);
      gitConfig(there, farConfig);
      gitConfig(here);
      const system = `identbox-${i}`;
      await addSystem({
        id: system, label: 'Identity box',
        launch: ['env', `GIT_CONFIG_GLOBAL=${farConfig}`, 'GIT_CONFIG_NOSYSTEM=1', ...referenceLaunch()],
      });
      const root = await fs.realpath(await mkdtemp('cc-gitident-remote-'));
      const created = await createProject(`far-create-${i}`, { system, systemPath: path.join(root, 'created') });
      assert.deepEqual(created.gitIdentityMissing, missing);
      const existing = path.join(root, 'existing');
      await fs.mkdir(existing);
      await git(existing, 'init', '-q');
      const res = await adopted(`far-adopt-${i}`, existing, { system });
      assert.deepEqual(res.gitIdentityMissing, missing);
    });
  }
});

test('a probe that could not run is never reported as missing, and the call succeeds with a warning', async (t) => {
  const faults = [
    ['timed out', { code: 124, timedOut: true }],
    ['transport failure', { spawnError: 'provider went away' }],
    ['git never started', { spawnError: 'spawn git ENOENT' }],
    ['exit 1 with no stderr', {}],
    ['exit 128', { code: 128, stderr: 'fatal: bad config' }],
  ];
  const probeFailed = /could not read the git identity/;
  for (const [i, [label, fault]] of faults.entries()) {
    for (const verb of ['create', 'adopt']) {
      await t.test(`${verb}: ${label}`, async () => {
        const dir = verb === 'adopt' ? await outsideRepo() : null;
        let hits = 0;
        const { result: res, warnings } = await withWarnings(() => withGitStub(
          argv => argv.includes('config') && argv.includes('--list') ? (hits++, fault) : null,
          () => verb === 'create' ? createProject(`fault-create-${i}`) : adopted(`fault-adopt-${i}`, dir),
        ));
        assert.equal(hits, 1, 'the probe was stubbed');
        assert.equal('gitIdentityMissing' in res, false);
        assert.equal('gitIdentityHint' in res, false);
        assert.equal(warnings.filter(w => probeFailed.test(w)).length, 1, JSON.stringify(warnings));
        if (verb === 'create') {
          // Unborn: nothing was committed under cc's own identity.
          assert.equal(await hasUnbornHead(localSystem(), res.path), true);
        }
      });
    }
  }
});
