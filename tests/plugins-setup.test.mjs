// Plugin Library setup (postClone / postPull): the stored outcome, what a row
// shows of it, and running it again. A real host over a temp root, a test-owned
// catalog entry and injected clone / pull / hook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPluginLibrary } from '../src/plugins/library.ts';
import { createPluginHost } from '../src/plugins/registry.ts';
import { orchStoreRoot, deleteProject } from '../src/projects.ts';
import { makePluginRoot, stopHosts } from './plugin-helpers.mjs';

const run = promisify(execFile);

const PROJECT = 'owned-project';
const REPO = `https://example.com/org/${PROJECT}`;
const OK = { code: 0, stdout: '', stderr: '' };
const manifest = (id) => ({ id, name: id, version: '1', pluginApi: 1 });

const setupFile = () => path.join(orchStoreRoot(), 'plugins', 'setup.json');
const readSetupFile = async () => {
  try { return JSON.parse(await fs.readFile(setupFile(), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
};

async function dropEntry(id, over = {}) {
  const dir = path.join(orchStoreRoot(), 'plugins', 'library');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify({ id, name: id, repo: REPO, ...over }));
}

// A clone that is a real git checkout of `url`, so a kept directory is
// accepted as that clone on a second install.
const cloneImpl = (pluginId) => async (url, destDir) => {
  await fs.mkdir(destDir, { recursive: true });
  await fs.writeFile(path.join(destDir, 'conductor.plugin.json'), JSON.stringify(manifest(pluginId(destDir))));
  const git = (...args) => run('git', ['-C', destDir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
  await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'v1');
  await git('config', 'remote.origin.url', url);
  return OK;
};

// A scenario: a fresh root, a real host, and a library whose hook outcome the
// test sets through `hook.next` (a function of the command and cwd).
async function scenario(fn) {
  const env = await makePluginRoot();
  const hosts = [];
  const mkHost = () => { const h = createPluginHost(); hosts.push(h); return h; };
  const hook = { calls: [], next: () => ({ code: 0, output: 'fine' }) };
  const pulls = [];
  const host = mkHost();
  const library = (opts = {}) => createPluginLibrary({
    pluginHost: host,
    _cloneImpl: cloneImpl(() => 'owned'),
    _pullImpl: async (cwd) => { pulls.push(cwd); return OK; },
    _runHookImpl: async (command, cwd, o) => { hook.calls.push({ command, cwd }); return hook.next(command, cwd, o); },
    ...opts,
  });
  try { await fn({ env, host, mkHost, library, hook, pulls }); }
  finally {
    await stopHosts(...hosts);
    await env.restore();
  }
}

const rowOf = async (host, project = PROJECT) => (await host.list()).find(r => r.project === project);
const failing = (code, output) => () => ({ code, output });

async function rejection(promise) {
  try { await promise; }
  catch (e) { return e; }
  assert.fail('expected a rejection');
}

test('a failed install and a failed update are stored, and a fresh host reads the same', () => scenario(async ({ host, mkHost, library, hook }) => {
  await dropEntry('owned', { postClone: 'clone-deps', postPull: 'pull-deps' });
  const lib = library();

  hook.next = failing(3, 'clone boom');
  await lib.install('owned');
  let setup = (await rowOf(host)).setup;
  assert.deepEqual(
    { entryId: setup.entryId, hook: setup.hook, command: setup.command, state: setup.state, code: setup.code, tail: setup.tail },
    { entryId: 'owned', hook: 'postClone', command: 'clone-deps', state: 'failed', code: 3, tail: 'clone boom' });
  assert.ok(!Number.isNaN(Date.parse(setup.startedAt)) && !Number.isNaN(Date.parse(setup.finishedAt)));
  assert.deepEqual((await rowOf(mkHost())).setup, setup);

  hook.next = failing(7, 'pull boom');
  await lib.update('owned');
  setup = (await rowOf(host)).setup;
  assert.deepEqual(
    { hook: setup.hook, command: setup.command, state: setup.state, code: setup.code, tail: setup.tail },
    { hook: 'postPull', command: 'pull-deps', state: 'failed', code: 7, tail: 'pull boom' });
  assert.deepEqual((await rowOf(mkHost())).setup, setup);

  // An update whose entry has no postPull leaves the failure standing.
  await dropEntry('owned', { postClone: 'clone-deps' });
  await lib.update('owned');
  assert.deepEqual((await rowOf(host)).setup, setup);
}));

test('a disabled plugin and a backendless plugin both show the failure', () => scenario(async ({ host, library, hook }) => {
  await dropEntry('owned', { postClone: 'clone-deps' });
  hook.next = failing(1, 'boom');
  await library().install('owned');
  let row = await rowOf(host);
  assert.equal(row.hasBackend, false);
  assert.equal(row.state, 'enabled');
  assert.equal(row.setup.state, 'failed');

  await host.disable('owned');
  row = await rowOf(host);
  assert.equal(row.state, 'disabled');
  assert.equal(row.setup.state, 'failed');
}));

test('an unfinished run reads running in this process and interrupted after a restart', () => scenario(async ({ host, mkHost, library, hook }) => {
  await dropEntry('owned', { postClone: 'clone-deps' });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  hook.next = async () => { started.resolve(); return release.promise; };
  const installing = library().install('owned');
  await started.promise;
  try {
    const a = (await rowOf(host)).setup;
    assert.equal(a.state, 'running');
    assert.equal(a.finishedAt, null);
    assert.equal(a.code, null);
    assert.equal((await rowOf(mkHost())).setup.state, 'interrupted');
  } finally {
    release.resolve({ code: 0, output: '' });
    await installing;
  }
  assert.equal((await rowOf(host)).setup.state, 'ok');
}));

test('a successful run after a failure reads ok with no tail, and never pulls', () => scenario(async ({ host, library, hook, pulls }) => {
  await dropEntry('owned', { postClone: 'clone-deps' });
  const lib = library();
  hook.next = failing(1, 'boom');
  await lib.install('owned');

  hook.next = () => ({ code: 0, output: 'installed' });
  let validated = 0;
  const chunks = [];
  const result = await lib.setup('owned', {
    onValidated: () => { validated++; },
    onChunk: (phase, text) => chunks.push([phase, text]),
  });
  assert.equal(validated, 1);
  assert.equal(result.hook, 'postClone');
  assert.deepEqual(result.setup, { ran: true, ok: true, code: 0, tail: 'installed' });
  const setup = (await rowOf(host)).setup;
  assert.equal(setup.state, 'ok');
  assert.equal(setup.tail, null);
  assert.deepEqual(pulls, []);
}));

test('the command a re-run uses', async (t) => {
  const BOTH = { postClone: 'clone-deps', postPull: 'pull-deps' };
  const rec = (hook, result) => ({ entryId: 'owned', hook, command: 'old', startedAt: '2026-01-01T00:00:00.000Z', result });
  const failed = { at: '2026-01-01T00:01:00.000Z', code: 1, tail: '' };
  const passed = { at: '2026-01-01T00:01:00.000Z', code: 0, tail: '' };
  const cases = [
    ['a failed postClone', BOTH, rec('postClone', failed), 'postClone'],
    ['an interrupted postClone', BOTH, rec('postClone', null), 'postClone'],
    ['no record', BOTH, null, 'postPull'],
    ['a last run that was ok', BOTH, rec('postClone', passed), 'postPull'],
    ['an entry with only postClone', { postClone: 'clone-deps' }, null, 'postClone'],
    ['a failed hook gone from the entry', { postPull: 'pull-deps' }, rec('postClone', failed), 'postPull'],
    ['an interrupted hook gone from the entry', { postClone: 'clone-deps' }, rec('postPull', null), 'postClone'],
  ];
  for (const [name, entry, record, expected] of cases) {
    await t.test(name, () => scenario(async ({ env, host, library, hook }) => {
      await env.addProject(PROJECT);
      await dropEntry('owned', entry);
      if (record) await host.recordSetup(PROJECT, record);
      const result = await library().setup('owned');
      assert.equal(result.hook, expected);
      assert.deepEqual(hook.calls.map(c => c.command), [entry[expected]]);
    }));
  }
});

test('setup() refusals: unknown, not installed, no command', () => scenario(async ({ env, library }) => {
  await dropEntry('owned', { postClone: 'clone-deps' });
  await dropEntry('bare', { repo: 'https://example.com/org/bare' });
  const lib = library();
  let validated = 0;
  const opts = { onValidated: () => { validated++; } };

  assert.equal((await rejection(lib.setup('ghost', opts))).statusCode, 404);
  assert.equal((await rejection(lib.setup('owned', opts))).statusCode, 404);
  await env.addProject('bare');
  const none = await rejection(lib.setup('bare', opts));
  assert.equal(none.statusCode, 409);
  assert.equal(none.code, 'PLUGIN_SETUP_NO_COMMAND');
  assert.equal(validated, 0);
  assert.deepEqual(await readSetupFile(), {});
}));

test('one operation per project: every held operation refuses every second one', async (t) => {
  const CODES = { install: 'PLUGIN_INSTALL_RUNNING', update: 'PLUGIN_UPDATE_RUNNING', setup: 'PLUGIN_SETUP_RUNNING' };
  for (const held of Object.keys(CODES)) {
    for (const [settle, code] of [['succeeds', 0], ['fails', 1]]) {
      await t.test(`${held} that ${settle}`, () => scenario(async ({ env, library, hook }) => {
        const commands = { postClone: 'clone-deps', postPull: 'pull-deps' };
        await dropEntry('owned', commands);
        await dropEntry('twin', commands);
        await dropEntry('elsewhere', { ...commands, repo: 'https://example.com/org/elsewhere' });
        if (held !== 'install') await env.addProject(PROJECT);
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        hook.next = async (_command, cwd) => {
          if (path.basename(cwd) !== PROJECT) return { code: 0, output: '' };
          started.resolve();
          return release.promise;
        };
        const lib = library();
        const first = lib[held]('owned');
        await started.promise;
        try {
          for (const second of Object.keys(CODES)) {
            for (const id of ['owned', 'twin']) {
              const e = await rejection(lib[second](id));
              assert.equal(e.statusCode, 409, `${second}('${id}'): ${e.message}`);
              assert.equal(e.code, CODES[held], `${second}('${id}')`);
            }
          }
          // A different project is not refused.
          await lib.install('elsewhere');
        } finally {
          release.resolve({ code, output: '' });
          await first;
        }
        hook.next = () => ({ code: 0, output: '' });
        await lib.setup('twin');
        await lib.update('owned');
      }));
    }
  }

  await t.test('an operation that rejects frees the project', () => scenario(async ({ env, library }) => {
    await env.addProject(PROJECT);
    await dropEntry('owned', { postPull: 'pull-deps' });
    const lib = library({ _pullImpl: async () => ({ code: 1, stdout: '', stderr: 'boom' }) });
    assert.equal((await rejection(lib.update('owned'))).statusCode, 502);
    await lib.setup('owned');
  }));
});

test('what a re-run does with the backend', async (t) => {
  // A host of rows: what is restarted or enabled is all this pins.
  const stubHost = (rows, over = {}) => {
    const calls = [];
    return {
      calls,
      host: {
        rescan: async () => {},
        list: async () => rows,
        restart: async (id) => { calls.push(['restart', id]); },
        enable: async (id) => { calls.push(['enable', id]); },
        recordSetup: async () => {},
        setupRecord: async () => null,
        ...over,
      },
    };
  };
  const row = (id, state, over = {}) => ({ id, project: PROJECT, state, enabled: true, ...over });
  const RUNNING = [row('r1', 'ready'), row('r2', 'starting'), row('r3', 'stopped'), row('far', 'ready', { project: 'other' })];
  const go = async (stub, code = 0) => {
    const chunks = [];
    let out;
    await scenario(async ({ env, library, hook }) => {
      await env.addProject(PROJECT);
      await dropEntry('owned', { postPull: 'pull-deps' });
      hook.next = () => ({ code, output: '' });
      out = await library({ pluginHost: stub.host }).setup('owned', { onChunk: (phase, text) => chunks.push([phase, text]) });
    });
    return { out, chunks };
  };

  await t.test('success restarts only this project\'s ready and starting rows', async () => {
    const stub = stubHost(RUNNING);
    const { out } = await go(stub);
    assert.deepEqual(stub.calls, [['restart', 'r1'], ['restart', 'r2']]);
    assert.deepEqual(out.restarted, { ids: ['r1', 'r2'], ok: true, error: null });
  });
  await t.test('failure touches nothing', async () => {
    for (const rows of [RUNNING, [row('r3', 'stopped')]]) {
      const stub = stubHost(rows);
      const { out } = await go(stub, 1);
      assert.deepEqual(stub.calls, []);
      assert.equal(out.restarted, null);
      assert.equal(out.setup.ok, false);
    }
  });
  await t.test('a restart error is soft', async () => {
    const stub = stubHost(RUNNING, { restart: async () => { throw new Error('boom restart'); } });
    const { out } = await go(stub);
    assert.equal(out.setup.ok, true);
    assert.equal(out.restarted.ok, false);
    assert.match(out.restarted.error, /r1: boom restart/);
  });
  await t.test('a list error is soft', async () => {
    const stub = stubHost([], { list: async () => { throw new Error('boom list'); } });
    const { out } = await go(stub);
    assert.deepEqual(out.restarted, { ids: [], ok: false, error: 'boom list' });
  });
  for (const state of ['stopped', 'crashed', 'failed']) {
    await t.test(`an enabled ${state} row gets enable and no restart`, async () => {
      const stub = stubHost([row('r3', state)]);
      const { out } = await go(stub);
      assert.deepEqual(stub.calls, [['enable', 'r3']]);
      assert.equal(out.restarted, null);
    });
  }
  await t.test('an enable error is reported as a chunk', async () => {
    const stub = stubHost([row('r3', 'failed')], { enable: async () => { throw new Error('boom enable'); } });
    const { out, chunks } = await go(stub);
    assert.equal(out.setup.ok, true);
    assert.ok(chunks.some(([phase, text]) => phase === 'hook' && text.includes('boom enable')));
  });
  await t.test('a conflicting or disabled row gets neither', async () => {
    const stub = stubHost([row('c', 'conflict'), row('d', 'disabled', { enabled: false })]);
    await go(stub);
    assert.deepEqual(stub.calls, []);
  });
});

test('installing a deleted project again drops its old failure', async (t) => {
  for (const branch of ['kept', 'cloned']) {
    for (const second of ['has no postClone', 'has a postClone']) {
      await t.test(`${branch} tree, the new entry ${second}`, () => scenario(async ({ env, host, library, hook }) => {
        await dropEntry('owned', { postClone: 'clone-deps' });
        const lib = library();
        hook.next = failing(1, 'old failure');
        await lib.install('owned');
        await deleteProject(PROJECT);
        if (branch === 'cloned') await fs.rm(path.join(env.root, '.plugins', PROJECT), { recursive: true, force: true });

        if (second === 'has no postClone') await dropEntry('owned');
        hook.next = () => ({ code: 0, output: '' });
        await lib.install('owned');
        const setup = (await rowOf(host)).setup;
        if (second === 'has no postClone') assert.equal(setup, null);
        else assert.equal(setup.state, 'ok');
      }));
    }
  }
});

test('two projects sharing a plugin id: only the failing one carries the failure', async (t) => {
  for (const failingProject of ['aaa', 'bbb']) {
    await t.test(`${failingProject} fails`, () => scenario(async ({ host, library, hook }) => {
      for (const name of ['aaa', 'bbb']) {
        await dropEntry(name, {
          repo: `https://example.com/org/${name}`,
          ...(name === failingProject ? { postClone: 'clone-deps' } : {}),
        });
      }
      hook.next = failing(1, 'boom');
      const lib = library();
      await lib.install('aaa');
      await lib.install('bbb');
      const rows = await host.list();
      assert.deepEqual(rows.map(r => r.id), ['owned', 'owned']);
      assert.equal(rows.filter(r => r.state === 'conflict').length, 1);
      assert.deepEqual(
        Object.fromEntries(rows.map(r => [r.project, r.setup?.state ?? null])),
        { aaa: null, bbb: null, [failingProject]: 'failed' });
    }));
  }
});

test('a store-only row sharing a project name shows no setup', () => scenario(async ({ env, host, library, hook }) => {
  await dropEntry('owned', { postClone: 'clone-deps' });
  hook.next = failing(1, 'boom');
  await library().install('owned');
  // The manifest's id changes: the old registry entry is left without a manifest.
  await fs.writeFile(path.join(env.root, '.plugins', PROJECT, 'conductor.plugin.json'), JSON.stringify(manifest('renamed')));
  await host.rescan();
  const rows = (await host.list()).filter(r => r.project === PROJECT);
  assert.equal(rows.find(r => r.id === 'renamed').setup.state, 'failed');
  assert.equal(rows.find(r => r.id === 'owned').setup, null);
}));
