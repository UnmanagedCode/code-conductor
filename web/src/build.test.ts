// @vitest-environment node
// The only real Vite build in a gated suite: src/webBuild.ts's ensureWebBuild,
// built once, in beforeAll, into a private dir under os.tmpdir() outside web/
// (webSourceHash walks web/, so an output dir there would change the hash between
// calls). Every dist dir sits in a parent of its own, because ensureWebBuild's
// leftover sweep reads that parent. The failure paths run on the injected
// builder. Nothing here writes under web/.
// The build runs as a child process that sets NODE_ENV=production itself, so the
// bundle checked here is the one the server ships, whatever Vitest's NODE_ENV.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import {
  ensureWebBuild, isWebInput, refreshWebDist, runViteBuild, stageWebBuild, webHandler, webInputFiles, webInputs, webSourceHash, WEB_ROOT,
  type WebBuilder, type WebState,
} from '../../src/webBuild.ts';

const quiet = () => ({ log: vi.fn(), error: vi.fn() });
const builder = (label: string) => {
  const fn = vi.fn<WebBuilder>(async (outDir) => {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), `<p>${label}</p>`);
  });
  return fn;
};

const distParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webbuild-'));
const distDir = path.join(distParent, 'dist');
const log = { log: vi.fn(), error: vi.fn() };
let first: WebState;
/** Everything the beforeAll build sent to `log.log`, captured before any test can clear the mock. */
let buildOutput = '';
/** index.html's icon and apple-touch-icon links: each one's href and its `sizes` value, or null. */
const iconLinks = (html: string) => [...html.matchAll(/<link\b[^>]*\brel="(?:icon|apple-touch-icon)"[^>]*>/g)].map(([tag]) => ({
  href: tag.match(/\bhref="([^"]*)"/)?.[1], sizes: tag.match(/\bsizes="([^"]*)"/)?.[1] ?? null,
}));

/**
 * The chunks `entry` reaches by static import, itself included: `from"./x.js"` and bare `import"./x.js"` edges,
 * never the dynamic `import("./x.js")`. `read` returns a chunk's text by file name.
 */
function staticClosure(entry: string, read: (file: string) => string): Set<string> {
  const closure = new Set<string>();
  const visit = (file: string) => {
    if (closure.has(file)) return;
    closure.add(file);
    for (const m of read(file).matchAll(/(?:\bfrom\s*|\bimport\s*)["']\.\/([^"']+\.js)["']/g)) visit(m[1]!);
  };
  visit(entry);
  return closure;
}

beforeAll(async () => {
  first = await ensureWebBuild({ log, distDir });
  buildOutput = log.log.mock.calls.map((c) => String(c[0])).join('\n');
}, 120_000);

afterAll(() => {
  fs.rmSync(distParent, { recursive: true, force: true });
});

