// The `projects` hint (`{t:'projects'}`) reaches every client exactly once per
// committed change to the project list, its workspaces, its worktrees or a
// project's target — signalled by the shared layer (src/projects.ts,
// src/worktrees.ts), so REST and MCP alike. A refusal or no-op that wrote
// nothing, and a read, send none; a refusal after a write landed sends one.
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { bindRemoteSystem, git, referenceLaunch } from './remoteSystem.mjs';
import { liveSystemProto } from './systemHandle.mjs';
import { createProject, addWorkspace } from '../src/projects.ts';
import { createWorktree, mergeWorktreeIntoParent, removeWorktree, syncWorktree } from '../src/worktrees.ts';
import { addSystem, updateSystem } from '../src/appSettings.ts';
import { _resetForTest as resetProjectsCache } from '../src/projectsCache.ts';
import { measureProjectFacts, unreachableFacts } from '../src/projectFacts.ts';
import { disposeSystemHandles, localSystem } from '../src/systems/registry.ts';

let rpcId = 1;
/** One MCP tools/call's raw result. */
async function callTool(baseUrl, name, args) {
  const res = await fetch(baseUrl + '/mcp?format=text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  return (await res.json()).result;
}

/** A tool's JSON answer, or `{isError, text}` for a refusal it threw. */
async function mcp(baseUrl, name, args) {
  const result = await callTool(baseUrl, name, args);
  const text = result.content[0].text;
  return result.isError ? { isError: true, text } : JSON.parse(text);
}

/**
 * A client socket counting `projects` frames. `projectsFrames()` sends a probe
 * the server answers on the same socket and reads the count once the answer
 * is in: frames on one socket arrive in order, so every hint the server sent
 * before the probe is counted, with no wait for frames that never come.
 */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const frames = [];
  ws.on('message', (raw) => { frames.push(JSON.parse(raw.toString())); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  let probes = 0;
  return {
    async projectsFrames() {
      const reqId = `probe-${++probes}`;
      ws.send(JSON.stringify({ t: 'subscribe', id: 'no-such-instance', reqId }));
      await waitFor(() => frames.some((m) => m.t === 'ack' && m.reqId === reqId));
      return frames.filter((m) => m.t === 'projects').length;
    },
    close: () => ws.close(),
  };
}

/** The `projects` frames `act` caused, read through the probe before and after it. */
async function framesFor(client, act) {
  const before = await client.projectsFrames();
  await act();
  return (await client.projectsFrames()) - before;
}

/**
 * Commit an empty change with git alone: nothing in cc is told. The message is
 * unique, or two such commits on one parent in one second are the same commit.
 */
let commits = 0;
const commit = (dir) => git(dir, 'commit', '-q', '--allow-empty', '-m', `behind cc ${++commits}`);
const rowOf = async (baseUrl, name) => (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === name);
const divergence = async (baseUrl, project, wt) =>
  (await rowOf(baseUrl, project)).worktrees.find((w) => w.worktreeName === wt)?.mergeStatus;

/** Run `body` with a cache that serves what it holds for longer than any test takes. */
async function withWarmCache(body) {
  resetProjectsCache(60_000);
  try { return await body(); } finally { resetProjectsCache(0); }
}

/**
 * Run `body(miss)` with a warm cache whose measurements are real until `miss()`,
 * and from then on all miss their deadline.
 */
async function withMissableCache(body) {
  let missing = false;
  resetProjectsCache(60_000, async (p, opts) => (missing ? { missed: 'did not arrive' } : measureProjectFacts(p, opts)));
  try { return await body(() => { missing = true; }); } finally { resetProjectsCache(0); }
}
/** What a row says about its git facts. */
const factsOf = ({ isGitRepo, systemUnreachable, notRefreshed }) => ({ isGitRepo, systemUnreachable, notRefreshed });
const NOTHING_KNOWN = { isGitRepo: undefined, systemUnreachable: 'did not arrive', notRefreshed: null };

/** Run `body` with `answer(run, argv)` standing in for every git command whose args include `words`. */
async function withGit(words, answer, body) {
  const proto = liveSystemProto(localSystem());
  const orig = proto.exec;
  proto.exec = function (spec, opts) {
    const run = () => orig.call(this, spec, opts);
    return spec.argv?.[0] === 'git' && words.every((w) => spec.argv.includes(w)) ? answer(run) : run();
  };
  try { return await body(); } finally { proto.exec = orig; }
}
const execResult = (over) => ({
  code: 0, stdout: '', stderr: '', output: '', timedOut: false, truncated: false, durationMs: 1, spawnError: null, ...over,
});
/** The command ran to its end on the far side, and the answer never came back. */
const lostAnswer = async (run) => { await run(); return execResult({ code: 1, spawnError: 'provider exited', transportFailure: true }); };

const names = async (baseUrl) => (await api(baseUrl, 'GET', '/api/projects')).body.map((p) => p.name).sort();

describe('the projects hint on the local system', () => {
  let ctx, baseUrl, wsUrl, home, projectsRoot, client;
  before(async () => { ctx = await bootServer(); ({ baseUrl, wsUrl } = ctx); });
  after(async () => { await ctx.close(); });
  beforeEach(async () => {
    ({ home, projectsRoot } = await freshProjectsRoot());
    client = await connect(wsUrl);
    // Positive control: the probe counts hints the server sends with or without the shared signal.
    assert.equal(await framesFor(client, async () => {
      await api(baseUrl, 'POST', '/api/workspaces', { name: 'Probe' });
      await api(baseUrl, 'DELETE', '/api/workspaces/Probe');
    }), 2, 'positive control');
  });
  afterEach(async () => {
    client.close();
    await ctx.instances.shutdown();
    await rmrf(home);
  });

  test('creating a project sends exactly one projects frame, through REST and through MCP create_project', async () => {
    let status = 0;
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'POST', '/api/projects', { name: 'rest-made' })).status;
    }), 1, 'REST create');
    assert.equal(status, 201);
    let made = null;
    assert.equal(await framesFor(client, async () => {
      made = await mcp(baseUrl, 'create_project', { name: 'mcp-made' });
    }), 1, 'MCP create_project');
    assert.equal(made.name, 'mcp-made');
    assert.deepEqual(await names(baseUrl), ['mcp-made', 'rest-made']);
  });

  test('two projects created together send exactly two frames, and the list read after them holds both', async () => {
    let statuses = [];
    assert.equal(await framesFor(client, async () => {
      statuses = (await Promise.all([
        api(baseUrl, 'POST', '/api/projects', { name: 'twin-a' }),
        api(baseUrl, 'POST', '/api/projects', { name: 'twin-b' }),
      ])).map((r) => r.status);
    }), 2);
    assert.deepEqual(statuses, [201, 201]);
    assert.deepEqual(await names(baseUrl), ['twin-a', 'twin-b']);
  });

  test('adopting and deleting a project each send exactly one frame per committed change, a stale-record replace and a delete with a worktree included', async () => {
    const dir = path.join(projectsRoot, 'adopted-dir');
    await fs.mkdir(dir, { recursive: true });
    let adopted = null;
    assert.equal(await framesFor(client, async () => {
      adopted = (await api(baseUrl, 'POST', '/api/projects/external', { name: 'adopted', path: dir })).body;
    }), 1, 'adopt');
    assert.equal(adopted.ok, true, JSON.stringify(adopted));

    await rmrf(dir);
    const moved = path.join(projectsRoot, 'moved-dir');
    await fs.mkdir(moved, { recursive: true });
    let replaced = null;
    assert.equal(await framesFor(client, async () => {
      replaced = (await api(baseUrl, 'POST', '/api/projects/external', { name: 'adopted', path: moved, onStaleRecord: 'replace' })).body;
    }), 1, 'replace a stale record');
    assert.equal(replaced.ok, true, JSON.stringify(replaced));

    await api(baseUrl, 'POST', '/api/projects', { name: 'plain' });
    assert.equal(await framesFor(client, () => api(baseUrl, 'DELETE', '/api/projects/plain')), 1, 'delete');

    await api(baseUrl, 'POST', '/api/projects', { name: 'doomed' });
    const wt = await mcp(baseUrl, 'create_worktree', { project: 'doomed' });
    assert.equal(wt.parentProject, 'doomed', JSON.stringify(wt));
    let deleted = 0;
    assert.equal(await framesFor(client, async () => {
      deleted = (await api(baseUrl, 'DELETE', '/api/projects/doomed')).status;
    }), 1, 'delete with a worktree');
    assert.equal(deleted, 200);
    assert.deepEqual(await names(baseUrl), ['adopted']);
  });

  test('a project delete refused by a dirty worktree sends no frame when it dropped nothing, and exactly one after dropping a clean worktree first', async () => {
    // The cascade removes worktrees oldest first and refuses at the first dirty one.
    await api(baseUrl, 'POST', '/api/projects', { name: 'stuck' });
    const lone = await mcp(baseUrl, 'create_worktree', { project: 'stuck' });
    await fs.writeFile(path.join(lone.worktreePath, 'dirty.txt'), 'uncommitted\n');
    let status = 0;
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'DELETE', '/api/projects/stuck')).status;
    }), 0, 'refused before any write');
    assert.equal(status, 409);

    await api(baseUrl, 'POST', '/api/projects', { name: 'partial' });
    const clean = await mcp(baseUrl, 'create_worktree', { project: 'partial' });
    const dirty = await mcp(baseUrl, 'create_worktree', { project: 'partial' });
    await fs.writeFile(path.join(dirty.worktreePath, 'dirty.txt'), 'uncommitted\n');
    status = 0;
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'DELETE', '/api/projects/partial')).status;
    }), 1, 'refused after the clean worktree was dropped');
    assert.equal(status, 409);
    const row = (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'partial');
    assert.deepEqual(row.worktrees.map((w) => w.worktreeName), [dirty.worktree]);
    assert.notEqual(clean.worktree, dirty.worktree);
  });

  test('assigning a workspace sends exactly one frame through REST and through MCP set_project_workspace, a newly named workspace included', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'member' });
    let rest = null;
    assert.equal(await framesFor(client, async () => {
      rest = (await api(baseUrl, 'PUT', '/api/projects/member/workspace', { workspace: 'Fresh-A' })).body;
    }), 1, 'REST assign');
    assert.equal(rest.workspace, 'Fresh-A');
    let viaMcp = null;
    assert.equal(await framesFor(client, async () => {
      viaMcp = await mcp(baseUrl, 'set_project_workspace', { project: 'member', workspace: 'Fresh-B' });
    }), 1, 'MCP assign');
    assert.equal(viaMcp.workspace, 'Fresh-B');
    const workspaces = (await api(baseUrl, 'GET', '/api/workspaces')).body.map((w) => w.name);
    assert.deepEqual(workspaces, ['Fresh-A', 'Fresh-B']);
  });

  test('creating, renaming and deleting a workspace each send exactly one frame through REST and through MCP', async () => {
    assert.equal(await framesFor(client, () => api(baseUrl, 'POST', '/api/workspaces', { name: 'W1' })), 1, 'REST create');
    assert.equal(await framesFor(client, () => mcp(baseUrl, 'create_workspace', { name: 'W2' })), 1, 'MCP create');
    for (const p of ['m1', 'm2']) {
      await api(baseUrl, 'POST', '/api/projects', { name: p });
      await api(baseUrl, 'PUT', `/api/projects/${p}/workspace`, { workspace: 'W1' });
    }
    let renamed = null;
    assert.equal(await framesFor(client, async () => {
      renamed = (await api(baseUrl, 'PUT', '/api/workspaces/W1', { name: 'W1b' })).body;
    }), 1, 'REST rename of a two-member workspace');
    assert.deepEqual(renamed.movedProjects, ['m1', 'm2']);
    assert.equal(await framesFor(client, () => mcp(baseUrl, 'rename_workspace', { oldName: 'W2', newName: 'W2b' })), 1, 'MCP rename');
    assert.equal(await framesFor(client, () => api(baseUrl, 'DELETE', '/api/workspaces/W1b')), 1, 'REST delete');
    assert.equal(await framesFor(client, () => mcp(baseUrl, 'delete_workspace', { name: 'W2b' })), 1, 'MCP delete');
    assert.deepEqual((await api(baseUrl, 'GET', '/api/workspaces')).body, []);
  });

  test('creating and deleting a worktree each send exactly one frame through MCP, and deleting or locking one through REST sends one', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'trees' });
    let first = null;
    assert.equal(await framesFor(client, async () => {
      first = await mcp(baseUrl, 'create_worktree', { project: 'trees' });
    }), 1, 'MCP create_worktree');
    assert.equal(first.parentProject, 'trees', JSON.stringify(first));
    assert.equal(await framesFor(client, () => mcp(baseUrl, 'delete_worktree', { project: 'trees', worktree: first.worktree })), 1, 'MCP delete_worktree');
    const second = await mcp(baseUrl, 'create_worktree', { project: 'trees' });
    let locked = null;
    assert.equal(await framesFor(client, async () => {
      locked = (await api(baseUrl, 'PUT', `/api/projects/trees/worktrees/${second.worktree}/lock`, { locked: true })).body;
    }), 1, 'REST lock');
    assert.equal(locked.locked, true);
    let removed = 0;
    assert.equal(await framesFor(client, async () => {
      removed = (await api(baseUrl, 'DELETE', `/api/projects/trees/worktrees/${second.worktree}`)).status;
    }), 1, 'REST delete');
    assert.equal(removed, 200);
    const row = (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'trees');
    assert.deepEqual(row.worktrees, []);
  });

  test('a refused, no-op or read-only call sends no frame', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'held' });
    await api(baseUrl, 'POST', '/api/workspaces', { name: 'Kept' });
    // A member, so a rename of Kept onto itself that rewrote anything would be a real write.
    await api(baseUrl, 'PUT', '/api/projects/held/workspace', { workspace: 'Kept' });
    const wt = await mcp(baseUrl, 'create_worktree', { project: 'held' });
    await fs.writeFile(path.join(wt.worktreePath, 'dirty.txt'), 'uncommitted\n');

    const refusals = [
      ['REST duplicate create', async () => assert.equal((await api(baseUrl, 'POST', '/api/projects', { name: 'held' })).status, 409)],
      ['MCP duplicate create_project', async () => assert.equal((await mcp(baseUrl, 'create_project', { name: 'held' })).isError, true)],
      ['REST adopt of a missing path', async () => assert.equal((await api(baseUrl, 'POST', '/api/projects/external', { name: 'ghost', path: path.join(projectsRoot, 'no-such-dir') })).body.ok, false)],
      ['REST workspace for .conduct', async () => assert.equal((await api(baseUrl, 'PUT', '/api/projects/.conduct/workspace', { workspace: 'Kept' })).status, 400)],
      ['MCP set_project_workspace for .conduct', async () => assert.match((await mcp(baseUrl, 'set_project_workspace', { project: '.conduct', workspace: 'Kept' })).text, /cannot be assigned to a workspace/)],
      ['REST workspace for an unknown project', async () => assert.equal((await api(baseUrl, 'PUT', '/api/projects/nope/workspace', { workspace: 'Kept' })).status, 404)],
      ['REST create of an existing workspace', async () => assert.equal((await api(baseUrl, 'POST', '/api/workspaces', { name: 'Kept' })).body.added, false)],
      ['MCP rename of a missing workspace', async () => assert.equal((await mcp(baseUrl, 'rename_workspace', { oldName: 'Gone', newName: 'Other' })).isError, true)],
      ['REST delete of an unregistered workspace', async () => assert.deepEqual((await api(baseUrl, 'DELETE', '/api/workspaces/Never-Registered')).body, { ok: true, removed: false, name: 'Never-Registered', clearedProjects: [] })],
      ['MCP delete_workspace of an unregistered workspace', async () => assert.deepEqual(await mcp(baseUrl, 'delete_workspace', { name: 'Never-Registered' }), { removed: false, name: 'Never-Registered', clearedProjects: [] })],
      ['REST rename of a workspace to its own name', async () => assert.deepEqual((await api(baseUrl, 'PUT', '/api/workspaces/Kept', { name: 'Kept' })).body, { ok: true, renamed: false, name: 'Kept', movedProjects: [] })],
      ['MCP rename_workspace to its own name', async () => assert.deepEqual(await mcp(baseUrl, 'rename_workspace', { oldName: 'Kept', newName: 'Kept' }), { renamed: false, name: 'Kept', movedProjects: [] })],
      ['MCP delete of a dirty worktree', async () => assert.equal((await mcp(baseUrl, 'delete_worktree', { project: 'held', worktree: wt.worktree })).code, 'WORKTREE_DIRTY')],
      ['REST target change on a local project', async () => assert.equal((await api(baseUrl, 'PUT', '/api/projects/held/remote', { remoteId: 'x' })).status, 400)],
      ['REST list', async () => assert.equal((await api(baseUrl, 'GET', '/api/projects')).status, 200)],
      ['MCP list_projects', async () => assert.match((await callTool(baseUrl, 'list_projects', {})).content[0].text, /held/)],
    ];
    for (const [label, act] of refusals) {
      assert.equal(await framesFor(client, act), 0, label);
    }
    assert.deepEqual((await api(baseUrl, 'GET', '/api/workspaces')).body.map((w) => w.name), ['Kept']);
    assert.equal((await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'held').workspace, 'Kept');
  });

  test('the signal comes from the shared layer: projects.ts and worktrees.ts calls with no surface in front send one frame each', async () => {
    assert.equal(await framesFor(client, () => createProject('direct')), 1, 'createProject');
    assert.equal(await framesFor(client, () => addWorkspace('Direct-WS')), 1, 'addWorkspace');
    let wt = null;
    assert.equal(await framesFor(client, async () => { wt = await createWorktree('direct', {}); }), 1, 'createWorktree');
    const row = (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'direct');
    assert.deepEqual(row.worktrees.map((w) => w.worktreeName), [wt.worktreeName]);
  });

  test('a conventions edit sends exactly one frame, and a refused one none', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'conv' });
    let status = 0;
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'PUT', '/api/projects/conv/conventions', { selection: { mode: 'selected', slugs: ['design-guidelines'] }, expected: { mode: 'unset' } })).status;
    }), 1, 'edit');
    assert.equal(status, 200);
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'PUT', '/api/projects/conv/conventions', { selection: { mode: 'unset' }, expected: { mode: 'unset' } })).status;
    }), 0, 'stale edit');
    assert.equal(status, 409);
  });

  // PINS: an edited selection is in the next read though the cache is warm.
  test('a conventions edit shows in the next read of a warm listing', async () => {
    const { path: dir } = await createProject('conv');
    const shown = async () => {
      const { mode, slugs } = (await rowOf(baseUrl, 'conv')).conventions;
      return { mode, slugs };
    };
    await withWarmCache(async () => {
      const unset = { mode: 'unset', slugs: undefined };
      assert.deepEqual(await shown(), unset);
      await fs.writeFile(path.join(dir, 'CONVENTIONS.md'), '<!-- cc:conventions :none -->\n');
      assert.deepEqual(await shown(), unset, 'control: the cache is serving');
      const selection = { mode: 'selected', slugs: ['design-guidelines'] };
      const edit = await api(baseUrl, 'PUT', '/api/projects/conv/conventions', { selection, expected: { mode: 'none' } });
      assert.equal(edit.status, 200, JSON.stringify(edit.body));
      assert.deepEqual(await shown(), selection);
    });
  });

  test('a project custom-convention add regenerates every project and sends exactly one frame', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'sweep-a' });
    await api(baseUrl, 'POST', '/api/projects', { name: 'sweep-b' });
    let status = 0;
    assert.equal(await framesFor(client, async () => {
      status = (await api(baseUrl, 'POST', '/api/settings/conventions/project',
        { slug: 'house-style', name: 'House style', description: 'x', body: '## House style\n- rule' })).status;
    }), 1);
    assert.equal(status, 201);
  });

  test('a worktree created through MCP is in the next projects read though the git-facts cache is warm', async () => {
    resetProjectsCache(60_000);
    try {
      await api(baseUrl, 'POST', '/api/projects', { name: 'cached' });
      const before = (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'cached');
      assert.deepEqual(before.worktrees, []);
      const wt = await mcp(baseUrl, 'create_worktree', { project: 'cached' });
      const after = (await api(baseUrl, 'GET', '/api/projects')).body.find((p) => p.name === 'cached');
      assert.deepEqual(after.worktrees.map((w) => w.worktreeName), [wt.worktree]);
    } finally {
      resetProjectsCache(0);
    }
  });
});

