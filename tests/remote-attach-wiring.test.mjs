// The remote-backed attach a manager-created session gets at create
// (`attachRemote`, src/instances/remoteAttach.ts), asserted on what PRODUCTION
// built: the instance's SessionRedirect, its tier table, its FuseSession and
// its plan, and the session's own stream. The unit suites prove the same
// properties of hand-built tables and redirects. These prove the create path
// wires them.
//
// THE RIG: a remote system whose provider advertises a mirror root WIDER than
// the project and two nested excludes, so the advertised geometry differs from
// the project's own path in every field a wrong wire could swap. The launcher
// is a stub whose `launch` throws: everything under test is decided at CREATE,
// and the instance is registered before launch runs, so nothing is spawned or
// mounted (the A10-LIVE technique in tests/systems-remote-worker.test.mjs).
// CLAUDE_BIN is pinned to an executable in a temp dir, so the launcher pin and
// the mark path are a path no other table entry shares.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf, waitFor } from './helpers.mjs';
import { seedRepo } from './remoteSystem.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { adoptProject, claudeConfigFarmRoot, claudeProjectsRoot, remoteConfigDir } from '../src/projects.ts';
import { claudeConfigDir } from '../src/claudeConfigDir.ts';
import { attachmentsDir } from '../src/worktrees.ts';
import { addSystem } from '../src/appSettings.ts';
import { disposeSystemHandles } from '../src/systems/registry.ts';
import { BOOT_ID } from '../src/bootId.ts';
import { fuseRunDir } from '../src/systems/fuse/plan.ts';
import { classifyForTool, resolveTierEntry } from '../src/systems/fuse/tierTable.ts';
import { sessionTmpDir } from '../src/instances.ts';

const SCENARIO = new URL('./fixtures/scenario-instance.json', import.meta.url).pathname;
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mirrorFixtureProvider.mjs');