describe('ensureWebBuild', () => {
  it('builds, and stamps the output with the source hash', () => {
    expect(log.error).not.toHaveBeenCalled();
    expect(first).toEqual({ phase: 'ready', error: null });
    expect(fs.readFileSync(path.join(distDir, '.source-hash'), 'utf8').trim()).toBe(webSourceHash());
  });

  // Hashes all of web/ + shared/: far slower under load than idle.
  it('does not rebuild when the sources are unchanged', { timeout: 30_000 }, async () => {
    const index = path.join(distDir, 'index.html');
    const mtime = fs.statSync(index).mtimeMs;
    log.log.mockClear();
    expect(await ensureWebBuild({ log, distDir })).toEqual({ phase: 'ready', error: null });
    expect(log.log).not.toHaveBeenCalled();
    expect(fs.statSync(index).mtimeMs).toBe(mtime);
  });

  it('sweeps <dist>[.next].tmp-<pid> / .old-<pid> leftovers of dead processes, never a live one\'s', { timeout: 30_000 }, async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;
    const sibling = (suffix: string) => { const d = `${distDir}${suffix}`; fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'x'), 'x'); return d; };
    const swept = [sibling(`.tmp-${dead}`), sibling(`.old-${dead}`), sibling(`.next.tmp-${dead}`), sibling(`.next.old-${dead}`)];
    const kept = [
      sibling(`.tmp-${process.ppid}`), sibling(`.old-${process.ppid}`), sibling(`.tmp-${process.pid}`), sibling('.tmp-notapid'),
      sibling(`.next.tmp-${process.ppid}`), sibling(`.other.tmp-${dead}`),
    ];
    const build = builder('never');
    try {
      expect(await ensureWebBuild({ log, distDir, build })).toEqual({ phase: 'ready', error: null });
      expect(build).not.toHaveBeenCalled();
      expect(swept.filter((d) => fs.existsSync(d))).toEqual([]);
      expect(kept.filter((d) => !fs.existsSync(d))).toEqual([]);
    } finally { for (const d of [...swept, ...kept]) fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('builds the production bundle the server ships: no chunk over 500 kB, no size warning', () => {
    // Pinned here, not read from the config this guards: setting chunkSizeWarningLimit must not disarm it.
    const limitBytes = 500 * 1000;
    const assets = path.join(distDir, 'assets');
    const sizes = fs.readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => fs.statSync(path.join(assets, f)).size);
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeLessThan(limitBytes);
    // The beforeAll build's output, snapshotted there (a later test clears the mock); the "web: built" line proves the capture is not empty.
    expect(buildOutput).toContain('web: built in');
    expect(buildOutput).not.toMatch(/chunks are larger than/);
  });

  it('the entry and the chunks it statically imports carry no dialog code; a lazy chunk does', () => {
    // Invariant: the dialogs stay out of the boot JS. `data-dialog` is the dialogs' e2e hook and occurs only in dialog modules.
    const assets = path.join(distDir, 'assets');
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const entry = html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="\.\/assets\/([^"]+\.js)"/)?.[1];
    expect(entry, 'fixture check: index.html loads a module entry').toBeTruthy();
    const closure = staticClosure(entry!, (f) => fs.readFileSync(path.join(assets, f), 'utf8'));
    const hasDialog = (f: string) => fs.readFileSync(path.join(assets, f), 'utf8').includes('data-dialog');
    expect([...closure].filter(hasDialog)).toEqual([]);
    // Positive control: without a chunk that holds the marker, a minifier renaming it would make the check vacuous.
    const outside = fs.readdirSync(assets).filter((f) => f.endsWith('.js') && !closure.has(f));
    expect(outside.filter(hasDialog).length, 'fixture check: a lazy chunk carries the dialogs').toBeGreaterThan(0);
  });

  it('every URL in index.html is relative and resolves under a hosting prefix: scripts, preloads, styles, the manifest and every icon link', () => {
    // Invariant: the build carries no root-absolute URL, so the same files serve at / and under /p/q/.
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const urls = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    expect(urls.length, 'fixture check: index.html references assets').toBeGreaterThan(0);
    expect(urls.filter((u) => /^(\/|[a-z]+:)/i.test(u))).toEqual([]);
    for (const u of urls) expect(new URL(u, 'http://h/p/q/').pathname.startsWith('/p/q/'), u).toBe(true);
    expect(html).toMatch(/src="\.\/assets\/[^"]+\.js"/);
    expect(html).toContain('href="./manifest.webmanifest"');
    expect(iconLinks(html).length, 'fixture check: index.html links an icon').toBeGreaterThan(0);
  });

  it('every icon index.html links and the manifest lists ships in the build, at the dimensions it declares', () => {
    // Invariant: no icon reference dangles, and a browser or launcher picking an icon by its sizes gets a file that size.
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.webmanifest'), 'utf8'));
    const icons = [
      ...iconLinks(html).map((l) => ({ file: l.href?.replace(/^\.?\//, ''), sizes: l.sizes })),
      ...manifest.icons.map((i: { src: string; sizes?: string }) => ({ file: i.src, sizes: i.sizes ?? null })),
    ];
    expect(icons.length, 'fixture check: icons are referenced').toBeGreaterThan(0);
    expect(icons.filter((i) => !i.file || !fs.existsSync(path.join(distDir, i.file))).map((i) => i.file)).toEqual([]);
    // A declared WxH (not `any`) is checked against the PNG's IHDR: width and height, big-endian, at bytes 16 and 20.
    const sized = icons.filter((i) => /^\d+x\d+$/.test(i.sizes ?? ''));
    expect(sized.length, 'fixture check: some icon declares its dimensions').toBeGreaterThan(0);
    for (const { file, sizes } of sized) {
      const png = fs.readFileSync(path.join(distDir, file!));
      expect(png.subarray(1, 4).toString('latin1'), `${file} is a PNG`).toBe('PNG');
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, file).toBe(sizes);
    }
  });

  it('the manifest link requests credentials, so the manifest loads behind an authenticated proxy that gates every request', () => {
    // Chrome fetches a manifest with credentials omitted unless the link says use-credentials; a cookie- or Basic-gated host then answers 401 and the app is not installable.
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const link = html.match(/<link\b[^>]*\brel="manifest"[^>]*>/)?.[0] ?? '';
    expect(link).toMatch(/\bcrossorigin="use-credentials"/);
  });

  it('ships a manifest whose start URL and scope resolve to / and that sets no other id, so an app installed from the old UI keeps its identity; it launches navigate-existing with any and maskable icons', () => {
    // Invariant: an install's id is its start URL unless `id` says otherwise, and the old UI's was `/`.
    const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.webmanifest'), 'utf8'));
    const served = 'http://h/manifest.webmanifest';
    expect(new URL(manifest.start_url, served).pathname).toBe('/');
    expect(new URL(manifest.scope, served).pathname).toBe('/');
    if (manifest.id !== undefined) expect(new URL(manifest.id, new URL(manifest.start_url, served)).pathname).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.launch_handler).toEqual({ client_mode: 'navigate-existing' });
    const purposes = manifest.icons.flatMap((i: { purpose?: string }) => (i.purpose ?? 'any').split(/\s+/));
    expect(purposes).toEqual(expect.arrayContaining(['any', 'maskable']));
    expect(manifest.icons.filter((i: { src: string }) => i.src.startsWith('/'))).toEqual([]);
  });
});