describe('a git change cc made shows in the next read of a warm listing', () => {
  let ctx, baseUrl, wsUrl, home, client;
  before(async () => { ctx = await bootServer(); ({ baseUrl, wsUrl } = ctx); });
  after(async () => { await ctx.close(); });
  beforeEach(async () => {
    ({ home } = await freshProjectsRoot());
    await identified('p');
    client = await connect(wsUrl);
  });
  afterEach(async () => {
    client.close();
    await ctx.instances.shutdown();
    await rmrf(home);
  });
  /** A project whose repo has a git identity, for the commits made here and by cc's merges. */
  async function identified(name) {
    const { path: dir } = await createProject(name);
    await git(dir, 'config', 'user.name', 'Test');
    await git(dir, 'config', 'user.email', 'test@example.com');
  }
  const parent = () => path.join(process.env.PROJECTS_ROOT, 'p');
  const land = {
    REST: (verb, wt) => api(baseUrl, 'POST', `/api/projects/p/worktrees/${wt}/${verb}`, {}).then((r) => r.body),
    MCP: (verb, wt) => mcp(baseUrl, `${verb}_worktree`, { project: 'p', worktree: wt }),
  };

  // PINS: a merge that landed, a fast-forward and a rebase each send exactly one
  // frame and are in the next read, on both surfaces, though the cache is warm.
  for (const surface of Object.keys(land)) {
    test(`merge, fast-forward and rebase through ${surface}`, async () => {
      const { worktreeName: wt, worktreePath: dir } = await createWorktree('p', { name: 'w' });
      const act = async (verb, want) => {
        let result = null;
        assert.equal(await framesFor(client, async () => { result = await land[surface](verb, wt); }), 1, `${verb}: ${JSON.stringify(result)}`);
        assert.equal(result.ok, true, JSON.stringify(result));
        if (want.action) assert.equal(result.action, want.action);
        assert.deepEqual(await divergence(baseUrl, 'p', wt), want.shows, verb);
      };
      await withWarmCache(async () => {
        await commit(dir);
        assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 1, behind: 0 });
        await act('merge', { shows: { ahead: 0, behind: 0 } });
        await commit(parent());
        assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 0, behind: 0 }, 'control: the cache is serving');
        await act('sync', { action: 'fast-forwarded', shows: { ahead: 0, behind: 0 } });
        await commit(dir);
        await commit(parent());
        await act('sync', { action: 'rebased', shows: { ahead: 1, behind: 0 } });
      });
    });
  }

  // PINS: a call that moved no ref sends no frame — already in sync, nothing to
  // merge, a dirty tree, behind its base, a conflict git refused and rolled back.
  test('a merge or sync that changed nothing sends no frame', async () => {
    const { worktreeName: wt, worktreePath: dir } = await createWorktree('p', { name: 'w' });
    const quiet = async (surface, verb, check) => {
      let result = null;
      assert.equal(await framesFor(client, async () => { result = await land[surface](verb, wt); }), 0, `${surface} ${verb} ${JSON.stringify(result)}`);
      check(result);
    };
    for (const surface of Object.keys(land)) {
      await quiet(surface, 'sync', (r) => assert.equal(r.action, 'already-in-sync'));
      await quiet(surface, 'merge', (r) => assert.equal(r.code, 'NOTHING_TO_MERGE'));
    }
    const write = async (at, text) => {
      await fs.writeFile(path.join(at, 'same.txt'), text);
      await git(at, 'add', 'same.txt');
      await git(at, 'commit', '-q', '-m', text);
    };
    await write(dir, 'theirs');
    await write(parent(), 'ours');
    for (const surface of Object.keys(land)) {
      await quiet(surface, 'merge', (r) => assert.equal(r.ok, false));
      await quiet(surface, 'sync', (r) => assert.equal(r.action, 'rebase-conflict'));
    }
    await fs.writeFile(path.join(dir, 'dirty.txt'), 'x');
    for (const surface of Object.keys(land)) await quiet(surface, 'sync', (r) => assert.equal(r.action, 'commit-required'));
    // git itself refusing the merge it was asked for.
    await fs.rm(path.join(dir, 'dirty.txt'));
    await git(dir, 'rebase', '-q', '-X', 'theirs', 'HEAD');
    await git(dir, 'merge', '-q', '-X', 'ours', '-m', 'm', (await git(parent(), 'symbolic-ref', '--short', 'HEAD')).stdout.trim());
    await withGit(['merge', '--no-ff'], async () => execResult({ code: 1, stderr: 'refused' }), async () => {
      await quiet('REST', 'merge', (r) => assert.equal(r.code, 'MERGE_FAILED'));
    });
  });

  // PINS: when git's answer to the command that moves refs is lost, the change
  // may have landed, so the listing is told and measures again.
  test('a merge, a sync and a removal whose answer was lost each send one frame and are measured again', async () => {
    const { worktreeName: wt, worktreePath: dir } = await createWorktree('p', { name: 'w' });
    await withWarmCache(async () => {
      await commit(dir);
      assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 1, behind: 0 });
      assert.equal(await framesFor(client, () => withGit(['merge', '--no-ff'], lostAnswer, async () => {
        assert.equal((await mergeWorktreeIntoParent('p', wt)).mayHaveCompleted, true);
      })), 1, 'merge');
      assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 0, behind: 1 });

      assert.equal(await framesFor(client, () => withGit(['merge', '--ff-only'], lostAnswer, async () => {
        assert.equal((await syncWorktree('p', wt)).ok, false);
      })), 1, 'fast-forward');
      assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 0, behind: 0 });

      await commit(dir);
      await commit(parent());
      assert.equal(await framesFor(client, () => withGit(['rebase', '--rebase-merges'], lostAnswer, async () => {
        assert.equal((await syncWorktree('p', wt)).ok, false);
      })), 1, 'rebase');
      assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 1, behind: 0 });

      assert.equal(await framesFor(client, () => withGit(['worktree', 'remove'], lostAnswer, async () => {
        await assert.rejects(removeWorktree('p', wt, { force: true }));
      })), 1, 'removal');
      assert.equal(await divergence(baseUrl, 'p', wt), undefined);
    });
  });

  // PINS: a removal git reports failed counts as a change only when git dropped
  // the worktree all the same.
  test('a failed worktree removal sends a frame only if git no longer lists the worktree', async () => {
    const { worktreeName: wt } = await createWorktree('p', { name: 'w' });
    const failed = (first) => () => withGit(['worktree', 'remove'], async (run) => {
      if (first) await run();
      return execResult({ code: 255, stderr: 'failed to delete' });
    }, () => assert.rejects(removeWorktree('p', wt, { force: true }), /git worktree remove failed/));
    await withWarmCache(async () => {
      assert.notEqual(await divergence(baseUrl, 'p', wt), undefined);
      assert.equal(await framesFor(client, failed(false)), 0, 'git refused and touched nothing');
      assert.equal(await framesFor(client, failed(true)), 1, 'git dropped it and still failed');
      assert.equal(await divergence(baseUrl, 'p', wt), undefined);
    });
  });

  // PINS: a merge is announced when it lands, not when the project's
  // post-merge hook ends.
  test('the frame of a merge does not wait for the post-merge hook', async () => {
    const release = path.join(home, 'release');
    await fs.mkdir(path.join(parent(), '.code-conductor'), { recursive: true });
    await fs.writeFile(path.join(parent(), '.code-conductor', 'post-worktree-merge.sh'),
      `#!/bin/bash\nwhile [ ! -e '${release}' ]; do sleep 0.02; done\n`);
    await git(parent(), 'add', '-A');
    await git(parent(), 'commit', '-q', '-m', 'hook');
    const { worktreeName: wt, worktreePath: dir } = await createWorktree('p', { name: 'w' });
    await commit(dir);
    const before = await client.projectsFrames();
    let done = false;
    const merged = mergeWorktreeIntoParent('p', wt).finally(() => { done = true; });
    try {
      await waitFor(async () => (await client.projectsFrames()) > before);
      assert.equal(done, false);
      assert.deepEqual(await divergence(baseUrl, 'p', wt), { ahead: 0, behind: 0 });
    } finally { await fs.writeFile(release, ''); }
    const result = await merged;
    assert.equal(result.postWorktreeMerge.ran, true, JSON.stringify(result));
    assert.equal(await client.projectsFrames(), before + 1, 'one frame in all');
  });

  // PINS: a change to one project, or to no project's tree, leaves the other
  // projects' measured facts in the cache.
  test('only the changed project is measured again', async () => {
    await identified('other');
    const mine = await createWorktree('p', { name: 'w' });
    const theirs = await createWorktree('other', { name: 'w' });
    const shown = async () => [await divergence(baseUrl, 'p', mine.worktreeName), await divergence(baseUrl, 'other', theirs.worktreeName)].map((d) => d.ahead);
    await withWarmCache(async () => {
      assert.deepEqual(await shown(), [0, 0]);
      await commit(mine.worktreePath);
      await commit(theirs.worktreePath);
      await api(baseUrl, 'PUT', '/api/projects/p/workspace', { workspace: 'W' });
      assert.deepEqual(await shown(), [0, 0], 'a workspace is not a git fact');
      assert.equal((await rowOf(baseUrl, 'p')).workspace, 'W', 'and is current all the same');
      await createWorktree('p', { name: 'second' });
      assert.deepEqual(await shown(), [1, 0]);
    });
  });

  // PINS: a deleted name used again is measured as the new project.
  test('a project recreated under a deleted name is not given the old one\'s facts', async () => {
    await withWarmCache(async () => {
      assert.equal((await rowOf(baseUrl, 'p')).isGitRepo, true);
      assert.equal((await api(baseUrl, 'DELETE', '/api/projects/p')).status, 200);
      const plain = path.join(process.env.PROJECTS_ROOT, 'plain');
      await fs.mkdir(plain);
      assert.equal((await api(baseUrl, 'POST', '/api/projects/external', { name: 'p', path: plain })).body.ok, true);
      assert.equal((await rowOf(baseUrl, 'p')).isGitRepo, false);
    });
  });

  // PINS: facts die with the registration. A project created again under a
  // deleted name, at the same path, is unknown: a miss does not answer with the
  // deleted one's facts, where a project that only changed keeps its own, labelled.
  test('a project recreated at the same path is not answered with the deleted one\'s facts on a miss', async () => {
    const dir = parent();
    await withMissableCache(async (miss) => {
      assert.equal((await rowOf(baseUrl, 'p')).isGitRepo, true);
      miss();
      await createWorktree('p', { name: 'w' });
      assert.deepEqual(factsOf(await rowOf(baseUrl, 'p')), { isGitRepo: true, systemUnreachable: null, notRefreshed: 'did not arrive' }, 'control: a changed project keeps them');
      assert.equal((await api(baseUrl, 'DELETE', '/api/projects/p')).status, 200);
      await fs.mkdir(dir, { recursive: true });
      assert.equal((await api(baseUrl, 'POST', '/api/projects/external', { name: 'p', path: dir })).body.ok, true);
      assert.deepEqual(factsOf(await rowOf(baseUrl, 'p')), NOTHING_KNOWN);
    });
  });
});

