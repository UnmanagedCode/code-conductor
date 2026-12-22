// Plugin Library install() removes only what it created: a kept directory, another
// project's record and a concurrent install's clone all survive it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createPluginLibrary } from '../src/plugins/library.ts';
import { createPluginHost } from '../src/plugins/registry.ts';
import { orchStoreRoot, deleteProject, readProjectRecord, registerProject } from '../src/projects.ts';
import { attachmentsDir } from '../src/worktrees.ts';
import { makePluginRoot } from './plugin-helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const run = promisify(execFile);
const git = async (cwd, ...args) => (await run('git',
  ['-C', cwd, '-c', 'user.email=test@test', '-c', 'user.name=test', ...args])).stdout;

const NAME = 'owned-project';
const OK = { code: 0, stdout: '', stderr: '' };

// A test-owned catalog of two entries (`owned`, `twin`) naming one bare mirror.
async function setup() {
  const env = await makePluginRoot();
  const work = await mkdtemp('install-own-');
  const seed = path.join(work, 'seed');
  const bare = path.join(work, `${NAME}.git`);
  await fs.mkdir(seed);
  await git(seed, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(seed, 'conductor.plugin.json'),
    JSON.stringify({ id: 'owned', name: 'Owned', version: '1', pluginApi: 1 }));
  await fs.writeFile(path.join(seed, 'file.txt'), 'v1\n');
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-q', '-m', 'v1');
  await git(work, 'clone', '-q', '--bare', seed, bare);

  const libraryDir = path.join(orchStoreRoot(), 'plugins', 'library');
  await fs.mkdir(libraryDir, { recursive: true });
  for (const id of ['owned', 'twin']) {
    await fs.writeFile(path.join(libraryDir, `${id}.json`), JSON.stringify(
      { id, name: id, repo: pathToFileURL(bare).href, postClone: 'setup-deps' }));
  }

  const hooks = [];
  const library = (opts = {}) => createPluginLibrary({
    _runHookImpl: async (command, cwd) => { hooks.push({ command, cwd }); return { code: 0, output: '' }; },
    ...opts,
  });
  const pluginsDir = path.join(env.root, '.plugins');
  const target = path.join(pluginsDir, NAME);
  const restore = async () => { await env.restore(); await rmrf(work); };
  return { env, work, bare, pluginsDir, target, hooks, library, restore };
}

async function rejection(promise) {
  try { await promise; }
  catch (e) { return e; }
  assert.fail('expected the call to reject');
}

async function writeKeep(dir) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'keep.txt'), 'local work');
}

async function assertKept(dir) {
  assert.equal(await fs.readFile(path.join(dir, 'keep.txt'), 'utf8'), 'local work');
}

// A clone of the mirror carrying an untracked file.
async function keptClone(s, dir = s.target) {
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await git(s.work, 'clone', '-q', s.bare, dir);
  await writeKeep(dir);
}

async function snapshot(dir) {
  return {
    head: await git(dir, 'rev-parse', 'HEAD'),
    branch: await git(dir, 'symbolic-ref', '--short', 'HEAD'),
    status: await git(dir, 'status', '--porcelain', '--untracked-files=all'),
    diff: await git(dir, 'diff', 'HEAD'),
  };
}

test('a kept clone with local work is registered as it stands and enabled', async () => {
  const s = await setup();
  const host = createPluginHost();
  try {
    await s.library().install('owned');
    await deleteProject(NAME);
    await git(s.target, 'checkout', '-q', '-b', 'wip');
    await fs.writeFile(path.join(s.target, 'local.txt'), 'committed locally\n');
    await git(s.target, 'add', '-A');
    await git(s.target, 'commit', '-q', '-m', 'local');
    await fs.writeFile(path.join(s.target, 'file.txt'), 'edited\n');
    await writeKeep(s.target);
    const before = await snapshot(s.target);
    s.hooks.length = 0;

    const result = await s.library({ pluginHost: host }).install('owned');

    assert.equal(result.path, s.target);
    assert.deepEqual(await snapshot(s.target), before);
    assert.deepEqual((await readProjectRecord(NAME)).location, { kind: 'local', path: s.target });
    assert.deepEqual(s.hooks.map(h => h.cwd), [s.target]);
    assert.equal((await host.list()).find(r => r.project === NAME)?.enabled, true);
  } finally {
    await host.stopAll();
    await s.restore();
  }
});