describe('staticClosure', () => {
  // Invariant: the boot closure follows `from"./x.js"` and bare `import"./x.js"` edges and skips dynamic `import("./x.js")`, so a dialog marker reachable only through a bare edge is still found.
  const chunks: Record<string, string> = {
    'entry.js': 'import{a}from"./a.js";import"./bare.js";const L=()=>import("./lazy.js");',
    'a.js': 'export const a=1;',
    'bare.js': 'import"./deep.js";',
    'deep.js': 'const x="data-dialog";',
    'lazy.js': 'const y="data-dialog";',
  };
  const read = (f: string) => chunks[f]!;

  it('follows from-edges and bare import edges transitively, and skips dynamic imports', () => {
    expect([...staticClosure('entry.js', read)].sort()).toEqual(['a.js', 'bare.js', 'deep.js', 'entry.js']);
  });

  it('a marker reachable only through a bare import edge is in the closure', () => {
    const marked = [...staticClosure('entry.js', read)].filter((f) => read(f).includes('data-dialog'));
    expect(marked).toEqual(['deep.js']);
  });

  it('a cycle between chunks terminates', () => {
    const cyc: Record<string, string> = { 'a.js': 'import"./b.js";', 'b.js': 'import{x}from"./a.js";' };
    expect([...staticClosure('a.js', (f) => cyc[f]!)].sort()).toEqual(['a.js', 'b.js']);
  });
});

describe('precompressed assets', () => {
  const assets = () => fs.readdirSync(path.join(distDir, 'assets'));

  it('writes a .br and a .gz of every js and css asset that decode to its exact bytes', () => {
    const code = assets().filter((f) => /\.(?:js|css)$/.test(f));
    expect(code.some((f) => f.endsWith('.js'))).toBe(true);
    expect(code.some((f) => f.endsWith('.css'))).toBe(true);
    for (const f of code) {
      const file = path.join(distDir, 'assets', f);
      const body = fs.readFileSync(file);
      expect(brotliDecompressSync(fs.readFileSync(`${file}.br`)).equals(body), `${f}.br`).toBe(true);
      expect(gunzipSync(fs.readFileSync(`${file}.gz`)).equals(body), `${f}.gz`).toBe(true);
    }
  });

  it('names every file in assets/ by a content hash, which is what lets them be cached as immutable', () => {
    expect(assets().filter((f) => !/-[\w-]{8}\.\w+(?:\.br|\.gz)?$/.test(f))).toEqual([]);
  });
});

