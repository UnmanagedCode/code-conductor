// Plugin info pages (src/plugins/infoPage.ts and the Library's info()): real git
// against a real bare mirror and a real bundle, with no network. A file:// URL
// with `local: false` is the remote form: git speaks the same upload-pack
// exchange over it, so `--depth=1` takes effect.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createInfoPages } from '../src/plugins/infoPage.ts';
import { createPluginLibrary } from '../src/plugins/library.ts';
import { hostPlatform } from '../src/platform/index.ts';
import { orchStoreRoot, listProjects } from '../src/projects.ts';
import { makePluginRoot, waitFor } from './plugin-helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const run = promisify(execFile);
const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@test'];
const git = async (cwd, ...args) => (await run('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

const PNG = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]), Buffer.from(tag)]);
const cacheRoot = () => path.join(orchStoreRoot(), 'plugins', 'info');
const cacheRepos = () => fs.readdir(cacheRoot()).catch(() => []);
const libraryDir = () => path.join(orchStoreRoot(), 'plugins', 'library');

async function dropEntry(entry) {
  await fs.mkdir(libraryDir(), { recursive: true });
  await fs.writeFile(path.join(libraryDir(), `${entry.id}.json`), JSON.stringify({ name: entry.id, ...entry }));
}

async function refusal(promise, statusCode, code) {
  const e = await promise.then(() => assert.fail(`expected ${code}`), (err) => err);
  assert.equal(e.statusCode, statusCode, e.message);
  assert.equal(e.code, code, e.message);
  return e;
}

/** Whether a repo holds an object. */
const has = (gitDir, sha) => git(gitDir, 'cat-file', '-e', sha).then(() => true, () => false);

/** A plugin repo with code on `main` and an orphan `info` branch of two commits, plus its mirror and bundle. */
async function makeRepo(files = {}) {
  const dir = await mkdtemp('info-src-');
  const seed = path.join(dir, 'seed');
  const mirror = path.join(dir, 'pages.git');
  const bundle = path.join(dir, 'pages-b.bundle');
  await fs.mkdir(seed);
  await git(seed, '-c', 'init.defaultBranch=main', 'init', '-q');
  for (const v of ['1', '2']) {
    await fs.writeFile(path.join(seed, 'code.js'), `code ${v}`);
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-q', '-m', `code ${v}`);
  }
  await git(seed, 'checkout', '-q', '--orphan', 'info');
  await git(seed, 'rm', '-rqf', '.');

  const write = async (more) => {
    for (const [name, body] of Object.entries(more)) {
      await fs.mkdir(path.dirname(path.join(seed, name)), { recursive: true });
      if (body === null) await fs.rm(path.join(seed, name), { force: true });
      else await fs.writeFile(path.join(seed, name), body);
    }
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-q', '-m', 'page');
    return git(seed, 'rev-parse', 'HEAD');
  };
  const mirrorIt = async () => {
    await rmrf(mirror);
    await run('git', ['clone', '-q', '--mirror', seed, mirror]);
    await git(mirror, 'bundle', 'create', '-q', bundle, '--all');
  };
  const first = await write({ 'info.md': '# Draft\n' });
  const second = await write({ 'info.md': '# Page v1\n', 'images/a.png': PNG('v1'), ...files });
  await mirrorIt();
  return {
    dir, seed, mirror, bundle, first, second, main: await git(seed, 'rev-parse', 'main'),
    remote: { source: pathToFileURL(mirror).href, local: false, branch: 'info' },
    asMirror: { source: mirror, local: true, branch: 'info' },
    asBundle: { source: bundle, local: true, branch: 'info' },
    /** Commits `more` (null deletes) on the info branch and republishes the mirror and the bundle. */
    async publish(more) { const sha = await write(more); await mirrorIt(); return sha; },
    async deleteBranch() { await git(seed, 'checkout', '-q', 'main'); await git(seed, 'branch', '-qD', 'info'); await mirrorIt(); },
  };
}

