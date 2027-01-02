import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  projectsRoot, orchStoreRoot, pluginsRoot, validateName, resolveProjectDir,
  readProjectRecord, registerProject,
} from '../projects.ts';
import { httpError } from '../httpError.ts';
import { getProjectUpstreamStatus, runGit } from '../worktrees.ts';
import { runGitLive, runGitUnattended, fetchOriginBounded } from '../gitLive.ts';
import { hostPlatform, samePath, type Platform } from '../platform/index.ts';
import { runGroupedCommand, GROUP_OUTPUT_CAP } from '../groupedCommand.ts';
import { localSystem } from '../systems/registry.ts';
import { renameWithRetry } from '../systems/localSystem.ts';
import { pullPastGeneratedConventions } from '../conventionsCheckout.ts';
import { getPluginLibrarySettings } from '../appSettings.ts';
import { errCode, errMsg } from '../../shared/basics.ts';
import type { PluginIconName } from '../../shared/pluginIcons.ts';
import { createInfoPages, type InfoImage, type InfoPage, type InfoPages, type InfoSource } from './infoPage.ts';
import { isPluginIcon, normalizeCategory } from './manifest.ts';
import type { SetupHook, SetupRecord } from './store.ts';

// Plugin Library — a catalog of installable plugins (git repo URLs) offered
// alongside the discovered-plugins list in Settings → Plugins. An install is
// REGISTERED as an ordinary project — a plugin's row carries no kind flag and
// is shape-identical to any other. See cloneIntoPlace and installClaimed for
// the install steps.
//
// docs/plugins/rest.md → "Plugin Library" and "Local / offline catalogs" give
// the catalog layers, their precedence, the file format and how `repo`
// resolves.
//
// postClone/postPull are shell commands run in the project directory after a
// clone / pull. This is a code-execution surface: any catalog file — in the
// store library dir or in any configured `libraryDirs` directory, e.g. a
// mounted volume — can name an arbitrary shell command. It is acceptable
// because built-in entries are trusted and every catalog directory is one the
// operator put there or named in settings.json, so whoever can write to one is
// trusted with the same power a plugin's own manifest-declared `backend.start`
// already has.

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'git:', 'file:', 'catalog:']);
const CLONE_TIMEOUT_MS = 120_000;
const POST_HOOK_TIMEOUT_MS = 300_000; // longer than clone — installs pull deps (npm, browser binaries, ...)
const REF_CHECK_TIMEOUT_MS = 10_000;

// Every field but `id`/`name`/`repo` is optional in a drop-in manifest.
// `infoBranch` names the branch of `repo` that holds the entry's info page
// (./infoPage.ts). An installed plugin's own category and icon win over these.
interface LibraryEntry {
  id: string;
  name: string;
  description: string;
  repo: string;
  postClone?: string;
  postPull?: string;
  infoBranch?: string;
  category?: string;
  icon?: PluginIconName;
}

// An entry plus the catalog file it was read from — its `dir` is what a
// catalog: repo resolves against. `null` for a built-in. Internal: list()
// strips it from the wire row.
type CatalogEntry = LibraryEntry & { source: { dir: string; file: string } | null };
// As a layer gave it: these fields are not checked yet.
type RawCatalogEntry = Omit<CatalogEntry, 'infoBranch' | 'category' | 'icon'> & { infoBranch?: unknown; category?: unknown; icon?: unknown };

// `file` is null when a whole configured directory could not be read.
export interface LibrarySkip {
  dir: string;
  file: string | null;
  reason: string;
}