describe('serving the built UI', () => {
  it('serves every shipped file under the mount, non-empty, with the index reachable at the mount root', async () => {
    // Invariant: each file the build emits (document, manifest, icons, chunks) is answered 200 with a body, so nothing the page references is missing, and the manifest and icons with the content type a browser needs.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (!e.name.startsWith('.')) files.push(path.relative(distDir, full).split(path.sep).join('/'));
      }
    };
    walk(distDir);
    expect(files).toContain('index.html');
    expect(files.some((f) => f.startsWith('assets/') && f.endsWith('.js'))).toBe(true);
    expect(files).toContain('manifest.webmanifest');

    const app = express();
    app.use(webHandler({ distDir, getState: () => first }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      // The types a browser needs to use the manifest and the icons.
      const TYPES: Record<string, RegExp> = { '.webmanifest': /^application\/manifest\+json\b/, '.svg': /^image\/svg\+xml\b/, '.png': /^image\/png\b/ };
      const bad: string[] = [];
      const typed: string[] = [];
      for (const f of ['', ...files]) {
        const r = await fetch(`${base}/${f}`);
        const body = await r.arrayBuffer();
        if (r.status !== 200 || body.byteLength === 0) bad.push(`${f || '/'} -> ${r.status}, ${body.byteLength} bytes`);
        const want = TYPES[path.extname(f)];
        if (want) {
          typed.push(path.extname(f));
          const type = r.headers.get('content-type') ?? '';
          if (!want.test(type)) bad.push(`${f} -> content-type ${type}`);
        }
      }
      expect(bad).toEqual([]);
      expect(new Set(typed), 'fixture check: the build ships a manifest, SVGs and PNGs').toEqual(new Set(Object.keys(TYPES)));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('webSourceHash over a fixture root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webhash-'));
  const web = path.join(root, 'web');
  const lock = path.join(root, 'node_modules', '.package-lock.json');
  const inputs = { root, dirs: [web], files: [lock] };
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'main.ts'), 'export {};');
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, '{}');
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const withDir = (name: string) => {
    const dir = path.join(web, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.js'), 'x');
    try { return webSourceHash(inputs); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  it.each([
    'dist', 'node_modules', 'test-results', 'playwright-report', 'e2e', 'dist.tmp-123', 'dist.old-123',
    'dist.next', 'dist.next.tmp-123', 'dist.next.old-123',
  ])('ignores %s', (name) => {
    expect(withDir(name)).toBe(webSourceHash(inputs));
  });

  it('control: a new source dir, or a changed input file, changes it', () => {
    const before = webSourceHash(inputs);
    expect(withDir('probe')).not.toBe(before);
    expect(withDir('distx')).not.toBe(before);
    fs.writeFileSync(lock, '{"x":1}');
    expect(webSourceHash(inputs)).not.toBe(before);
  });
});

describe('the default inputs (webInputs) over a fixture checkout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webinputs-'));
  const hidden = path.join(root, 'node_modules', '.package-lock.json');
  for (const [rel, body] of [['web/main.ts', 'export {};'], ['shared/a.ts', 'export {};'], ['node_modules/.package-lock.json', '{}']]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('the running checkout hashes with the inputs webInputs names for its root', () => {
    expect(webSourceHash()).toBe(webSourceHash(webInputs(path.dirname(WEB_ROOT))));
  });

  it("a change to the installed tree's hidden lockfile changes the hash; a root package-lock.json is not an input", () => {
    const before = webSourceHash(webInputs(root));
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}');
    expect(webSourceHash(webInputs(root))).toBe(before);
    fs.writeFileSync(hidden, '{"packages":{"node_modules/vite":{"version":"8.3.4"}}}');
    expect(webSourceHash(webInputs(root))).not.toBe(before);
  });

  it('web/ and shared/ are inputs', () => {
    const before = webSourceHash(webInputs(root));
    fs.writeFileSync(path.join(root, 'shared', 'a.ts'), 'export const x = 1;');
    const afterShared = webSourceHash(webInputs(root));
    expect(afterShared).not.toBe(before);
    fs.writeFileSync(path.join(root, 'web', 'main.ts'), 'export const y = 1;');
    expect(webSourceHash(webInputs(root))).not.toBe(afterShared);
  });

  // The build reads both: shared/tsconfig.json extends the root tsconfig.json,
  // whose compiler options the transform of shared/*.ts takes, and module
  // resolution reads the root package.json.
  it('the root package.json and tsconfig.json are inputs', () => {
    for (const name of ['package.json', 'tsconfig.json']) {
      const before = webSourceHash(webInputs(root));
      fs.writeFileSync(path.join(root, name), `{"probe":"${name}"}`);
      expect(webSourceHash(webInputs(root)), name).not.toBe(before);
    }
  });
});