/** The host platform with its git commands recorded, and rewritten by `rewrite` where that answers. */
function spyPlatform(rewrite = () => null) {
  const ran = [];
  const platform = Object.create(hostPlatform);
  platform.commandFor = (spec) => {
    const verb = spec.argv?.[0] === 'git' ? spec.argv.slice(1).find(a => !a.startsWith('--')) : null;
    if (verb) ran.push(verb);
    return hostPlatform.commandFor((verb && rewrite(verb, spec.argv)) || spec);
  };
  return { platform, count: (verb) => ran.filter(v => v === verb).length };
}

/** Runs `fn` under a fresh projects root; the refreshes of every page set made through `pages` end before it goes. */
async function withRoot(fn, files) {
  const env = await makePluginRoot();
  const made = [];
  const pages = (platform = hostPlatform) => { const p = createInfoPages({ platform }); made.push(p); return p; };
  const warn = mock.method(console, 'warn', () => {});
  try { await fn({ env, repo: await makeRepo(files), pages, warnings: () => warn.mock.calls.map(c => String(c.arguments[0])) }); }
  finally {
    for (const p of made) await p.idle();
    warn.mock.restore();
    await env.restore();
  }
}

test('a remote repo: only the branch tip is fetched, into a bare repo', () => withRoot(async ({ repo, pages }) => {
  const page = await pages().open(repo.remote);
  assert.equal(page.commit, repo.second);
  assert.equal(page.markdown, '# Page v1\n');
  assert.deepEqual(page.images, ['a.png']);

  const [name, ...rest] = await cacheRepos();
  assert.deepEqual(rest, []);
  const cache = path.join(cacheRoot(), name);
  assert.equal(await git(cache, 'rev-list', '--count', '--all'), '1');
  assert.equal(await has(cache, repo.second), true);
  assert.equal(await has(cache, repo.first), false, 'no older page commit');
  assert.equal(await has(cache, repo.main), false, 'no code');
  assert.equal(await git(cache, 'rev-parse', '--is-bare-repository'), 'true');
}));

test('a mirror and a bundle give the page a remote gives, before and after the plugin is installed', () => withRoot(async ({ repo, pages }) => {
  await dropEntry({ id: 'm', repo: pathToFileURL(repo.mirror).href, infoBranch: 'info' });
  await fs.copyFile(repo.bundle, path.join(libraryDir(), 'pages-b.bundle'));
  await dropEntry({ id: 'b', repo: 'catalog:pages-b.bundle', infoBranch: 'info' });
  const direct = pages();
  const lib = createPluginLibrary({ _infoPages: direct });

  const remotePages = pages();
  const remote = await remotePages.open(repo.remote);
  const remoteImage = await remotePages.image(repo.remote, 'a.png', remote.commit);
  assert.deepEqual(remoteImage, { type: 'image/png', bytes: PNG('v1') });

  const check = async (id) => {
    const page = await lib.info(id);
    assert.deepEqual(page, remote, id);
    assert.deepEqual(await lib.infoImage(id, 'a.png', page.commit), remoteImage, id);
  };
  for (const id of ['m', 'b']) await check(id);
  for (const id of ['m', 'b']) {
    await lib.install(id);
    assert.equal((await lib.list()).entries.find(e => e.id === id).installed, true);
    await check(id);
  }
}));

test('a bundle: its other branches are gone from the cache once the page is open', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  const page = await p.open(repo.asBundle);
  const cache = path.join(cacheRoot(), (await cacheRepos())[0]);
  assert.equal(await has(cache, repo.main), false);
  assert.equal(await has(cache, page.commit), true);
}));