describe('the projects hint for a target change', () => {
  let ctx, baseUrl, wsUrl, home, sandbox, remote, client;
  before(async () => { ctx = await bootServer(); ({ baseUrl, wsUrl } = ctx); });
  after(async () => { await ctx.close(); });
  beforeEach(async () => {
    ({ home } = await freshProjectsRoot());
    sandbox = await fs.realpath(await mkdtemp('cc-changed-'));
    remote = await bindRemoteSystem({ flags: ['--remote', `a=${sandbox}`, '--remote', `b=${sandbox}`] });
    client = await connect(wsUrl);
    // Positive control: the probe counts hints the server sends with or without the shared signal.
    assert.equal(await framesFor(client, async () => {
      await api(baseUrl, 'POST', '/api/workspaces', { name: 'Probe' });
      await api(baseUrl, 'DELETE', '/api/workspaces/Probe');
    }), 2, 'positive control');
  });
  afterEach(async () => {
    client.close();
    await ctx.instances.shutdown();
    disposeSystemHandles();
    await rmrf(home);
  });

  test('changing a project target sends exactly one frame through REST and through MCP set_project_remote', async () => {
    const created = await api(baseUrl, 'POST', '/api/projects', {
      name: 'app', system: remote.id, remoteId: 'a', systemPath: path.join(sandbox, 'app'),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    let rest = null;
    assert.equal(await framesFor(client, async () => {
      rest = (await api(baseUrl, 'PUT', '/api/projects/app/remote', { remoteId: 'b' })).body;
    }), 1, 'REST');
    assert.equal(rest.remoteId, 'b');
    let viaMcp = null;
    assert.equal(await framesFor(client, async () => {
      viaMcp = await mcp(baseUrl, 'set_project_remote', { project: 'app', remoteId: 'a' });
    }), 1, 'MCP');
    assert.equal(viaMcp.remoteId, 'a');
  });

  // PINS: retargeting shows the new target's facts though the cache is warm.
  test('a retargeted project is measured on its new target', async () => {
    const dir = path.join(sandbox, 'app');
    await api(baseUrl, 'POST', '/api/projects', { name: 'app', system: remote.id, remoteId: 'a', systemPath: dir });
    await withWarmCache(async () => {
      assert.equal((await rowOf(baseUrl, 'app')).unbornHead, false);
      await fs.rm(path.join(dir, '.git'), { recursive: true });
      assert.equal((await rowOf(baseUrl, 'app')).isGitRepo, true, 'control: the cache is serving');
      assert.equal((await api(baseUrl, 'PUT', '/api/projects/app/remote', { remoteId: 'b' })).status, 200);
      assert.equal((await rowOf(baseUrl, 'app')).isGitRepo, false);
    });
  });

  // PINS: a target changed and changed back, with no read between, leaves nothing
  // known: a miss does not answer with what was measured before the move.
  test('a project retargeted there and back is not answered with its earlier facts on a miss', async () => {
    await api(baseUrl, 'POST', '/api/projects', { name: 'app', system: remote.id, remoteId: 'a', systemPath: path.join(sandbox, 'app') });
    await withMissableCache(async (miss) => {
      assert.equal((await rowOf(baseUrl, 'app')).isGitRepo, true);
      miss();
      for (const remoteId of ['b', 'a']) assert.equal((await api(baseUrl, 'PUT', '/api/projects/app/remote', { remoteId })).status, 200);
      assert.deepEqual(factsOf(await rowOf(baseUrl, 'app')), NOTHING_KNOWN);
    });
  });

  // PINS: a listing that read the records before a retarget and the facts after
  // it reports its own row and leaves the new target's facts cached, whichever of
  // the two listings reads its facts first.
  for (const [order, staleFirst] of [['after', false], ['before', true]]) {
    test(`a listing begun before a retarget, reading its facts ${order} the next one, does not disturb the new target`, async (t) => {
      await api(baseUrl, 'POST', '/api/projects', { name: 'app', system: remote.id, remoteId: 'a', systemPath: path.join(sandbox, 'app') });
      const measured = [];
      resetProjectsCache(60_000, async (p) => { measured.push(p.remoteId); return { facts: unreachableFacts(`on ${p.remoteId}`) }; });
      // The first listing stops at the catalog read between its two steps.
      const { promise: gate, resolve: open } = Promise.withResolvers();
      let held = false;
      const readFile = fs.readFile;
      t.mock.method(fs, 'readFile', async (file, ...rest) => {
        if (!held && path.dirname(String(file)).endsWith(path.join('conventions', 'project'))) { held = true; await gate; }
        return readFile.call(fs, file, ...rest);
      });
      try {
        const stale = rowOf(baseUrl, 'app');
        await waitFor(() => held);
        assert.equal((await api(baseUrl, 'PUT', '/api/projects/app/remote', { remoteId: 'b' })).status, 200);
        const current = async () => { assert.equal((await rowOf(baseUrl, 'app')).systemUnreachable, 'on b'); };
        const steps = [current, async () => { open(); const row = await stale; assert.deepEqual([row.remoteId, row.systemUnreachable], ['a', 'on a']); }];
        for (const step of staleFirst ? steps.reverse() : steps) await step();
        await current();
        assert.deepEqual(measured.sort(), ['a', 'b'], 'the new target was measured once');
      } finally { open(); resetProjectsCache(0); }
    });
  }

  // PINS: a System whose provider command changed answers for a different
  // place: every project on it is measured again and one frame says so. Editing
  // anything else about it does neither.
  test('a changed provider command re-measures the projects on that system, a new label does not', async () => {
    const elsewhere = await fs.realpath(await mkdtemp('cc-elsewhere-'));
    for (const name of ['one', 'two']) {
      const made = await api(baseUrl, 'POST', '/api/projects', { name, system: remote.id, remoteId: 'a', systemPath: path.join(sandbox, name) });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    }
    await createProject('near');
    const repos = async () => (await api(baseUrl, 'GET', '/api/projects')).body.map((p) => [p.name, p.isGitRepo]);
    await withWarmCache(async () => {
      assert.deepEqual(await repos(), [['near', true], ['one', true], ['two', true]]);
      for (const dir of [path.join(sandbox, 'one'), path.join(sandbox, 'two'), path.join(process.env.PROJECTS_ROOT, 'near')]) {
        await fs.rm(path.join(dir, '.git'), { recursive: true });
      }
      assert.equal(await framesFor(client, () => updateSystem(remote.id, { label: 'Renamed' })), 0, 'label');
      assert.deepEqual(await repos(), [['near', true], ['one', true], ['two', true]], 'control: the cache is serving');
      const launch = referenceLaunch('--remote', `a=${sandbox}`, '--remote', `b=${sandbox}`, '--remote', `c=${elsewhere}`);
      assert.equal(await framesFor(client, () => api(baseUrl, 'PATCH', `/api/settings/systems/${remote.id}`, { launch })), 1, 'launch');
      assert.deepEqual(await repos(), [['near', true], ['one', false], ['two', false]]);
    });
  });

  // PINS: registering a system that no project names changes no row.
  test('adding a system no project names sends no frame', async () => {
    assert.equal(await framesFor(client, () => addSystem({ id: 'spare', label: 'Spare', launch: referenceLaunch() })), 0);
  });
});