// cc's post-merge step decides "did the UI build's inputs change" with
// isWebInput on git paths; the hash covers webInputFiles. They must name the
// same regular files, or a merge is judged by a different set than the build
// hashes. isWebInput is path-only (a git path may be deleted), so it cannot
// see that a path inside an input dir is a symlink, which the hash skips.
describe('isWebInput names exactly the regular files the hash covers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webagree-'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = [
    'web/main.ts', 'web/src/App.tsx', 'web/public/sw.js', 'web/vite.config.ts', 'web/tsconfig.json',
    'web/e2e/a.spec.ts', 'web/dist/index.html', 'web/dist.next/index.html', 'web/node_modules/x/i.js',
    'web/src/test-results/r.txt', 'web/src/distx/a.js',
    'shared/http.ts', 'shared/tsconfig.json', 'shared/e2e/x.ts',
    'package.json', 'tsconfig.json', 'package-lock.json', 'node_modules/.package-lock.json', 'node_modules/vite/i.js',
    'src/server.ts', 'docs/a.md', 'webx/a.ts', 'README.md',
  ];
  for (const rel of tree) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), rel);
  }

  it('for every file in a fixture checkout, isWebInput agrees with webInputFiles', () => {
    const inputs = webInputs(root);
    const hashed = new Set(webInputFiles(inputs).map((f) => path.relative(root, f).split(path.sep).join('/')));
    const judged = new Set(tree.filter((rel) => isWebInput(inputs, rel)));
    expect([...judged].sort()).toEqual([...hashed].sort());
    // Premise: the fixture exercises both sides of every rule.
    expect(hashed.has('web/src/App.tsx') && hashed.has('shared/http.ts') && hashed.has('tsconfig.json') && hashed.has('package.json')).toBe(true);
    expect(hashed.has('web/e2e/a.spec.ts') || hashed.has('web/dist/index.html') || hashed.has('src/server.ts') || hashed.has('webx/a.ts')).toBe(false);
  });

  it('a symlink inside an input dir is not hashed, but isWebInput counts it: the one direction they differ, toward relevant', () => {
    const inputs = webInputs(root);
    fs.symlinkSync(path.join(root, 'web', 'main.ts'), path.join(root, 'web', 'link.ts'));
    try {
      const hashed = webInputFiles(inputs).map((f) => path.relative(root, f).split(path.sep).join('/'));
      expect(hashed).not.toContain('web/link.ts');
      expect(isWebInput(inputs, 'web/link.ts')).toBe(true);
    } finally { fs.rmSync(path.join(root, 'web', 'link.ts')); }
  });
});

describe('ensureWebBuild failures resolve `failed`, never reject (start() fires it unawaited)', () => {
  const parents: string[] = [];
  const freshDir = () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webbuild-fail-'));
    parents.push(parent);
    return path.join(parent, 'dist');
  };
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => { for (const p of parents) fs.rmSync(p, { recursive: true, force: true }); });
  const previousBuild = () => {
    const dist = freshDir();
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><p>previous-build</p>');
    fs.writeFileSync(path.join(dist, '.source-hash'), 'stale\n');
    return dist;
  };

  it('an input that cannot be read', async () => {
    const realRead = fs.readFileSync;
    const input = path.join(WEB_ROOT, 'index.html');
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: any, ...rest: any[]) => {
      if (p === input) throw Object.assign(new Error(`EACCES: permission denied, open '${input}'`), { code: 'EACCES' });
      return (realRead as any)(p, ...rest);
    }) as typeof fs.readFileSync);
    const log = quiet();
    const build = builder('never');
    await expect(ensureWebBuild({ log, distDir: freshDir(), build })).resolves.toEqual({ phase: 'failed', error: expect.stringContaining('EACCES') });
    expect(log.error).toHaveBeenCalledOnce();
    expect(build).not.toHaveBeenCalled();
  });

  it('a swap that fails keeps the previous build in place and served', async () => {
    const dist = previousBuild();
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).startsWith(`${dist}.tmp-`)) throw Object.assign(new Error('EXDEV: injected rename failure'), { code: 'EXDEV' });
      return realRename(from, to);
    });
    const log = quiet();
    const result = await ensureWebBuild({ log, distDir: dist, build: builder('new-build') });
    expect(result).toEqual({ phase: 'failed', error: expect.stringContaining('EXDEV') });
    expect(String(log.error.mock.calls[0][0])).toContain('serving the previous build');
    expect(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')).toContain('previous-build');
    const parent = path.dirname(dist);
    expect(fs.readdirSync(parent).filter((n) => n.startsWith(`${path.basename(dist)}.`))).toEqual([]);

    const app = express();
    app.use(webHandler({ distDir: dist, getState: () => result }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const r = await fetch(`http://127.0.0.1:${port}/`);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('previous-build');
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  it('a swap whose restore fails too reports both errors, the original first, and says no build is served', async () => {
    const dist = previousBuild();
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).startsWith(`${dist}.tmp-`)) throw Object.assign(new Error('EXDEV: injected move-in failure'), { code: 'EXDEV' });
      if (String(from).startsWith(`${dist}.old-`)) throw Object.assign(new Error('EBUSY: injected restore failure'), { code: 'EBUSY' });
      return realRename(from, to);
    });
    const log = quiet();
    const result = await ensureWebBuild({ log, distDir: dist, build: builder('new-build') });
    expect(result.phase).toBe('failed');
    const error = result.error!;
    expect(error).toContain('EXDEV: injected move-in failure');
    expect(error).toContain('EBUSY: injected restore failure');
    expect(error.indexOf('EXDEV')).toBeLessThan(error.indexOf('EBUSY'));
    expect(String(log.error.mock.calls[0][0])).toContain('the UI is unavailable');
    expect(fs.existsSync(path.join(dist, 'index.html'))).toBe(false);
  });

  it('a previous build that cannot be removed after the swap leaves the new build live and `ready`', async () => {
    const dist = previousBuild();
    const old = `${dist}.old-${process.pid}`;
    let movedIn = false;
    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      realRename(from, to);
      if (String(from).startsWith(`${dist}.tmp-`)) movedIn = true;
    });
    vi.spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
      if (movedIn && String(p) === old) throw Object.assign(new Error('EBUSY: injected removal failure'), { code: 'EBUSY' });
      return realRm(p, opts);
    });
    const log = quiet();
    const result = await ensureWebBuild({ log, distDir: dist, build: builder('new-build') });
    expect(result).toEqual({ phase: 'ready', error: null });
    expect(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')).toContain('new-build');
    expect(log.error.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining('EBUSY: injected removal failure')]);
  });
});