test('info() on an uninstalled entry installs nothing and runs nothing', () => withRoot(async ({ env, repo, pages }) => {
  const marker = path.join(repo.dir, 'ran');
  await dropEntry({ id: 'm', repo: pathToFileURL(repo.mirror).href, infoBranch: 'info', postClone: `touch '${marker}'` });
  const lib = createPluginLibrary({ _infoPages: pages() });
  assert.equal((await lib.info('m')).markdown, '# Page v1\n');
  assert.deepEqual((await listProjects()).filter(p => p.name === 'pages'), []);
  await assert.rejects(fs.lstat(path.join(env.root, '.plugins')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(marker), { code: 'ENOENT' });
  assert.equal((await lib.list()).entries.find(e => e.id === 'm').installed, false);
}));

/** An `_infoPages` whose every use is recorded. */
function fakePages() {
  const calls = [];
  const rec = (name, out) => async (...args) => { calls.push([name, ...args]); return out; };
  return {
    calls,
    open: rec('open', { commit: 'c', markdown: 'm', images: [] }),
    image: rec('image', { type: 'image/png', bytes: Buffer.alloc(0) }), prune: rec('prune'), idle: rec('idle'),
  };
}

test('an entry without an infoBranch is refused, and listing the Library reads no page', () => withRoot(async () => {
  await dropEntry({ id: 'plain', repo: 'https://example.com/org/plain' });
  await dropEntry({ id: 'paged', repo: 'https://example.com/org/paged', infoBranch: 'info' });
  const fake = fakePages();
  const lib = createPluginLibrary({ _infoPages: fake });
  await lib.list();
  await refusal(lib.info('plain'), 404, 'PLUGIN_INFO_NONE');
  await refusal(lib.infoImage('plain', 'a.png', 'c'), 404, 'PLUGIN_INFO_NONE');
  await refusal(lib.info('ghost'), 404, undefined);
  assert.deepEqual(fake.calls, []);
}));

test('a page seen before opens from the cache while its repo is gone', () => withRoot(async ({ repo, pages, warnings }) => {
  const p = pages();
  const before = await p.open(repo.remote);
  await rmrf(repo.mirror);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await p.open(repo.remote), before);
    await p.idle();
  }
  assert.equal(warnings().length, 2, 'each failed refresh is logged once');
}));

for (const form of ['remote', 'asBundle']) {
  test(`a changed page (${form}): the next open is the cached one, the open after it the new one`, () => withRoot(async ({ repo, pages }) => {
    const p = pages();
    const src = repo[form];
    const old = await p.open(src);
    const sha = await repo.publish({ 'info.md': '# Page v2\n', 'images/a.png': PNG('v2') });

    assert.deepEqual(await p.open(src), old);
    await p.idle();
    // The refresh has landed; the page on screen can still load its images.
    assert.deepEqual((await p.image(src, 'a.png', old.commit)).bytes, PNG('v1'));

    const fresh = await p.open(src);
    assert.equal(fresh.commit, sha);
    assert.equal(fresh.markdown, '# Page v2\n');
    assert.deepEqual((await p.image(src, 'a.png', sha)).bytes, PNG('v2'));
    await p.idle();
    if (form === 'remote') {
      const cache = path.join(cacheRoot(), (await cacheRepos())[0]);
      assert.equal(await has(cache, old.commit), false, 'the replaced page is dropped');
    }
  }));
}

test('simultaneous opens share one fetch', () => withRoot(async ({ repo, pages }) => {
  const { platform, count } = spyPlatform();
  const p = pages(platform);
  const [a, b] = await Promise.all([p.open(repo.remote), p.open(repo.remote)]);
  assert.deepEqual(a, b);
  assert.equal(count('fetch'), 1);
}));

test('an open during a refresh answers the shown page and starts no second refresh', () => withRoot(async ({ repo, pages }) => {
  const gate = path.join(repo.dir, 'gate');
  let held = false;
  const { platform, count } = spyPlatform((verb, argv) => (held && verb === 'fetch'
    ? { argv: ['sh', '-c', 'while [ ! -e "$0" ]; do sleep 0.02; done; exec "$@"', gate, ...argv] } : null));
  const p = pages(platform);
  const old = await p.open(repo.remote);
  const sha = await repo.publish({ 'info.md': '# Page v2\n' });
  held = true;
  try {
    assert.deepEqual(await p.open(repo.remote), old);
    await waitFor(() => count('fetch') === 2);
    const gcs = count('gc');
    assert.deepEqual(await p.open(repo.remote), old);
    assert.equal(count('fetch'), 2);
    assert.equal(count('gc'), gcs, 'no gc beside the running fetch');
  } finally { await fs.writeFile(gate, ''); }
  await p.idle();
  assert.equal((await p.open(repo.remote)).commit, sha);
}));