const REFUSED = {
  'a plain directory': async (s) => { await writeKeep(s.target); },
  'a plain directory inside a repo with the matching origin': async (s) => {
    await writeKeep(s.target);
    await git(s.env.root, 'init', '-q', '-b', 'main');
    await git(s.env.root, 'commit', '-q', '--allow-empty', '-m', 'outer');
    await git(s.env.root, 'remote', 'add', 'origin', s.bare);
  },
  'a clone of another origin': async (s) => {
    await keptClone(s);
    await git(s.target, 'remote', 'set-url', 'origin', 'https://example.com/org/other');
  },
  'a clone with no origin': async (s) => {
    await keptClone(s);
    await git(s.target, 'remote', 'remove', 'origin');
  },
  'a repo with no commit': async (s) => {
    await writeKeep(s.target);
    await git(s.target, 'init', '-q', '-b', 'main');
    await git(s.target, 'remote', 'add', 'origin', s.bare);
  },
  'a symlink to a matching clone': async (s) => {
    const real = path.join(s.work, 'real');
    await keptClone(s, real);
    await fs.mkdir(s.pluginsDir, { recursive: true });
    await fs.symlink(real, s.target, 'junction');
  },
};

test('anything else at the target is refused and left alone', async (t) => {
  for (const [label, make] of Object.entries(REFUSED)) {
    await t.test(label, async () => {
      const s = await setup();
      try {
        await make(s);
        const wasLink = (await fs.lstat(s.target)).isSymbolicLink();
        let validated = 0;

        const e = await rejection(s.library().install('owned', { onValidated: () => { validated++; } }));

        await assertKept(s.target);
        assert.equal((await fs.lstat(s.target)).isSymbolicLink(), wasLink);
        assert.equal(e.statusCode, 409);
        assert.equal(e.code, 'PLUGIN_DIR_EXISTS');
        assert.equal(validated, 0);
        assert.equal(await readProjectRecord(NAME), null);
      } finally {
        await s.restore();
      }
    });
  }
});

test('a kept clone git refuses to read passes on git\'s error and survives', async () => {
  const s = await setup();
  const knob = 'GIT_TEST_ASSUME_DIFFERENT_OWNER';
  const prev = process.env[knob];
  try {
    await keptClone(s);
    process.env[knob] = '1';
    const e = await rejection(s.library().install('owned'));
    await assertKept(s.target);
    assert.equal(e.code, 'GIT_DUBIOUS_OWNERSHIP');
    assert.equal(await readProjectRecord(NAME), null);
  } finally {
    if (prev === undefined) delete process.env[knob];
    else process.env[knob] = prev;
    await s.restore();
  }
});

// Every file under `dir`, `.git` included, by relative path.
async function bytes(dir) {
  const out = {};
  for (const e of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = path.join(e.parentPath, e.name);
    out[path.relative(dir, p)] = (await fs.readFile(p)).toString('base64');
  }
  return out;
}

// Matching clones git cannot answer about, each with what git says of it.
const UNANSWERED = {
  'a broken .git/config': {
    says: /bad config/,
    damage: (s) => fs.appendFile(path.join(s.target, '.git', 'config'), '[[[\n'),
  },
  'an empty .git/HEAD': {
    says: /not a git repository/,
    damage: (s) => fs.writeFile(path.join(s.target, '.git', 'HEAD'), ''),
  },
  'an empty .git/HEAD inside another repo': {
    says: /not a git repository/,
    damage: async (s) => {
      await fs.writeFile(path.join(s.target, '.git', 'HEAD'), '');
      await git(s.env.root, 'init', '-q', '-b', 'main');
      await git(s.env.root, 'commit', '-q', '--allow-empty', '-m', 'outer');
    },
  },
  'an empty branch ref file': {
    says: /No such ref/,
    damage: (s) => fs.writeFile(path.join(s.target, '.git', 'refs', 'heads', 'main'), ''),
  },
  'core.bare set on a checkout': {
    says: /must be run in a work tree/,
    damage: (s) => git(s.target, 'config', 'core.bare', 'true'),
  },
  'no git on PATH': {
    says: /ENOENT/,
    damage: (s) => { process.env.PATH = s.work; },
  },
};

