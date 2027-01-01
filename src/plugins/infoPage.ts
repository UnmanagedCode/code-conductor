import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { orchStoreRoot } from '../projects.ts';
import { httpError } from '../httpError.ts';
import { runGitUnattended } from '../gitLive.ts';
import { errMsg } from '../../shared/basics.ts';
import type { Platform } from '../platform/index.ts';
import type { ExecResult } from '../systems/system.ts';

// A Library entry's info page: `info.md` and `images/` on a branch of the
// plugin's repo, fetched into a bare cache repo of cc's own and read out of git
// objects. Nothing is ever checked out. The branch layout, the limits' effect
// and the refusals: docs/plugins/info-pages.md.

const GIT_TIMEOUT_MS = 60_000;
const MAX_BRANCH_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 100;
// MAX_SIZE in web/src/components/markdown/guard.ts: longer text shows as raw source.
const MAX_MARKDOWN_BYTES = 256 * 1024;
const GIT_MESSAGE_CAP = 500;

const PAGE_FILE = 'info.md';
const IMAGE_DIR = 'images/';
// Raster only: an SVG opened by its URL would run its scripts as cc's origin.
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
// The type `images/<name>` is served as; none for a file the page does not serve.
const imageType = (name: string): string | undefined =>
  (name.includes('/') ? undefined : IMAGE_TYPES[path.posix.extname(name).toLowerCase()]);

// PAGE is what is shown, NEXT what the last fetch got. Only an open moves PAGE,
// so the images of a page on screen stay readable while a refresh runs.
const REF_PREFIX = 'refs/cc/';
const PAGE = `${REF_PREFIX}page`;
const NEXT = `${REF_PREFIX}next`;

// `source` is what git is handed: a URL, or a path when `local`.
export interface InfoSource { source: string; local: boolean; branch: string }
export interface InfoPage { commit: string; markdown: string; images: string[] }
export interface InfoImage { type: string; bytes: Buffer }

export interface InfoPages {
  open(src: InfoSource): Promise<InfoPage>;
  image(src: InfoSource, name: string, commit: string): Promise<InfoImage>;
  /** Deletes the cache of every page that is not in `keep`. */
  prune(keep: InfoSource[]): Promise<void>;
  /** Resolves when no background refresh is running. */
  idle(): Promise<void>;
}

const cacheRoot = () => path.join(orchStoreRoot(), 'plugins', 'info');
const cacheName = ({ source, branch }: InfoSource) =>
  `${createHash('sha256').update(`${source}\n${branch}`).digest('hex').slice(0, 32)}.git`;
const repoOf = (src: InfoSource) => path.join(cacheRoot(), cacheName(src));

const gitMessage = (r: ExecResult): string =>
  r.timedOut ? `git did not finish within ${GIT_TIMEOUT_MS / 1000} seconds`
    : ((r.stderr || r.stdout).trim() || `git exited with code ${r.code}`).slice(0, GIT_MESSAGE_CAP);

// The page's name in the log: a URL's user info can be a token.
function pageLabel({ source, local, branch }: InfoSource): string {
  if (local) return `${source} (branch '${branch}')`;
  const url = new URL(source);
  url.username = '';
  url.password = '';
  return `${url.href} (branch '${branch}')`;
}

const kib = (n: number) => `${Math.ceil(n / 1024)} KiB`;
const tooLarge = (what: string, limit: string) =>
  httpError(413, `${what}; the limit is ${limit}`, { code: 'PLUGIN_INFO_TOO_LARGE' });