test('a damaged cache is built again', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  const before = await p.open(repo.remote);
  await rmrf(path.join(cacheRoot(), (await cacheRepos())[0], 'objects', 'pack'));
  assert.deepEqual(await p.open(repo.remote), before);
}));

test('the cache of an entry that left the catalog is deleted on the next open', () => withRoot(async ({ repo, pages }) => {
  await dropEntry({ id: 'm', repo: pathToFileURL(repo.mirror).href, infoBranch: 'info' });
  await dropEntry({ id: 'b', repo: pathToFileURL(repo.bundle).href, infoBranch: 'info' });
  const p = pages();
  const lib = createPluginLibrary({ _infoPages: p });
  await lib.info('m');
  const [mirrorCache] = await cacheRepos();
  await lib.info('b');
  assert.equal((await cacheRepos()).length, 2, 'an entry still in the catalog keeps its cache');
  await fs.rm(path.join(libraryDir(), 'm.json'));
  await lib.info('b');
  const left = await cacheRepos();
  assert.equal(left.length, 1);
  assert.notEqual(left[0], mirrorCache);
}));

test('failures: an unreachable repo and a missing branch are told apart, for a path and a URL', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  for (const local of [true, false]) {
    const at = (file) => (local ? file : pathToFileURL(file).href);
    const gone = await refusal(p.open({ source: at(path.join(repo.dir, 'nowhere.git')), local, branch: 'info' }), 502, 'PLUGIN_INFO_UNREACHABLE');
    assert.match(gone.message, /nowhere\.git/, 'git\'s own message is in it');
    const none = await refusal(p.open({ source: at(repo.mirror), local, branch: 'no-such' }), 404, 'PLUGIN_INFO_NO_BRANCH');
    assert.match(none.message, /'no-such'/);
  }
  await refusal(p.open({ ...repo.asBundle, branch: 'no-such' }), 404, 'PLUGIN_INFO_NO_BRANCH');
  assert.deepEqual(await cacheRepos(), []);
}));

test('failures: a branch with no info.md at its root', () => withRoot(async ({ repo, pages }) => {
  const e = await refusal(pages().open(repo.remote), 404, 'PLUGIN_INFO_NO_PAGE');
  assert.match(e.message, /'info'.*info\.md/);
  assert.deepEqual(await cacheRepos(), []);
}, { 'info.md': null, 'fx/info.md': '# elsewhere\n' }));

test('failures: a branch over the total limit leaves no cache', () => withRoot(async ({ repo, pages }) => {
  const e = await refusal(pages().open(repo.remote), 413, 'PLUGIN_INFO_TOO_LARGE');
  assert.match(e.message, /5120 KiB/);
  assert.deepEqual(await cacheRepos(), []);
}, { 'images/a.png': Buffer.alloc(3 * 1024 * 1024), 'other.bin': Buffer.alloc(2 * 1024 * 1024) }));

test('failures: info.md over its own limit; at the limit it opens', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  assert.equal((await p.open(repo.remote)).markdown.length, 256 * 1024);
  await repo.publish({ 'info.md': 'a'.repeat(256 * 1024 + 1) });
  await refusal(pages().open(repo.asMirror), 413, 'PLUGIN_INFO_TOO_LARGE');
}, { 'info.md': 'a'.repeat(256 * 1024) }));