const DEFAULT_ENTRIES: LibraryEntry[] = [
  {
    id: 'code-share',
    name: 'Code Share',
    description: 'Share chosen projects read-only with other people, over your local network or the internet, and pull theirs.',
    repo: 'https://github.com/UnmanagedCode/code-share',
    category: 'Project',
    icon: 'share-2',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-playwright',
    name: 'Code Playwright',
    description: 'Lets agents check a web app in a real browser, with screenshots.',
    repo: 'https://github.com/UnmanagedCode/code-playwright',
    category: 'Runtime & systems',
    infoBranch: 'cc-info',
    postClone: 'bash install.sh',
    postPull: 'bash install.sh',
  },
  {
    id: 'code-hub',
    name: 'Code Hub',
    description: 'Launch, monitor, stop, and share the other webapps in your workspace — from your phone.',
    repo: 'https://github.com/UnmanagedCode/code-hub',
    category: 'Runtime & systems',
    icon: 'rocket',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-wiki',
    name: 'Code Karpathy Wiki',
    description: 'Gives each project and your conductors a wiki where agents record lasting knowledge, with a page to read them.',
    repo: 'https://github.com/UnmanagedCode/code-karpathy-wiki',
    category: 'Review & knowledge',
    icon: 'book-open',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-kanban',
    name: 'Code Kanban',
    description: 'A private task board for your conductor. Workers can add cards and notes.',
    repo: 'https://github.com/UnmanagedCode/code-kanban',
    category: 'Plan & track',
    icon: 'square-kanban',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-dialectic',
    name: 'Code Dialectic',
    description: 'Tests an idea or decision by having two agents argue for and against it, then combining the result.',
    repo: 'https://github.com/UnmanagedCode/code-dialectic',
    category: 'Agents & messages',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-mutant',
    name: 'Code Mutant',
    description: 'Checks during review that your tests catch bugs: an agent breaks the code on purpose and reports what the tests miss.',
    repo: 'https://github.com/UnmanagedCode/code-mutant',
    category: 'Review & knowledge',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-system',
    name: 'Code System',
    description: 'Work on projects in Docker containers or on SSH hosts, with nothing to install there.',
    repo: 'https://github.com/UnmanagedCode/code-system',
    category: 'Runtime & systems',
    icon: 'server',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-playbook',
    name: 'Code Playbook',
    description: 'View the playbooks conductors run under, and author your own in a structured form editor.',
    repo: 'https://github.com/UnmanagedCode/code-playbook',
    category: 'Agents & messages',
    icon: 'workflow',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-live',
    name: 'Code Live',
    description: 'Talk to your conductors by voice, through Google\'s Gemini Live.',
    repo: 'https://github.com/UnmanagedCode/code-live',
    category: 'Agents & messages',
    icon: 'audio-lines',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-review',
    name: 'Code Review',
    description: 'Review changes piece by piece together with agents, and discuss them in threads.',
    repo: 'https://github.com/UnmanagedCode/code-review',
    category: 'Review & knowledge',
    icon: 'file-diff',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-git',
    name: 'Code Git',
    description: 'A full git client for your projects, on this machine or on other systems.',
    repo: 'https://github.com/UnmanagedCode/code-git',
    category: 'Project',
    icon: 'git-branch',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-terminal',
    name: 'Code Terminal',
    description: 'In-browser terminals grouped by project, on the System each project lives on — this machine or a remote one.',
    repo: 'https://github.com/UnmanagedCode/code-terminal',
    category: 'Project',
    icon: 'square-terminal',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-browser',
    name: 'Code Browser',
    description: 'A browser that agents drive while you watch, and that you can take control of.',
    repo: 'https://github.com/UnmanagedCode/code-browser',
    category: 'Runtime & systems',
    icon: 'globe',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-artifact',
    name: 'Code Artifact',
    description: 'Lets agents publish documents, sites, files and small apps that you open from a link in cc. A published version never changes.',
    repo: 'https://github.com/UnmanagedCode/code-artifact',
    category: 'Review & knowledge',
    icon: 'cloud-upload',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-gantt',
    name: 'Code Gantt',
    description: 'Shows conductor sessions as a Gantt chart: one bar per session, grouped by project, conductor, section lead and worker, with the links between them.',
    repo: 'https://github.com/UnmanagedCode/code-gantt',
    category: 'Plan & track',
    icon: 'chart-gantt',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-skill',
    name: 'Code Skill',
    description: 'See which skills your sessions get, what each one costs and which are really used, and write your own.',
    repo: 'https://github.com/UnmanagedCode/code-skill',
    category: 'Agents & messages',
    icon: 'wand-sparkles',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-library',
    name: 'Code Library',
    description: 'Lets agents save the scripts they write, so later sessions can run them again.',
    repo: 'https://github.com/UnmanagedCode/code-library',
    category: 'Agents & messages',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-hindsight',
    name: 'Code Hindsight',
    description: 'Gives your sessions a long-term memory, using the Hindsight server in Docker on the machine cc runs on.',
    repo: 'https://github.com/UnmanagedCode/code-hindsight',
    category: 'Agents & messages',
    icon: 'brain',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-inbox',
    name: 'Code Inbox',
    description: 'Lets your conductors and agents exchange messages with other cc installs. Messages are signed, so you know who sent them.',
    repo: 'https://github.com/UnmanagedCode/code-inbox',
    category: 'Agents & messages',
    icon: 'message-square-code',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-editor',
    name: 'Code Editor',
    description: 'Browse, search and edit the files of any project or worktree, on desktop or phone.',
    repo: 'https://github.com/UnmanagedCode/code-editor',
    category: 'Project',
    icon: 'code-xml',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-gns3',
    name: 'Code GNS3',
    description: 'Virtual network labs in GNS3 that agents build and use: machines, switches and the links between them.',
    repo: 'https://github.com/UnmanagedCode/code-gns3',
    category: 'Runtime & systems',
    icon: 'network',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-protocol',
    name: 'Code Protocol',
    description: 'Define the steps a job must follow. Workers hand in proof for each step and the conductor reviews it.',
    repo: 'https://github.com/UnmanagedCode/code-protocol',
    category: 'Plan & track',
    icon: 'clipboard-check',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-vscode',
    name: 'Code VS Code',
    description: 'Opens cc conductor sessions in VS Code editor tabs, with the editor selection sent to the session as context.',
    repo: 'https://github.com/UnmanagedCode/code-vscode',
    category: 'Project',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-focus',
    name: 'Code Focus',
    description: 'Cards for what you are working on, each with a description, to-dos and its sessions.',
    repo: 'https://github.com/UnmanagedCode/code-focus',
    category: 'Plan & track',
    icon: 'target',
    infoBranch: 'cc-info',
  },
  {
    id: 'code-atlas',
    name: 'Code Atlas',
    description: 'Maps and diagrams of your code that agents draw and keep up to date.',
    repo: 'https://github.com/UnmanagedCode/code-atlas',
    category: 'Review & knowledge',
    icon: 'map',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-together',
    name: 'Code Together',
    description: 'Pair-programming with an agent on a small change: shape a spec in chat, review the worker\'s proposals in rounds, and land the result.',
    repo: 'https://github.com/UnmanagedCode/code-together',
    category: 'Review & knowledge',
    icon: 'message-square-code',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
  {
    id: 'code-surface',
    name: 'Code Surface',
    description: 'Full-screen pages where you answer, comment and approve, instead of in a conductor\'s chat. Useful ones are saved for the next job.',
    repo: 'https://github.com/UnmanagedCode/code-surface',
    category: 'Plan & track',
    icon: 'wand-sparkles',
    infoBranch: 'cc-info',
    postClone: 'npm install',
    postPull: 'npm install',
  },
];

// The plugin-host surface install()/update()/setup() read (see createPluginHost in
// registry.ts — its PluginRow type is internal, so this is the read subset).
interface PluginHostLike {
  rescan(): Promise<unknown>;
  list(): Promise<Array<{ id: string | null; project: string; state: string; enabled: boolean }>>;
  enable(id: string): Promise<unknown>;
  restart(id: string): Promise<unknown>;
  recordSetup(project: string, rec: SetupRecord | null): Promise<void>;
  setupRecord(project: string): Promise<SetupRecord | null>;
}

type HookResult = { ran: boolean; ok: boolean; code: number; tail: string };

type InstallOpts = { onChunk?: (phase: 'clone' | 'hook', text: string) => void; onValidated?: () => void };
type InstallResult = { id: string; name: string; project: string; path: string; postClone: HookResult | null };
type UpdateOpts = { onChunk?: (phase: 'pull' | 'hook' | 'restart', text: string) => void; onValidated?: () => void };
type UpdateResult = { id: string; name: string; project: string; path: string; postPull: HookResult | null; restarted: RestartOutcome | null };
type SetupOpts = { onChunk?: (phase: 'hook' | 'restart', text: string) => void; onValidated?: () => void };
type SetupResult = { id: string; name: string; project: string; path: string; hook: SetupHook; setup: HookResult; restarted: RestartOutcome | null };

// The operations that run in a project's checkout, one per project at a time:
// each one's refusal while it runs.
const RUNNING_REFUSAL = {
  install: { what: 'an install', code: 'PLUGIN_INSTALL_RUNNING' },
  update: { what: 'an update', code: 'PLUGIN_UPDATE_RUNNING' },
  setup: { what: 'a setup run', code: 'PLUGIN_SETUP_RUNNING' },
} as const;

// The command a re-run uses: the one that failed or never finished, else the
// update's, else the install's. The text is always the current entry's.
function rerunHook(entry: LibraryEntry, last: SetupRecord | null): SetupHook | null {
  if (last && (last.result === null || last.result.code !== 0) && entry[last.hook]) return last.hook;
  return entry.postPull ? 'postPull' : entry.postClone ? 'postClone' : null;
}

interface GitCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

type CloneImpl = (url: CloneUrl, destDir: string, opts: { onChunk?: (s: string) => void; platform: Platform }) => Promise<GitCommandResult>;
type PullImpl = (cwd: string, opts: { onChunk?: (s: string) => void; platform: Platform }) => Promise<GitCommandResult>;
type RunHookImpl = (command: string, cwd: string, opts: { timeoutMs?: number; onChunk?: (s: string) => void; platform: Platform }) => Promise<{ code: number; output: string }>;

// update()'s restart outcome: an attempt, or a deliberate skip (the reason is
// at the skip in update()). A skip is never a failure.
type RestartOutcome = { ids: string[]; ok: boolean; error: string | null } | { skipped: 'postPull-failed' };

// Only a RUNNING child holds stale code; a stopped backend starts lazily on
// first use and picks the pull up by itself, so update never starts one.
// Separate from restartIds so that update() can see the set before deciding
// whether to restart it.
async function resolveRunningIds(host: PluginHostLike, projectName: string): Promise<{ ids: string[] } | { error: string }> {
  try {
    const ids = (await host.list())
      .filter(r => r.project === projectName && typeof r.id === 'string' && (r.state === 'ready' || r.state === 'starting'))
      .map(r => r.id as string);
    return { ids };
  } catch (e) { return { error: errMsg(e) }; }
}

// Never throws — a restart failure is soft, exactly like a failed postPull:
// the pull already landed on disk.
async function restartIds(host: PluginHostLike, ids: string[], onChunk: (s: string) => void): Promise<RestartOutcome> {
  const done: string[] = [];
  for (const id of ids) {
    try { await host.restart(id); done.push(id); onChunk(`\n[restarted ${id}]\n`); }
    catch (e) { return { ids: done, ok: false, error: `${id}: ${errMsg(e)}` }; }
  }
  return { ids: done, ok: true, error: null };
}

function libraryDir(): string {
  return path.join(orchStoreRoot(), 'plugins', 'library');
}

// `skipped` names the drop-ins REJECTED here: a malformed file, one missing a
// required field, or a configured directory that could not be read. list() adds
// the entries whose repo or derived name is refused. A wrong-extension file is a
// deliberate ignore, not a skip, and is never listed.
//
// `notices` reports a field dropped from an entry that is otherwise kept.
async function readLibraryEntries(platform: Platform): Promise<{ entries: CatalogEntry[]; skipped: LibrarySkip[]; notices: string[] }> {
  const { libraryDirs, builtinLibrary } = getPluginLibrarySettings();
  const byId = new Map<string, RawCatalogEntry>(
    builtinLibrary ? DEFAULT_ENTRIES.map(e => [e.id, { ...e, source: null }]) : [],
  );
  const skipped: LibrarySkip[] = [];
  const storeDir = libraryDir();
  for (const dir of new Set([storeDir, ...libraryDirs])) {
    await readCatalogDir(dir, { reportUnreadable: dir !== storeDir }, byId, skipped);
  }
  const notices: string[] = [];
  const entries: CatalogEntry[] = [];
  for (const { infoBranch, category: rawCategory, icon, ...raw } of byId.values()) {
    const entry: CatalogEntry = raw;
    const drop = (field: string, value: unknown, why: string) => {
      const where = raw.source ? path.join(raw.source.dir, raw.source.file) : raw.id;
      notices.push(`${where}: ${field} ${JSON.stringify(value)} ${why}`);
    };
    if (infoBranch !== undefined) {
      if (typeof infoBranch === 'string' && await isBranchName(infoBranch, platform)) entry.infoBranch = infoBranch;
      else drop('infoBranch', infoBranch, 'is not a valid branch name, so the entry has no info page');
    }
    if (rawCategory !== undefined) {
      const category = normalizeCategory(rawCategory);
      if (category !== undefined) entry.category = category;
      else drop('category', rawCategory, 'is not a non-empty string, so the entry has no category');
    }
    if (icon !== undefined) {
      if (isPluginIcon(icon)) entry.icon = icon;
      else drop('icon', icon, 'is not a built-in icon of this cc, so the generic plug is shown');
    }
    entries.push(entry);
  }
  return { entries, skipped, notices };
}

// git's answer per name, kept for the process: it depends on the name alone.
const branchNames = new Map<string, boolean>();

async function isBranchName(value: string, platform: Platform): Promise<boolean> {
  if (value.includes('\0')) return false; // cannot be an argument
  const known = branchNames.get(value);
  if (known !== undefined) return known;
  const r = await runGitUnattended(['check-ref-format', `refs/heads/${value}`], projectsRoot(), { timeoutMs: REF_CHECK_TIMEOUT_MS, platform });
  // A git that did not answer refuses nothing: opening the page reports it.
  if (r.spawnError !== null || (r.code !== 0 && r.code !== 1)) return true;
  branchNames.set(value, r.code === 0);
  return r.code === 0;
}

async function readCatalogDir(dir: string, { reportUnreadable }: { reportUnreadable: boolean }, byId: Map<string, RawCatalogEntry>, skipped: LibrarySkip[]): Promise<void> {
  let names: string[];
  try { names = await fs.readdir(dir); }
  catch (e) {
    if (reportUnreadable) {
      // The operator NAMED this directory as a catalog — an unmounted volume
      // must not read as an empty Library with no explanation.
      console.warn(`pluginLibrary: failed to read library dir ${dir}: ${errMsg(e)}`);
      skipped.push({ dir, file: null, reason: `library dir unreadable: ${errMsg(e)}` });
    } else if (errCode(e) !== 'ENOENT') {
      // The store's own library dir stays a logged degradation: it is optional,
      // and the rest of the catalog still serves.
      console.warn(`pluginLibrary: failed to read library dir: ${errMsg(e)}`);
    }
    return;
  }
  names.sort();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let entry: unknown;
    try { entry = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (e) {
      console.warn(`pluginLibrary: skipping malformed ${file}: ${errMsg(e)}`);
      skipped.push({ dir, file: name, reason: errMsg(e) });
      continue;
    }
    const rec = (entry && typeof entry === 'object' && !Array.isArray(entry))
      ? entry as { id?: unknown; name?: unknown; description?: unknown; repo?: unknown; postClone?: unknown; postPull?: unknown; infoBranch?: unknown; category?: unknown; icon?: unknown }
      : null;
    if (!rec || typeof rec.id !== 'string' || !rec.id
      || typeof rec.name !== 'string' || !rec.name
      || typeof rec.repo !== 'string' || !rec.repo) {
      console.warn(`pluginLibrary: skipping ${file}: missing required id/name/repo`);
      skipped.push({ dir, file: name, reason: 'missing required id/name/repo' });
      continue;
    }
    byId.set(rec.id, {
      id: rec.id, name: rec.name,
      description: typeof rec.description === 'string' ? rec.description : '',
      repo: rec.repo,
      ...(typeof rec.postClone === 'string' ? { postClone: rec.postClone } : {}),
      ...(typeof rec.postPull === 'string' ? { postPull: rec.postPull } : {}),
      infoBranch: rec.infoBranch,
      category: rec.category,
      icon: rec.icon,
      source: { dir, file: name },
    });
  }
}

function deriveProjectName(repoUrl: string): string | null {
  let u: URL;
  try { u = new URL(repoUrl); } catch { return null; }
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  return last.replace(/\.(git|bundle)$/i, '');
}

// A resolved clone URL. Only resolveRepoUrl mints one, so a catalog's raw
// `repo` string cannot reach cloneRepo without passing through it.
type CloneUrl = string & { readonly __brand: 'CloneUrl' };

// THE choke point: the only producer of a CloneUrl, and where every refusal
// is raised — nothing derived from its output may fail once install/update
// have started streaming. A file: output is always built by pathToFileURL from a
// NUL-free local path, so cloneSource's fileURLToPath cannot throw. Forms and
// refusals: docs/plugins/rest.md → "`repo` resolution".
export function resolveRepoUrl(repo: string, sourceDir: string | null): CloneUrl {
  let u: URL;
  try { u = new URL(repo); }
  catch {
    const hint = path.isAbsolute(repo) ? ` — write it as ${pathToFileURL(repo).href}`
      : repo.includes(':') ? ''
      : ` — write it as catalog:${repo} (relative to the catalog file) or as an absolute file:///<path>`;
    throw httpError(400, `invalid repo URL '${repo}'${hint}`);
  }
  if (!ALLOWED_SCHEMES.has(u.protocol)) {
    throw httpError(400, `unsupported repo URL scheme '${u.protocol}' — only http(s)/git/file/catalog are allowed`);
  }
  if (u.protocol === 'catalog:') return resolveCatalogPath(repo, u, sourceDir);
  if (u.protocol !== 'file:') return repo as CloneUrl;
  if (u.host !== '') {
    throw httpError(400, `file: repo URL '${repo}' names a host '${u.host}' — only local paths are supported, written file:///<absolute path>`);
  }
  // WHATWG reads `file:foo.git` as `file:///foo.git` — the filesystem root.
  if (!/^file:\/\/\//i.test(repo)) {
    throw httpError(400, `file: repo URL '${repo}' must be written file:///<absolute path>; a path relative to the catalog file is catalog:<path>`);
  }
  // new URL() accepts escapes fileURLToPath refuses; refuse them here, as a 400.
  let p: string;
  try { p = fileURLToPath(u); }
  catch (e) {
    if (e instanceof URIError) {
      throw httpError(400, `file: repo URL '${repo}' has a malformed percent-escape — write a literal % as %25`);
    }
    if (errCode(e) === 'ERR_INVALID_FILE_URL_PATH') {
      throw httpError(400, `file: repo URL '${repo}' contains an encoded '/' (%2F) — a path segment cannot contain '/'`);
    }
    throw e;
  }
  return localPathUrl(repo, p);
}

// A NUL-free path as the file:/// URL cloneRepo will turn back into it.
function localPathUrl(repo: string, p: string): CloneUrl {
  // spawn() refuses a NUL in an argument — after streaming has started.
  if (p.includes('\0')) throw httpError(400, `repo '${repo}' contains a NUL byte (%00)`);
  return pathToFileURL(p).href as CloneUrl;
}

function resolveCatalogPath(repo: string, u: URL, sourceDir: string | null): CloneUrl {
  // `?`/`#` would silently split off the end of the path.
  if (u.search || u.hash) {
    throw httpError(400, `catalog: repo '${repo}' contains '?' or '#' — percent-encode them in the path`);
  }
  let rel: string;
  try { rel = decodeURIComponent(u.pathname); }
  catch { throw httpError(400, `catalog: repo '${repo}' has a malformed percent-escape — write a literal % as %25`); }
  if (u.host !== '' || !rel || path.isAbsolute(rel)) {
    throw httpError(400, `catalog: repo must be a relative path, e.g. catalog:repos/x.git (got '${repo}'); an absolute one is file:///<path>`);
  }
  if (sourceDir === null) {
    throw httpError(400, `repo '${repo}' is relative but its catalog entry has no source directory`);
  }
  return localPathUrl(repo, path.resolve(sourceDir, rel));
}

// The clone URL and the (validated) project name an entry installs as — both
// from the RESOLVED URL, so a catalog: repo still names its project. Throws 400.
function projectNameFor(entry: CatalogEntry): { cloneUrl: CloneUrl; name: string } {
  const cloneUrl = resolveRepoUrl(entry.repo, entry.source?.dir ?? null);
  const name = deriveProjectName(cloneUrl);
  if (!name) throw httpError(400, `could not derive a project name from repo URL '${cloneUrl}'`);
  validateName(name);
  return { cloneUrl, name };
}

// The source git is handed, and so the origin its clone records. A file: URL
// becomes its local PATH (fileURLToPath is total over a file: CloneUrl — see
// resolveRepoUrl): git detects a bundle only on a path (`git clone file:///x.bundle` fails "invalid gitfile format").
function cloneSource(url: CloneUrl): string {
  return new URL(url).protocol === 'file:' ? fileURLToPath(url) : url;
}

// `--no-local` is what stops a path clone hardlinking a directory mirror's
// object files into the install; it applies to every URL and is ignored for a
// remote one.
function cloneRepo(url: CloneUrl, destDir: string, { onChunk, platform }: { onChunk?: (s: string) => void; platform: Platform }): Promise<GitCommandResult> {
  return runGitLive(['clone', '--no-local', '--', cloneSource(url), destDir], projectsRoot(), { timeoutMs: CLONE_TIMEOUT_MS, onChunk, platform });
}

function pullRepo(cwd: string, { onChunk, platform }: { onChunk?: (s: string) => void; platform: Platform }): Promise<GitCommandResult> {
  return runGitLive(['pull', '--ff-only'], cwd, { timeoutMs: CLONE_TIMEOUT_MS, onChunk, platform });
}

// Runs a postClone/postPull command in the login shell, as manifest
// `backend.start` runs. Never rejects; src/groupedCommand.ts has the timeout's
// process-group kill.
function runHookCommand(command: string, cwd: string, { timeoutMs = POST_HOOK_TIMEOUT_MS, onChunk, platform }: { timeoutMs?: number; onChunk?: (s: string) => void; platform: Platform }): Promise<{ code: number; output: string }> {
  return runGroupedCommand({ shell: command }, {
    cwd, env: process.env, timeoutMs, cap: GROUP_OUTPUT_CAP, onChunk,
  }, platform).then(r => ({ code: r.code, output: r.output.trimEnd() }));
}

// Why the directory at the install target cannot be registered as a clone of
// `url` (with what to do about it), or null when it can. Where it has a `.git`
// of its own, a git that fails to answer throws its own error — "could not
// check" is never "not a clone".
async function keptDirRefusal(url: CloneUrl, dir: string): Promise<{ why: string; advice: string } | null> {
  const source = cloneSource(url);
  const notAClone = {
    why: `is not a clone of '${url}'`,
    advice: `To keep it, move it out of '${pluginsRoot()}'; otherwise delete it. Then install again. `
      + `If it is this plugin's checkout with another origin, run: git -C '${dir}' remote set-url origin '${source}'`,
  };
  const system = localSystem();
  if (!(await fs.lstat(dir)).isDirectory()) return notAClone;
  // Without one, git would answer for an enclosing repository.
  if (await system.lstat(path.join(dir, '.git')) === null) return notAClone;

  // `answers` are the exit codes that are git's answer; any other is a failure.
  const ask = async (args: string[], answers: number[] = [0]) => {
    const r = await runGit(system, dir, args);
    if (!answers.includes(r.code)) {
      throw httpError(500, `git ${args.join(' ')} failed in ${dir}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    }
    return { code: r.code, out: r.stdout.trim() };
  };

  // --show-toplevel is what fails where there is no work tree. The output is
  // trimmed, so a second line is a non-empty cdup.
  if ((await ask(['rev-parse', '--show-toplevel', '--show-cdup'])).out.includes('\n')) {
    // git passed over this `.git` for an enclosing repository: ask about this
    // one alone, so an unreadable `.git` reports git's own error.
    await ask(['--git-dir=.git', 'rev-parse', '--git-dir']);
    return notAClone;
  }
  if ((await ask(['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1])).code === 1) {
    // Unborn only if HEAD still names a branch; an unresolvable ref fails here.
    await ask(['symbolic-ref', '--quiet', 'HEAD']);
    return {
      why: 'is a git repository whose HEAD has no commit',
      advice: 'Commit, or switch to a branch that has commits, then install again.',
    };
  }
  // Exit 1 is an absent key.
  const origin = (await ask(['config', '--local', '--get', 'remote.origin.url'], [0, 1])).out;
  const same = new URL(url).protocol === 'file:' ? samePath(origin, source) : origin === source;
  return same ? null : notAClone;
}

// Clones into a temporary directory of its own, renames the clone to `target`
// and registers it. Every failure removes that clone and nothing else.
async function cloneIntoPlace({ clone, cloneUrl, name, target, onChunk, platform }: {
  clone: CloneImpl; cloneUrl: CloneUrl; name: string; target: string; onChunk: (s: string) => void; platform: Platform;
}): Promise<void> {
  await fs.mkdir(pluginsRoot(), { recursive: true });
  const staging = await fs.mkdtemp(path.join(pluginsRoot(), '.installing-'));
  // A child of the staging directory: mkdtemp creates mode 0700, which the
  // installed plugin must not inherit.
  const checkout = path.join(staging, name);
  try {
    const result = await clone(cloneUrl, checkout, { onChunk, platform });
    if (result.code !== 0) {
      const tail = (result.stderr || result.stdout || '').slice(-4000);
      throw httpError(502, `git clone failed for '${cloneUrl}'`, { tail });
    }
    try { await renameWithRetry(checkout, target); }
    catch (e) {
      throw httpError(500, `could not move the new clone to '${target}': ${errMsg(e)} — install again`);
    }
    // THE RECORD IS WHAT MAKES IT A PROJECT. A refused registration leaves no
    // half-installed checkout behind for a later adopt or rescan to find.
    try { await registerProject(name, { kind: 'local', path: target }); }
    catch (e) {
      await renameWithRetry(target, checkout).catch((moveErr) => {
        console.warn(`pluginLibrary: could not remove the unregistered clone at ${target}: ${errMsg(moveErr)}`);
      });
      throw e;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((e) => {
      console.warn(`pluginLibrary: could not remove ${staging}: ${errMsg(e)}`);
    });
  }
}

export function createPluginLibrary({ pluginHost = null, _cloneImpl = null, _pullImpl = null, _runHookImpl = null, _infoPages = null, platform = hostPlatform }: {
  pluginHost?: PluginHostLike | null;
  platform?: Platform;
  _cloneImpl?: CloneImpl | null;
  _pullImpl?: PullImpl | null;
  _runHookImpl?: RunHookImpl | null;
  _infoPages?: InfoPages | null;
} = {}): {
  list(): Promise<{
    entries: Array<LibraryEntry & { installed: boolean; installedAs: string | null; updateAvailable: boolean; behind: number | null }>;
    skipped: LibrarySkip[];
    notices: string[];
  }>;
  info(id: string): Promise<InfoPage>;
  infoImage(id: string, name: string, commit: string): Promise<InfoImage>;
  install(id: string, opts?: InstallOpts): Promise<InstallResult>;
  update(id: string, opts?: UpdateOpts): Promise<UpdateResult>;
  setup(id: string, opts?: SetupOpts): Promise<SetupResult>;
} {
  const clone = _cloneImpl ?? cloneRepo;
  const pull = _pullImpl ?? pullRepo;
  const runHookImpl = _runHookImpl ?? runHookCommand;
  const infoPages = _infoPages ?? createInfoPages({ platform });

  // Never throws — `command` unset means "nothing to run" (null). A failed
  // hook is reported, never masked and never fatal to its caller (see
  // install()/update() below): the clone/pull it follows already succeeded.
  async function runHook(command: string | undefined, cwd: string, onChunk: (s: string) => void): Promise<HookResult | null> {
    if (!command) return null;
    const r = await runHookImpl(command, cwd, { onChunk, platform });
    return { ran: true, ok: r.code === 0, code: r.code, tail: (r.output ?? '').slice(-4000) };
  }

  // runHook, with the start and the outcome stored for the plugin's row.
  async function runSetup(entry: LibraryEntry, hook: SetupHook, name: string, cwd: string, onChunk: (s: string) => void): Promise<HookResult | null> {
    const command = entry[hook];
    if (!command) return null;
    const rec = { entryId: entry.id, hook, command, startedAt: new Date().toISOString() };
    await pluginHost?.recordSetup(name, { ...rec, result: null });
    const out = await runHook(command, cwd, onChunk);
    if (out) await pluginHost?.recordSetup(name, { ...rec, result: { at: new Date().toISOString(), code: out.code, tail: out.tail } });
    return out;
  }

  async function list(): Promise<{
    entries: Array<LibraryEntry & { installed: boolean; installedAs: string | null; updateAvailable: boolean; behind: number | null }>;
    skipped: LibrarySkip[];
    notices: string[];
  }> {
    const { entries, skipped, notices } = await readLibraryEntries(platform);
    // A refused entry goes to `skipped` instead of being offered, and still owns
    // its id (docs/plugins/rest.md → "Plugin Library — drop-in manifest"). A
    // built-in's refusal is a bug: thrown.
    const installable: Array<{ entry: LibraryEntry; name: string }> = [];
    for (const catalogEntry of entries) {
      const { source, ...entry } = catalogEntry;
      try { installable.push({ entry, name: projectNameFor(catalogEntry).name }); }
      catch (e) {
        if (!source || (e as { statusCode?: unknown }).statusCode !== 400) throw e;
        console.warn(`pluginLibrary: skipping ${path.join(source.dir, source.file)}: ${errMsg(e)}`);
        skipped.push({ dir: source.dir, file: source.file, reason: errMsg(e) });
      }
    }
    const enriched = await Promise.all(installable.map(async ({ entry, name }) => {
      // INSTALLED MEANS REGISTERED. The checkout's location is the record's,
      // not an assumed path — a plugin project relocated by an adopt is still
      // this entry's install.
      let target: string | null = null;
      try { target = (await resolveProjectDir(name))?.path ?? null; }
      catch { target = null; }
      const installed = target !== null;
      let updateAvailable = false;
      let behind: number | null = null;
      if (target) {
        // Cached refs go stale between visits — a bounded, best-effort fetch
        // first means "update available" reflects the real remote, not
        // whatever was last fetched manually (see fetchOriginBounded in gitLive.ts).
        await fetchOriginBounded(target, platform);
        // The library clone is cc's own, never a project on a system: always local.
        const status = await getProjectUpstreamStatus(localSystem(), target);
        behind = status.behind;
        updateAvailable = typeof status.behind === 'number' && status.behind > 0;
      }
      return { ...entry, installed, installedAs: installed ? name : null, updateAvailable, behind };
    }));
    return { entries: enriched, skipped, notices };
  }

  // Project names with an operation running. By name, not entry id: two entries
  // can name one project.
  const running = new Map<string, keyof typeof RUNNING_REFUSAL>();

  async function claimed<T>(name: string, op: keyof typeof RUNNING_REFUSAL, fn: () => Promise<T>): Promise<T> {
    // No await between the check and the claim.
    const held = running.get(name);
    if (held) {
      const { what, code } = RUNNING_REFUSAL[held];
      throw httpError(409, `${what} of '${name}' is already running`, { code });
    }
    running.set(name, op);
    try { return await fn(); }
    finally { running.delete(name); }
  }

  function entryIn(entries: CatalogEntry[], id: string): CatalogEntry {
    const entry = entries.find(e => e.id === id);
    if (!entry) throw httpError(404, `unknown library plugin '${id}'`);
    return entry;
  }

  async function entryFor(id: string): Promise<CatalogEntry> {
    return entryIn((await readLibraryEntries(platform)).entries, id);
  }

  // Always the entry's own repo, never the installed checkout: "installed" is
  // matched by project name, so the checkout can be a clone of another repo.
  function infoSource(entry: CatalogEntry): InfoSource {
    if (!entry.infoBranch) throw httpError(404, `library plugin '${entry.id}' has no info page`, { code: 'PLUGIN_INFO_NONE' });
    const cloneUrl = resolveRepoUrl(entry.repo, entry.source?.dir ?? null);
    return { source: cloneSource(cloneUrl), local: new URL(cloneUrl).protocol === 'file:', branch: entry.infoBranch };
  }

  async function info(id: string): Promise<InfoPage> {
    const { entries } = await readLibraryEntries(platform);
    const src = infoSource(entryIn(entries, id));
    await infoPages.prune(entries.flatMap((e) => {
      try { return [infoSource(e)]; } catch { return []; }
    }));
    return infoPages.open(src);
  }

  async function infoImage(id: string, name: string, commit: string): Promise<InfoImage> {
    return infoPages.image(infoSource(await entryFor(id)), name, commit);
  }

  async function installedProject(name: string) {
    let resolved: Awaited<ReturnType<typeof resolveProjectDir>> = null;
    try { resolved = await resolveProjectDir(name); } catch { resolved = null; }
    if (!resolved) throw httpError(404, `'${name}' is not installed`);
    return resolved;
  }

  async function install(id: string, opts: InstallOpts = {}): Promise<InstallResult> {
    const entry = await entryFor(id);
    const { cloneUrl, name } = projectNameFor(entry);
    return claimed(name, 'install', () => installClaimed(entry, cloneUrl, name, opts));
  }

  async function installClaimed(entry: CatalogEntry, cloneUrl: CloneUrl, name: string, { onChunk, onValidated }: InstallOpts): Promise<InstallResult> {
    const target = path.join(pluginsRoot(), name);
    // THE RECORD, not a stat on `target`: a project of the same name holds the
    // name wherever its tree sits, and cloning over it would mint a second
    // identity for one project name.
    let taken = false;
    try { taken = (await readProjectRecord(name)) !== null; } catch { taken = true; }
    if (taken) throw httpError(409, `'${name}' is already installed`);

    // A directory already at the target (a deleted project keeps its tree) is
    // registered as it stands, or refused: nothing in it is ever replaced.
    const kept = await localSystem().lstat(target) !== null;
    if (kept) {
      let refusal: Awaited<ReturnType<typeof keptDirRefusal>>;
      try { refusal = await keptDirRefusal(cloneUrl, target); }
      catch (e) {
        // Prefixed: git's message can end in a command to copy.
        if (e instanceof Error) e.message = `nothing was changed in '${target}': ${e.message}`;
        throw e;
      }
      if (refusal) {
        // The origin found there is not printed: it can carry a token.
        throw httpError(409, `'${target}' already exists and ${refusal.why}; nothing was changed. ${refusal.advice}`,
          { code: 'PLUGIN_DIR_EXISTS' });
      }
    }

    // Past this point we're actually doing work (clone + hook) — the route
    // uses this as the signal to switch its response into streaming mode.
    onValidated?.();

    if (kept) {
      onChunk?.('clone', `using the existing checkout at ${target}; nothing was fetched\n`);
      await registerProject(name, { kind: 'local', path: target });
    } else {
      await cloneIntoPlace({ clone, cloneUrl, name, target, onChunk: (text) => onChunk?.('clone', text), platform });
    }

    if (pluginHost) {
      // An earlier install of this name may have left its outcome behind.
      await pluginHost.recordSetup(name, null);
      await pluginHost.rescan();
    }

    // The checkout is registered and already discoverable — a postClone failure
    // is reported, not fatal, and the checkout is NOT rolled back. Retry path:
    // docs/plugins/rest.md → "`postClone`/`postPull` execution".
    const postClone = await runSetup(entry, 'postClone', name, target, (text) => onChunk?.('hook', text));

    // A fresh install is enabled, so its conventions apply at once, whatever
    // postClone's outcome. This must stay after the hook: enable() starts a
    // dynamic-tools plugin with no cached tool set once, and that start needs the
    // dependencies postClone installs. Only a cleanly-discovered plugin is enabled;
    // an invalid or conflicting manifest is left for the user. Best-effort: a
    // failure here doesn't undo the install.
    if (pluginHost) {
      try {
        const row = (await pluginHost.list()).find(r => r.project === name && r.state === 'discovered');
        if (row?.id) await pluginHost.enable(row.id);
      } catch (e) {
        onChunk?.('hook', `\n[auto-enable skipped: ${errMsg(e)}]\n`);
      }
    }
    return { id: entry.id, name, project: name, path: target, postClone };
  }

  async function update(id: string, opts: UpdateOpts = {}): Promise<UpdateResult> {
    const entry = await entryFor(id);
    const { name } = projectNameFor(entry);
    return claimed(name, 'update', () => updateClaimed(entry, name, opts));
  }

  async function updateClaimed(entry: CatalogEntry, name: string, { onChunk, onValidated }: UpdateOpts): Promise<UpdateResult> {
    const resolved = await installedProject(name);
    const target = resolved.path;

    // Past this point we're actually doing work (pull + hook) — the route
    // uses this as the signal to switch its response into streaming mode.
    onValidated?.();

    // Pulls past cc's own regenerated convention files (src/conventionsCheckout.ts).
    // A failed ff-only pull mutates nothing: surface the tail, don't attempt a
    // merge. The rescan runs before the regeneration so a plugin selecting its own
    // fragments composes them from the pulled text.
    await pullPastGeneratedConventions({
      system: resolved.system, dir: target, project: name,
      note: (text) => onChunk?.('pull', text),
      run: async () => {
        const pullResult = await pull(target, { onChunk: (text) => onChunk?.('pull', text), platform });
        if (pullResult.code !== 0) {
          const tail = (pullResult.stderr || pullResult.stdout || '').slice(-4000);
          throw httpError(502, `git pull failed for '${name}'`, { tail });
        }
        // A pulled manifest/version bump should surface immediately, same as install().
        if (pluginHost) await pluginHost.rescan();
      },
    });

    const postPull = await runSetup(entry, 'postPull', name, target, (text) => onChunk?.('hook', text));
    // Resolve the eligible-to-restart set FIRST, before looking at postPull —
    // "nothing was running" must report the same `null` regardless of postPull,
    // and a skip claim ("your backend was left on the old code") is only true
    // when a backend was actually found running.
    let restarted: RestartOutcome | null = null;
    if (pluginHost) {
      const running = await resolveRunningIds(pluginHost, name);
      if ('error' in running) {
        restarted = { ids: [], ok: false, error: running.error };
      } else if (running.ids.length === 0) {
        restarted = null;
      } else if (postPull && !postPull.ok) {
        // A postPull that ran and failed leaves the checkout half-built
        // (broken deps, an incomplete migration) — restarting into that
        // trades a healthy child serving old code for one that crash-loops
        // serving no code at all.
        restarted = { skipped: 'postPull-failed' };
        onChunk?.('restart', '\n[skipped restart: post-update command failed]\n');
      } else {
        restarted = await restartIds(pluginHost, running.ids, (t) => onChunk?.('restart', t));
      }
    }
    return { id: entry.id, name, project: name, path: target, postPull, restarted };
  }

  // Runs setup again in the installed checkout: no pull, no rescan.
  async function setup(id: string, opts: SetupOpts = {}): Promise<SetupResult> {
    const entry = await entryFor(id);
    const { name } = projectNameFor(entry);
    return claimed(name, 'setup', () => setupClaimed(entry, name, opts));
  }

  async function setupClaimed(entry: CatalogEntry, name: string, { onChunk, onValidated }: SetupOpts): Promise<SetupResult> {
    const target = (await installedProject(name)).path;
    const hook = rerunHook(entry, await pluginHost?.setupRecord(name) ?? null);
    const noCommand = () => httpError(409, `library plugin '${entry.id}' has no setup command`, { code: 'PLUGIN_SETUP_NO_COMMAND' });
    if (!hook) throw noCommand();
    onValidated?.();
    const out = await runSetup(entry, hook, name, target, (text) => onChunk?.('hook', text));
    if (!out) throw noCommand();

    let restarted: RestartOutcome | null = null;
    // A failed run leaves the backend alone, as update() does.
    if (pluginHost && out.ok) {
      const found = await resolveRunningIds(pluginHost, name);
      if ('error' in found) restarted = { ids: [], ok: false, error: found.error };
      else if (found.ids.length) restarted = await restartIds(pluginHost, found.ids, (t) => onChunk?.('restart', t));
      else {
        // enable() starts a dynamic-tools plugin with no cached tool set once
        // (the start its failed setup cost it) and nothing otherwise, and it
        // clears a `failed` state, so lazy start works again.
        try {
          const row = (await pluginHost.list()).find(r => r.project === name && r.enabled
            && (r.state === 'stopped' || r.state === 'crashed' || r.state === 'failed'));
          if (row?.id) await pluginHost.enable(row.id);
        } catch (e) {
          onChunk?.('hook', `\n[re-enable skipped: ${errMsg(e)}]\n`);
        }
      }
    }
    return { id: entry.id, name, project: name, path: target, hook, setup: out, restarted };
  }

  return { list, info, infoImage, install, update, setup };
}