test('a kept clone git fails to answer about is reported with git\'s error and left alone', async (t) => {
  for (const [label, { says, damage }] of Object.entries(UNANSWERED)) {
    await t.test(label, async () => {
      const s = await setup();
      const prevPath = process.env.PATH;
      try {
        await keptClone(s);
        await damage(s);
        const damagedPath = process.env.PATH;
        process.env.PATH = prevPath;
        const before = await bytes(s.target);
        process.env.PATH = damagedPath;
        let validated = 0;

        const e = await rejection(s.library().install('owned', { onValidated: () => { validated++; } }));
        process.env.PATH = prevPath;

        assert.deepEqual(await bytes(s.target), before);
        assert.equal(e.statusCode, 500);
        assert.notEqual(e.code, 'PLUGIN_DIR_EXISTS');
        assert.match(e.message, says);
        assert.match(e.message, /nothing was changed/);
        assert.doesNotMatch(e.message, /not a clone|delete/);
        assert.equal(validated, 0);
        assert.equal(await readProjectRecord(NAME), null);
      } finally {
        process.env.PATH = prevPath;
        await s.restore();
      }
    });
  }
});

test('a repo with no commit is refused as having none', async () => {
  const s = await setup();
  try {
    await REFUSED['a repo with no commit'](s);
    const e = await rejection(s.library().install('owned'));
    assert.equal(e.code, 'PLUGIN_DIR_EXISTS');
    assert.match(e.message, /HEAD has no commit/);
    assert.doesNotMatch(e.message, /not a clone|delete|set-url/);
  } finally {
    await s.restore();
  }
});

test('a kept clone whose registration is refused survives', async () => {
  const s = await setup();
  try {
    await keptClone(s);
    await registerProject('holder', { kind: 'local', path: s.target });
    const e = await rejection(s.library().install('owned'));
    await assertKept(s.target);
    assert.equal(e.code, 'TRANSCRIPT_DIR_COLLISION');
    assert.equal(await readProjectRecord(NAME), null);
  } finally {
    await s.restore();
  }
});

test('a name taken during the clone keeps its record and store entry', async () => {
  const s = await setup();
  try {
    const elsewhere = path.join(s.work, 'elsewhere');
    await fs.mkdir(elsewhere);
    const attachment = path.join(attachmentsDir(NAME, null), 'note.txt');
    const lib = s.library({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        await registerProject(NAME, { kind: 'local', path: elsewhere });
        await fs.mkdir(path.dirname(attachment), { recursive: true });
        await fs.writeFile(attachment, 'theirs');
        return OK;
      },
    });
    const e = await rejection(lib.install('owned'));
    assert.equal(e.code, 'PROJECT_EXISTS');
    assert.deepEqual((await readProjectRecord(NAME))?.location, { kind: 'local', path: elsewhere });
    assert.equal(await fs.readFile(attachment, 'utf8'), 'theirs');
    assert.deepEqual(await fs.readdir(s.pluginsDir), []);
  } finally {
    await s.restore();
  }
});