// Staging (the old process, before a relaunch) and adoption (the new one, at
// boot), with the builder injected: each fake build writes an index.html naming
// itself, so which build is served is read off the file.
describe('staging a build before a relaunch, and adopting it at boot', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
  const parentDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-webstage-')); dirs.push(d); return d; };
  const failing = () => vi.fn<WebBuilder>(async (outDir) => {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'partial.js'), 'x');
    throw Object.assign(new Error('vite build failed (exit 1)'), { tail: 'error: Unexpected token' });
  });
  const stamped = (dir: string, label: string, hash: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), `<p>${label}</p>`);
    fs.writeFileSync(path.join(dir, '.source-hash'), `${hash}\n`);
  };
  const served = (dir: string) => fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const siblings = (dir: string) => fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`${path.basename(dir)}.`)).sort();

  it('stageWebBuild builds into <dist>.next, stamped with the source hash, and leaves <dist> as it was', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'serving', 'stale');
    const build = builder('staged');
    const chunks: string[] = [];
    expect(await stageWebBuild({ distDir: dist, build, onChunk: (t) => chunks.push(t) })).toEqual({ staged: true });
    expect(build).toHaveBeenCalledOnce();
    expect(build.mock.calls[0][1].onChunk).toBeTypeOf('function');
    expect(served(`${dist}.next`)).toContain('staged');
    expect(fs.readFileSync(path.join(`${dist}.next`, '.source-hash'), 'utf8').trim()).toBe(webSourceHash());
    expect(served(dist)).toContain('serving');
    expect(fs.readFileSync(path.join(dist, '.source-hash'), 'utf8').trim()).toBe('stale');
    expect(siblings(dist)).toEqual(['dist.next']);
  });

  it('stageWebBuild builds nothing when <dist> is already current, or when the staged build is', async () => {
    const current = path.join(parentDir(), 'dist');
    stamped(current, 'serving', webSourceHash());
    const none = builder('x');
    expect(await stageWebBuild({ distDir: current, build: none })).toEqual({ staged: false });
    expect(fs.existsSync(`${current}.next`)).toBe(false);

    const behind = path.join(parentDir(), 'dist');
    stamped(behind, 'serving', 'stale');
    stamped(`${behind}.next`, 'already staged', webSourceHash());
    expect(await stageWebBuild({ distDir: behind, build: none })).toEqual({ staged: true });
    expect(none).not.toHaveBeenCalled();
    expect(served(`${behind}.next`)).toContain('already staged');
  });

  it('stageWebBuild replaces a staged build whose stamp is stale', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(`${dist}.next`, 'old staged', 'stale');
    const build = builder('restaged');
    expect(await stageWebBuild({ distDir: dist, build })).toEqual({ staged: true });
    expect(build).toHaveBeenCalledOnce();
    expect(served(`${dist}.next`)).toContain('restaged');
  });

  it('a failed stage throws with the build\'s tail, leaves no staged or tmp dir, and never touches what is served', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'serving', 'stale');
    await expect(stageWebBuild({ distDir: dist, build: failing() }))
      .rejects.toMatchObject({ message: 'vite build failed (exit 1)', tail: 'error: Unexpected token' });
    expect(siblings(dist)).toEqual([]);
    expect(served(dist)).toContain('serving');
    // The module's serving state is not the stage's: the UI route still answers as it did, not with the stage's failure.
    const app = express();
    app.use(webHandler({ distDir: parentDir() }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
      expect(await r.text()).not.toContain('failed to build');
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  it('ensureWebBuild adopts a staged build whose stamp matches, without building', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'previous', 'stale');
    stamped(`${dist}.next`, 'staged before restart', webSourceHash());
    const build = builder('rebuilt');
    const log = quiet();
    expect(await ensureWebBuild({ log, distDir: dist, build })).toEqual({ phase: 'ready', error: null });
    expect(build).not.toHaveBeenCalled();
    expect(served(dist)).toContain('staged before restart');
    expect(siblings(dist)).toEqual([]);
    expect(log.log.mock.calls.map((c) => String(c[0]))).toEqual(['web: adopted the build staged before restart']);
  });

  it('ensureWebBuild discards a staged build whose stamp does not match and builds <dist>', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(`${dist}.next`, 'stale staged', 'stale');
    const build = builder('rebuilt');
    expect(await ensureWebBuild({ log: quiet(), distDir: dist, build })).toEqual({ phase: 'ready', error: null });
    expect(build).toHaveBeenCalledOnce();
    expect(served(dist)).toContain('rebuilt');
    expect(fs.readFileSync(path.join(dist, '.source-hash'), 'utf8').trim()).toBe(webSourceHash());
    expect(siblings(dist)).toEqual([]);
  });

  it('ensureWebBuild with a current <dist> builds nothing and removes a stale staged dir', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'current', webSourceHash());
    stamped(`${dist}.next`, 'stale staged', 'stale');
    const build = builder('x');
    expect(await ensureWebBuild({ log: quiet(), distDir: dist, build })).toEqual({ phase: 'ready', error: null });
    expect(build).not.toHaveBeenCalled();
    expect(served(dist)).toContain('current');
    expect(siblings(dist)).toEqual([]);
  });

  // refreshWebDist is the one "make <dist> current" both boot (ensureWebBuild)
  // and cc's post-merge hook run.
  it('refreshWebDist reports what it did: up to date, adopted the stage, or built', async () => {
    const current = path.join(parentDir(), 'dist');
    stamped(current, 'current', webSourceHash());
    const none = builder('x');
    expect(await refreshWebDist({ distDir: current, build: none, log: quiet() })).toBe('up-to-date');
    expect(none).not.toHaveBeenCalled();

    const staged = path.join(parentDir(), 'dist');
    stamped(staged, 'previous', 'stale');
    stamped(`${staged}.next`, 'staged', webSourceHash());
    expect(await refreshWebDist({ distDir: staged, build: none, log: quiet() })).toBe('adopted-staged');
    expect(none).not.toHaveBeenCalled();
    expect(served(staged)).toContain('staged');
    expect(siblings(staged)).toEqual([]);

    const built = path.join(parentDir(), 'dist');
    stamped(built, 'previous', 'stale');
    const build = builder('rebuilt');
    expect(await refreshWebDist({ distDir: built, build, log: quiet() })).toBe('built');
    expect(build).toHaveBeenCalledOnce();
    expect(served(built)).toContain('rebuilt');
    expect(fs.readFileSync(path.join(built, '.source-hash'), 'utf8').trim()).toBe(webSourceHash());
  });

  it('refreshWebDist removes a stale <dist>.next after it builds, renamed aside so nothing is left behind', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'previous', 'stale');
    stamped(`${dist}.next`, 'stale staged', 'older');
    expect(await refreshWebDist({ distDir: dist, build: builder('rebuilt'), log: quiet() })).toBe('built');
    expect(served(dist)).toContain('rebuilt');
    expect(siblings(dist)).toEqual([]);
  });

  // A relaunch stages in the server while the hook runs in its own process:
  // a stage of the current sources is never the hook's to remove.
  it('refreshWebDist keeps a <dist>.next stamped with the current sources', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'current', webSourceHash());
    stamped(`${dist}.next`, 'relaunch stage', webSourceHash());
    expect(await refreshWebDist({ distDir: dist, build: builder('x'), log: quiet() })).toBe('up-to-date');
    expect(served(`${dist}.next`)).toContain('relaunch stage');
  });

  it('a failed refreshWebDist throws and leaves the previous <dist> served', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'previous', 'stale');
    await expect(refreshWebDist({ distDir: dist, build: failing(), log: quiet() })).rejects.toThrow('vite build failed (exit 1)');
    expect(served(dist)).toContain('previous');
    expect(siblings(dist)).toEqual([]);
  });

  // Another process staging the same sources while this stage fails: its stage
  // is whole (the stamp is written before the rename), so it is kept.
  it('a failed stage keeps a <dist>.next of the current sources that another process put there', async () => {
    const dist = path.join(parentDir(), 'dist');
    stamped(dist, 'serving', 'stale');
    const raced = vi.fn<WebBuilder>(async () => {
      stamped(`${dist}.next`, 'the other stage', webSourceHash());
      throw new Error('vite build failed (exit 1)');
    });
    expect(await stageWebBuild({ distDir: dist, build: raced })).toEqual({ staged: true });
    expect(served(`${dist}.next`)).toContain('the other stage');
  });

  it('stageWebBuild and refreshWebDist hash the inputs they are given', async () => {
    const root = parentDir();
    fs.mkdirSync(path.join(root, 'web'), { recursive: true });
    fs.writeFileSync(path.join(root, 'web', 'app.tsx'), 'fixture');
    const inputs = webInputs(root);
    const dist = path.join(root, 'web', 'dist');
    expect(await stageWebBuild({ distDir: dist, inputs, build: builder('staged') })).toEqual({ staged: true });
    expect(fs.readFileSync(path.join(`${dist}.next`, '.source-hash'), 'utf8').trim()).toBe(webSourceHash(inputs));
    expect(webSourceHash(inputs)).not.toBe(webSourceHash());
    expect(await refreshWebDist({ distDir: dist, inputs, build: builder('x'), log: quiet() })).toBe('adopted-staged');
  });

  it('a failed boot build names the dependency drift when node_modules does not satisfy package.json, and only then', async () => {
    const log = quiet();
    const drifted = await ensureWebBuild({ log, distDir: path.join(parentDir(), 'dist'), build: failing(), drift: () => ({ reason: 'node_modules/vite missing' }) });
    expect(drifted.phase).toBe('failed');
    expect(drifted.error).toContain('vite build failed (exit 1)');
    expect(drifted.error).toContain('error: Unexpected token');
    expect(drifted.error).toContain('node_modules does not satisfy package.json: node_modules/vite missing; run npm install');
    expect(String(log.error.mock.calls[0][0])).toContain('node_modules/vite missing');

    const inSync = await ensureWebBuild({ log: quiet(), distDir: path.join(parentDir(), 'dist'), build: failing(), drift: () => null });
    expect(inSync.error).not.toContain('does not satisfy');
  });
});