export function createInfoPages({ platform }: { platform: Platform }): InfoPages {
  // Per cache repo, so gc and fetch never run in one repo at once: gc could
  // delete objects a fetch has just written.
  const opening = new Map<string, Promise<InfoPage>>();
  const refreshing = new Map<string, Promise<void>>();

  const git = (repo: string, args: string[], opts: { encoding?: 'buffer'; maxBufferBytes?: number } = {}) =>
    runGitUnattended([`--git-dir=${repo}`, ...args], cacheRoot(), { timeoutMs: GIT_TIMEOUT_MS, ...opts, platform });

  async function mustGit(repo: string, args: string[]): Promise<string> {
    const r = await git(repo, args);
    if (r.code !== 0) throw httpError(500, `git ${args[0]} failed in the info page cache: ${gitMessage(r)}`);
    return r.stdout;
  }

  async function readRefs(repo: string): Promise<{ page?: string; next?: string }> {
    const out = await mustGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)', REF_PREFIX]);
    const refs = new Map(out.split('\n').filter(Boolean).map(l => l.split(' ') as [string, string]));
    return { page: refs.get(PAGE), next: refs.get(NEXT) };
  }

  // Makes the last fetch the page shown; null when there is none. The gc drops
  // the replaced page, and everything else a bundle brought along.
  async function adopt(repo: string): Promise<string | null> {
    const { page, next } = await readRefs(repo);
    if (!next) return null;
    if (next !== page) {
      await mustGit(repo, ['update-ref', PAGE, next]);
      await mustGit(repo, ['gc', '--quiet', '--prune=now']);
    }
    return next;
  }

  async function readPage(repo: string, commit: string, branch: string): Promise<InfoPage> {
    // Bounded: a few small trees that share subtrees can list billions of files.
    const listing = await git(repo, ['ls-tree', '-r', '-l', '-z', commit], { maxBufferBytes: MAX_BRANCH_BYTES });
    const entries = listing.stdout.split('\0').filter(Boolean);
    if (listing.outputOverflowed || entries.length > MAX_FILES) {
      throw tooLarge(`branch '${branch}' holds more than ${MAX_FILES} files`, `${MAX_FILES} files`);
    }
    if (listing.code !== 0) throw httpError(500, `git ls-tree failed in the info page cache: ${gitMessage(listing)}`);
    const files = entries.map((line) => {
      const tab = line.indexOf('\t');
      const [, type, , size] = line.slice(0, tab).split(/ +/);
      return { name: line.slice(tab + 1), type, size: Number(size) };
    }).filter(f => f.type === 'blob');

    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > MAX_BRANCH_BYTES) throw tooLarge(`branch '${branch}' holds ${kib(total)}`, kib(MAX_BRANCH_BYTES));
    const page = files.find(f => f.name === PAGE_FILE);
    if (!page) {
      throw httpError(404, `branch '${branch}' has no ${PAGE_FILE} at its root`, { code: 'PLUGIN_INFO_NO_PAGE' });
    }
    if (page.size > MAX_MARKDOWN_BYTES) throw tooLarge(`${PAGE_FILE} is ${kib(page.size)}`, kib(MAX_MARKDOWN_BYTES));

    return {
      commit,
      markdown: await mustGit(repo, ['cat-file', 'blob', `${commit}:${PAGE_FILE}`]),
      images: files.filter(f => f.name.startsWith(IMAGE_DIR)).map(f => f.name.slice(IMAGE_DIR.length))
        .filter(imageType),
    };
  }

  // Fetches the branch into NEXT. `gone` is git's own answer that the repo has
  // no such branch; a fetch cannot tell that from an unreachable repo.
  async function fetchNext(repo: string, { source, local, branch }: InfoSource): Promise<{ ok: true } | { ok: false; gone: boolean; message: string }> {
    const r = await git(repo, [
      'fetch', '--quiet',
      // git ignores a depth for a bundle, and then unpacks it again on every fetch.
      ...(local ? [] : ['--depth=1']),
      // The automatic gc can outlive the fetch that started it.
      '--no-auto-gc', '--no-tags', '--no-write-fetch-head',
      '--', source, `+refs/heads/${branch}:${NEXT}`,
    ]);
    if (r.code === 0) return { ok: true };
    const gone = !r.timedOut
      && (await git(repo, ['ls-remote', '--exit-code', '--', source, `refs/heads/${branch}`])).code === 2;
    return { ok: false, gone, message: gitMessage(r) };
  }

  const removeRepo = (repo: string) => fs.rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  async function build(repo: string, src: InfoSource): Promise<InfoPage> {
    await removeRepo(repo);
    try {
      await mustGit(repo, ['init', '--quiet', '--bare', '--template=']);
      const got = await fetchNext(repo, src);
      if (!got.ok) {
        throw got.gone
          ? httpError(404, `the plugin's repo has no branch '${src.branch}'`, { code: 'PLUGIN_INFO_NO_BRANCH' })
          : httpError(502, `could not reach the plugin's repo: ${got.message}`, { code: 'PLUGIN_INFO_UNREACHABLE' });
      }
      const commit = await adopt(repo);
      if (!commit) throw httpError(500, 'the fetched info page is missing from the cache');
      return await readPage(repo, commit, src.branch);
    } catch (e) {
      await removeRepo(repo);
      throw e;
    }
  }

  async function refresh(repo: string, src: InfoSource): Promise<void> {
    try {
      const got = await fetchNext(repo, src);
      if (got.ok) return;
      // Without NEXT the next open builds afresh, and reports the missing branch.
      if (got.gone) await mustGit(repo, ['update-ref', '-d', NEXT]);
      else console.warn(`pluginLibrary: could not refresh the info page of ${pageLabel(src)}: ${got.message}`);
    } catch (e) {
      console.warn(`pluginLibrary: could not refresh the info page of ${pageLabel(src)}: ${errMsg(e)}`);
    }
  }

  function startRefresh(repo: string, src: InfoSource): void {
    refreshing.set(repo, refresh(repo, src).finally(() => { refreshing.delete(repo); }));
  }

  async function openPage(repo: string, src: InfoSource): Promise<InfoPage> {
    await fs.mkdir(cacheRoot(), { recursive: true });
    const running = refreshing.get(repo);
    if (running) {
      try {
        const { page } = await readRefs(repo);
        if (page) return await readPage(repo, page, src.branch);
      } catch { /* a damaged cache: rebuilt below, once the refresh is done */ }
      await running;
    }
    try {
      const commit = await adopt(repo);
      if (commit) {
        const page = await readPage(repo, commit, src.branch);
        startRefresh(repo, src);
        return page;
      }
    } catch { /* no cache yet, a damaged one, or a page that cannot be shown: built afresh, which reports why */ }
    return build(repo, src);
  }

  function open(src: InfoSource): Promise<InfoPage> {
    const repo = repoOf(src);
    const held = opening.get(repo);
    if (held) return held;
    const run = openPage(repo, src).finally(() => { opening.delete(repo); });
    opening.set(repo, run);
    return run;
  }

  async function image(src: InfoSource, name: string, commit: string): Promise<InfoImage> {
    const repo = repoOf(src);
    const type = imageType(name);
    const missing = () => httpError(404, `the info page has no image '${name}'`);
    if (!type) throw missing();
    // Only the shown page's commit: until its gc, a bundle's cache holds the
    // repo's other branches too.
    const shown = await git(repo, ['rev-parse', '--verify', '--quiet', PAGE]);
    if (shown.code !== 0 || shown.stdout.trim() !== commit) throw missing();
    const r = await git(repo, ['cat-file', 'blob', `${commit}:${IMAGE_DIR}${name}`], { encoding: 'buffer', maxBufferBytes: MAX_BRANCH_BYTES });
    if (r.code !== 0) throw missing();
    return { type, bytes: r.stdoutBytes! };
  }

  async function prune(keep: InfoSource[]): Promise<void> {
    const kept = new Set(keep.map(cacheName));
    const names = await fs.readdir(cacheRoot()).catch((): string[] => []);
    for (const name of names) {
      const repo = path.join(cacheRoot(), name);
      // One in use goes on a later open.
      if (kept.has(name) || opening.has(repo) || refreshing.has(repo)) continue;
      await removeRepo(repo).catch((e) => { console.warn(`pluginLibrary: could not remove ${repo}: ${errMsg(e)}`); });
    }
  }

  async function idle(): Promise<void> {
    while (refreshing.size) await Promise.all(refreshing.values());
  }

  return { open, image, prune, idle };
}