test('a second install of a running one is refused and the first completes', async (t) => {
  for (const second of ['owned', 'twin']) {
    await t.test(`second install by '${second}'`, async () => {
      const s = await setup();
      try {
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        let clones = 0;
        const lib = s.library({
          _cloneImpl: async (url, destDir) => {
            clones++;
            // As git does: an occupied destination is refused.
            if ((await fs.readdir(destDir).catch(() => [])).length) return { ...OK, code: 128 };
            await writeKeep(destDir);
            if (clones === 1) { started.resolve(); await release.promise; }
            return OK;
          },
        });
        const first = lib.install('owned');
        first.catch(() => {});
        await started.promise;
        let validated = 0;
        const e = await rejection(lib.install(second, { onValidated: () => { validated++; } }));
        release.resolve();

        const result = await first;
        await assertKept(result.path);
        assert.equal(e.statusCode, 409);
        assert.equal(e.code, 'PLUGIN_INSTALL_RUNNING');
        assert.equal(validated, 0);
        assert.equal(clones, 1);
      } finally {
        await s.restore();
      }
    });
  }
});

test('a clone abandoned mid-install is no plugin and does not block the next install', async () => {
  const s = await setup();
  const host = createPluginHost();
  try {
    const cloned = Promise.withResolvers();
    void s.library({
      _cloneImpl: async (url, destDir) => {
        await keptClone(s, destDir);
        cloned.resolve(destDir);
        return new Promise(() => {});
      },
    }).install('owned');
    const abandoned = await cloned.promise;

    await assert.rejects(fs.lstat(s.target), { code: 'ENOENT' });
    await host.rescan();
    assert.deepEqual((await host.list()).filter(r => r.project === NAME), []);

    const result = await s.library().install('owned');
    assert.equal(result.path, s.target);
    await assertKept(abandoned);
  } finally {
    await host.stopAll();
    await s.restore();
  }
});

// Makes renames onto `target` fail EPERM, as a held-open file does on Windows.
function holdTarget(t, target, times = Infinity) {
  const rename = fs.rename.bind(fs);
  let left = times;
  return t.mock.method(fs, 'rename', async (from, to) => {
    if (to === target && left > 0) {
      left--;
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
}

test('a clone that cannot be moved into place leaves nothing behind', async (t) => {
  const s = await setup();
  try {
    const hold = holdTarget(t, s.target);
    const e = await rejection(s.library().install('owned'));
    assert.equal(e.statusCode, 500);
    assert.ok(e.message.includes(s.target), e.message);
    assert.equal(await readProjectRecord(NAME), null);
    assert.deepEqual(await fs.readdir(s.pluginsDir), []);

    hold.mock.restore();
    assert.equal((await s.library().install('owned')).path, s.target);
  } finally {
    await s.restore();
  }
});

test('a directory that appears at the target during the clone is not taken over', async () => {
  const s = await setup();
  try {
    const lib = s.library({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        await writeKeep(s.target);
        return OK;
      },
    });
    const e = await rejection(lib.install('owned'));
    await assertKept(s.target);
    assert.equal(e.statusCode, 500);
    assert.equal(await readProjectRecord(NAME), null);
  } finally {
    await s.restore();
  }
});

test('a failed clone leaves nothing behind and a retry installs', async () => {
  const s = await setup();
  try {
    let clones = 0;
    const lib = s.library({
      _cloneImpl: async (url, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        return ++clones === 1 ? { ...OK, code: 128 } : OK;
      },
    });
    assert.equal((await rejection(lib.install('owned'))).statusCode, 502);
    assert.deepEqual(await fs.readdir(s.pluginsDir), []);
    assert.equal((await lib.install('owned')).path, s.target);
  } finally {
    await s.restore();
  }
});

test('one library installs the same plugin again after its project is deleted', async () => {
  const s = await setup();
  try {
    const lib = s.library();
    await lib.install('owned');
    await deleteProject(NAME);
    assert.equal((await lib.install('owned')).path, s.target);
    assert.deepEqual((await readProjectRecord(NAME)).location, { kind: 'local', path: s.target });
  } finally {
    await s.restore();
  }
});

test('a short hold on the target is waited out', async (t) => {
  const s = await setup();
  try {
    holdTarget(t, s.target, 2);
    assert.equal((await s.library().install('owned')).path, s.target);
    assert.deepEqual((await readProjectRecord(NAME)).location, { kind: 'local', path: s.target });
  } finally {
    await s.restore();
  }
});