describe('runViteBuild', () => {
  const roots: string[] = [];
  afterAll(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }); });
  const root = (viteJs?: string) => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-vitebin-'));
    roots.push(r);
    if (viteJs !== undefined) {
      fs.mkdirSync(path.join(r, 'node_modules', 'vite', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(r, 'node_modules', 'vite', 'bin', 'vite.js'), viteJs);
    }
    return r;
  };

  it('refuses with "vite is not installed" when node_modules/vite/bin/vite.js is missing', async () => {
    await expect(runViteBuild(path.join(root(), 'out'), { root: root() }))
      .rejects.toThrow('vite is not installed (node_modules/vite/bin/vite.js missing) — run npm install');
  });

  it('runs vite.js under this node, in the repo root, with the build argv and NODE_ENV=production; streams its output', async () => {
    const r = root('console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env.NODE_ENV }));');
    const out = path.join(r, 'out');
    let text = '';
    await runViteBuild(out, { root: r, onChunk: (t) => { text += t; } });
    expect(JSON.parse(text)).toEqual({
      argv: ['build', '--config', 'web/vite.config.ts', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'],
      cwd: fs.realpathSync(r),
      env: 'production',
    });
  });

  it('a non-zero exit throws naming the code, with the output tail', async () => {
    const r = root('console.error("[vite]: Rollup failed to resolve import"); process.exit(2);');
    await expect(runViteBuild(path.join(r, 'out'), { root: r }))
      .rejects.toMatchObject({ message: 'vite build failed (exit 2)', tail: expect.stringContaining('Rollup failed to resolve import') });
  });
});