test('failures: a small branch whose trees list without end is refused', () => withRoot(async ({ repo, pages }) => {
  const mktree = async (lines) => {
    const file = path.join(repo.dir, 'tree');
    await fs.writeFile(file, lines.map(l => `${l}\n`).join(''));
    return (await run('sh', ['-c', 'git -C "$0" mktree < "$1"', repo.mirror, file])).stdout.trim();
  };
  const blob = await git(repo.mirror, 'rev-parse', 'info:info.md');
  let tree = await mktree(Array.from({ length: 20 }, (_, i) => `100644 blob ${blob}\tf${i}`));
  for (let depth = 0; depth < 8; depth++) tree = await mktree(Array.from({ length: 20 }, (_, i) => `040000 tree ${tree}\td${i}`));
  await git(repo.mirror, 'update-ref', 'refs/heads/bomb', await git(repo.mirror, 'commit-tree', '-m', 'bomb', tree));
  const e = await refusal(pages().open({ ...repo.remote, branch: 'bomb' }), 413, 'PLUGIN_INFO_TOO_LARGE');
  assert.match(e.message, /more than 100 files/);
}));

test('failures: 100 files open, one more is refused by count', () => withRoot(async ({ repo, pages }) => {
  assert.equal((await pages().open(repo.remote)).images.length, 99);
  await repo.publish({ 'one-more.txt': 'x' });
  const e = await refusal(pages().open(repo.asMirror), 413, 'PLUGIN_INFO_TOO_LARGE');
  assert.match(e.message, /more than 100 files/);
}, Object.fromEntries(Array.from({ length: 98 }, (_, i) => [`images/n${i}.png`, 'x']))));

test('a failed refresh logs the page without the URL\'s user info', () => withRoot(async ({ repo, pages, warnings }) => {
  // Nothing listens on port 1: the refresh fails there. The first fetch is sent to the real repo.
  const source = 'http://someuser:s3cret-token@127.0.0.1:1/org/pages.git';
  let up = true;
  const { platform } = spyPlatform((verb, argv) => (up && verb === 'fetch' ? { argv: argv.map(a => (a === source ? repo.remote.source : a)) } : null));
  const p = pages(platform);
  const src = { source, local: false, branch: 'info' };
  await p.open(src);
  up = false;
  await p.open(src);
  await p.idle();
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0], /127\.0\.0\.1:1\/org\/pages\.git.*'info'/);
  assert.doesNotMatch(warnings()[0], /someuser|s3cret-token/);
}));

test('failures: a branch deleted after its page was cached is reported by a later open', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  const before = await p.open(repo.remote);
  await repo.deleteBranch();
  assert.deepEqual(await p.open(repo.remote), before);
  await p.idle();
  await refusal(p.open(repo.remote), 404, 'PLUGIN_INFO_NO_BRANCH');
}));

test('failures: a fetch that never ends is killed at the timeout and reads as unreachable', () => withRoot(async ({ repo, pages }) => {
  const { platform, count } = spyPlatform((verb) => (verb === 'fetch' ? { argv: ['sleep', '600'] } : null));
  const p = pages(platform);
  await p.idle();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const opened = refusal(p.open(repo.remote), 502, 'PLUGIN_INFO_UNREACHABLE');
    while (count('fetch') === 0) await new Promise(r => setImmediate(r));
    mock.timers.tick(60_000);
    assert.match((await opened).message, /60 seconds/);
    assert.equal(count('ls-remote'), 0, 'a timed-out repo is not asked again');
  } finally { mock.timers.reset(); }
}));

test('images: raster files directly under images/, and only from the page shown', () => withRoot(async ({ repo, pages }) => {
  const p = pages();
  const src = repo.asBundle;
  const page = await p.open(src);
  assert.deepEqual([...page.images].sort(), ['B.JPG', 'a.png', 'c.webp', 'd.gif', 'e.jpeg']);
  assert.equal((await p.image(src, 'B.JPG', page.commit)).type, 'image/jpeg');
  for (const [name, commit] of [
    ['x.svg', page.commit], ['notes.txt', page.commit], ['none.png', page.commit], ['sub/f.png', page.commit],
    ['a.png', repo.main], ['a.png', repo.first], ['a.png', ''], ['a.png', 'refs/cc/page'],
  ]) await refusal(p.image(src, name, commit), 404, undefined);
}, { 'images/B.JPG': 'b', 'images/c.webp': 'c', 'images/d.gif': 'd', 'images/e.jpeg': 'e', 'images/x.svg': '<svg/>', 'images/notes.txt': 't', 'images/sub/f.png': 'f', 'top.png': 't' }));