describe('attachRemote, as the create path wires it', () => {
  let ctx, baseUrl, instances, home, box, projPath, cliBin, prevClaudeBin, realLauncher;
  let inst = null;
  let n = 0;

  const throwingLauncher = { launch() { throw new Error('stub launcher: nothing is spawned in this file'); } };

  // One project on its own advertising system per call; returns the instance
  // the create registered, identified by a delta of exactly one.
  async function createRemote() {
    const id = `attachbox${++n}`;
    const project = `attachapp${n}`;
    await addSystem({
      id, label: id,
      launch: ['node', FIXTURE, '--advertise-mirror', box,
        '--advertise-exclude', path.join(projPath, 'vendor'),
        '--advertise-exclude', path.join(projPath, 'vendor', 'inner')],
    });
    assert.equal((await adoptProject(project, projPath, { system: id })).ok, true);
    const idsBefore = new Set(instances.byId.keys());
    const r = await api(baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions' });
    const fresh = [...instances.byId.keys()].filter(k => !idsBefore.has(k));
    assert.equal(fresh.length, 1, `exactly one instance should have been registered: ${r.status} ${JSON.stringify(r.body)}`);
    const created = instances.byId.get(fresh[0]);
    assert.notEqual(created._redirect, null, 'the session was not redirected');
    assert.notEqual(created._fuse, null, 'the session got no union');
    return created;
  }

  before(async () => {
    ctx = await bootServer({ scenarioPath: SCENARIO });
    ({ baseUrl, instances } = ctx);
    ({ home } = await freshProjectsRoot());
    box = await fs.realpath(await mkdtemp('cc-attach-box-'));
    projPath = path.join(box, 'proj');
    await seedRepo(projPath);
    const binDir = await fs.realpath(await mkdtemp('cc-attach-bin-'));
    cliBin = path.join(binDir, 'claude-under-test');
    await fs.writeFile(cliBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    prevClaudeBin = process.env.CLAUDE_BIN;
    process.env.CLAUDE_BIN = cliBin;
    realLauncher = instances._claudeLauncher;
    instances._claudeLauncher = throwingLauncher;
    inst = await createRemote();
  });

  after(async () => {
    if (instances) instances._claudeLauncher = realLauncher;
    if (prevClaudeBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prevClaudeBin;
    if (ctx) await ctx.instances.shutdown();
    disposeSystemHandles();
    if (home) await rmrf(home);
    if (ctx) await ctx.close();
  });

  const session = () => ({ exclude: [], mirrorRoot: box, systemId: inst._redirect.systemId, systemPath: projPath });
  const access = (p) => classifyForTool(inst._redirect.tiers, session(), p);

  // PINS: the plan, the run dir and the boot id are THIS instance's — a plan
  // keyed by anything else (the project, another id) points the daemon at
  // another session's run dir, and a foreign boot id makes the boot sweep
  // treat a live mount as a leftover.
  test('the fuse plan, its run dir and its boot id are keyed by this instance', () => {
    const plan = inst._fuse.plan;
    assert.equal(plan.instanceId, inst.id);
    assert.equal(plan.rundir, fuseRunDir(inst.id));
    assert.equal(inst._fuse.ccBootId, BOOT_ID);
  });

  // PINS: the tier table hides THIS instance's run dir (its own mount
  // scaffolding) from the session.
  test("the tier table hides this instance's own run dir", () => {
    const e = resolveTierEntry(inst._redirect.tiers, path.join(fuseRunDir(inst.id), 'root', 'x'));
    assert.ok(e, 'no tier entry covers the run dir');
    assert.equal(e.tier, 'hide');
    assert.equal(e.prefix, fuseRunDir(inst.id));
  });

  // PINS: the daemon's marking event is the resolved CLI launch command — the
  // behavioural half of 2c-bis's source check.
  test('the plan marks the resolved CLI launch command', () => {
    assert.equal(inst._fuse.plan.markPath, cliBin);
  });

  // PINS: the table's project tier carries the project's own path on its
  // system, distinct from the wider advertised mirror root, and the rendered
  // pins carry it.
  test("the tier table's project boundary is the project's path on its system", () => {
    const tiers = inst._redirect.tiers;
    assert.notEqual(projPath, box, 'premise: the mirror root is wider than the project');
    assert.ok(tiers.some(e => e.tier === 'project' && e.prefix === projPath),
      'no project-tier entry at the project path');
    assert.ok(inst._fuse.plan.pinsText.split('\n').includes(`project\t${projPath}`),
      'the rendered pins carry no project rule for the project path');
    assert.equal(inst._redirect.systemPath, projPath);
  });

  // PINS: the redirect's refusals quote the ADVERTISED mirror root (not the
  // project path) and the ADVERTISED exclude list in its order — the first
  // advertised entry containing the path, which for nested entries is the
  // outer one even though the table's longest match is the inner one.
  test('the redirect quotes the advertised mirror root and exclude list', async () => {
    const outside = await inst._redirect.preToolUse('Read', { file_path: '/cc-attach-outside-every-tier/f' });
    assert.equal(outside.decision, 'deny');
    assert.ok(outside.reason.includes(`only under '${box}'`), outside.reason);

    const excluded = await inst._redirect.preToolUse('Read', { file_path: path.join(projPath, 'vendor', 'inner', 'f') });
    assert.equal(excluded.decision, 'deny');
    assert.ok(excluded.reason.includes(`advertises '${path.join(projPath, 'vendor')}' as excluded`), excluded.reason);
  });

  // PINS: the redirect reads the fault surface LIVE through the instance:
  // `faultAt` and `settle` reach whatever control server `inst._fuse` holds at
  // call time, and their answers decide the tool's fate.
  test("the redirect's faultAt and settle reach the instance's current control server", async () => {
    const p = path.join(projPath, 'f.txt');
    const calls = [];
    const fault = { kind: 'over-cap', size: 10, cap: 5, refuses: 'all' };
    const realFuse = inst._fuse;
    inst._fuse = {
      controlServer: {
        faultAt: (q) => { calls.push(['faultAt', q]); return fault; },
        settle: async (q) => { calls.push(['settle', q]); },
      },
    };
    try {
      const pre = await inst._redirect.preToolUse('Read', { file_path: p });
      assert.equal(pre.decision, 'deny', "the control server's fault did not refuse the tool");
      const note = await inst._redirect.postToolUse('Write', { file_path: p }, null);
      assert.equal(typeof note, 'string', "the control server's fault did not reach the post-tool note");
    } finally {
      inst._fuse = realFuse;
    }
    assert.deepEqual(calls, [['faultAt', p], ['settle', p], ['faultAt', p]]);
  });

  // PINS: the redirect's H and its fallback reach the instance's CURRENT control
  // server: an allowed file tool calls its `revalidate` with the tool's path,
  // and a revalidation that fails calls its `invalidateAll` with the reason.
  test("the redirect's revalidate and invalidateKnowledge reach the instance's current control server", async () => {
    const p = path.join(projPath, 'f.txt');
    const calls = [];
    const realFuse = inst._fuse;
    inst._fuse = {
      controlServer: {
        faultAt: () => null,
        settle: async () => {},
        revalidate: async (q) => { calls.push(['revalidate', q]); throw new Error('the provider is gone'); },
        invalidateAll: (why) => { calls.push(['invalidateAll', why]); },
      },
    };
    try {
      assert.equal((await inst._redirect.preToolUse('Read', { file_path: p })).decision, 'allow');
    } finally {
      inst._fuse = realFuse;
    }
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.deepEqual(calls[0], ['revalidate', p]);
    assert.equal(calls[1][0], 'invalidateAll');
    assert.match(calls[1][1], /failed: the provider is gone/);
  });

  // PINS: each declared local root classifies as declared, with the
  // longest-prefix rule production uses (a plans dir inside a denied config
  // dir is reachable; the rest of that dir is not).
  test('each local root classifies with its declared access', () => {
    const farm = claudeConfigFarmRoot();
    const own = remoteConfigDir(inst.transcriptPlace);
    const cases = [
      ['attachments', path.join(attachmentsDir(inst.project, null), 'up.png'), attachmentsDir(inst.project, null), 'allow'],
      ["the session's tmp dir", path.join(sessionTmpDir(inst.id), 'task.out'), sessionTmpDir(inst.id), 'allow'],
      ["this remote's plans", path.join(own, 'plans', 'p.md'), path.join(own, 'plans'), 'allow'],
      ["this remote's config", path.join(own, 'settings.json'), own, 'deny'],
      ['the farm', path.join(farm, 'some-other-remote', '.claude', 'settings.json'), farm, 'deny'],
      ["the host's plans", path.join(claudeConfigDir(), 'plans', 'p.md'), path.join(claudeConfigDir(), 'plans'), 'allow'],
      ["the host's config", path.join(claudeConfigDir(), 'credentials.json'), claudeConfigDir(), 'deny'],
      ["every session's transcripts", path.join(claudeProjectsRoot(), 'enc', 's.jsonl'), claudeProjectsRoot(), 'deny'],
    ];
    for (const [what, p, prefix, want] of cases) {
      const e = resolveTierEntry(inst._redirect.tiers, p);
      // Premise: the probe lands on THAT local root, not a shorter neighbour.
      assert.equal(e?.prefix, prefix, `${what}: ${p} resolves to ${e?.prefix}, not its own root`);
      assert.equal(e.localRoot, true, `${what}: not a declared local root`);
      const v = access(p);
      assert.equal(v.decision, want, `${what}: ${p} classified ${v.decision}`);
      if (want === 'deny') assert.equal(v.class, 'host-pinned', `${what}: denied as ${v.class}`);
    }
  });

  // PINS: a source override is reported on THAT session's own stream, once,
  // naming the root, and reaches the plan.
  test('a source override reaches the plan and is reported once on the session stream', async () => {
    const overrideRoot = await fs.realpath(await mkdtemp('cc-attach-override-'));
    const prev = process.env.CC_FUSE_SOURCE_OVERRIDE_ROOT;
    process.env.CC_FUSE_SOURCE_OVERRIDE_ROOT = overrideRoot;
    let overridden;
    try {
      overridden = await createRemote();
    } finally {
      if (prev === undefined) delete process.env.CC_FUSE_SOURCE_OVERRIDE_ROOT;
      else process.env.CC_FUSE_SOURCE_OVERRIDE_ROOT = prev;
    }
    assert.equal(overridden._fuse.plan.sourceOverrideRoot, overrideRoot);
    const reports = (i) => i.ring.toArray().filter(e => e.kind === 'system' && e.subtype === 'stderr'
      && e.data.line.includes(`CC_FUSE_SOURCE_OVERRIDE_ROOT=${overrideRoot}`));
    assert.equal(reports(overridden).length, 1);
    assert.equal(reports(inst).length, 0, 'the report reached a session that has no override');
    assert.equal(inst._fuse.plan.sourceOverrideRoot, '', 'the session created without an override has one');
  });

  // PINS: a fuse teardown notifies the manager (its runtime sweep hook).
  // LAST: it tears the shared instance's union down.
  test('a fuse teardown calls the manager back', async () => {
    let calls = 0;
    instances._afterFuseTeardown = () => { calls++; };
    try {
      await inst._fuse.teardown();
      await waitFor(() => calls > 0);
      assert.equal(calls, 1);
    } finally {
      delete instances._afterFuseTeardown;
    }
  });
});
