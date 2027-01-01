// Pure helpers behind Settings → Plugins (rows from GET /api/plugins, library
// entries from GET /api/plugins/library).

/** One entry of a row's `exits` (src/plugins/store.ts ExitRecord): how a backend's run ended. */
export type ExitRecord = {
  pid: number; startedAt: string; at: string; how: 'exit' | 'gone' | 'stopped';
  code: number | null; signal: string | null; stopRequested: boolean; lastAliveAt: string | null;
};

/** A row's last setup run (src/plugins/store.ts PluginSetup): the project's postClone/postPull command. */
export type PluginSetup = {
  entryId: string; hook: 'postClone' | 'postPull'; command: string; state: 'running' | 'interrupted' | 'failed' | 'ok';
  startedAt: string; finishedAt: string | null; code: number | null; tail: string | null;
};

export type PluginRow = {
  id: string; name: string; project: string; state: string; enabled?: boolean; autoStart?: boolean; version?: string;
  activeVersion?: { type: 'main' } | { type: 'worktree'; name: string }; gitHead?: string; stale?: boolean; port?: number;
  manifestSource?: { type: string; name?: string }; conventions?: { name: string; description: string; hasScaffold?: boolean }[];
  roles?: unknown[]; playbooks?: unknown[]; errors?: string[]; warnings?: string[]; crashTail?: string; hasBackend?: boolean; exits?: ExitRecord[];
  localOnly?: string[]; system?: string; setup?: PluginSetup | null;
};
export type LibraryEntry = {
  id: string; name: string; description?: string; repo: string; installed: boolean; installedAs?: string | null; updateAvailable?: boolean;
  postClone?: string; postPull?: string;
  /** The branch of `repo` that holds the info page; unset when there is none. */
  infoBranch?: string;
};
/** GET /api/plugins/library/:id/info: the page, its commit, and the image names directly under `images/`. */
export type InfoPage = { commit: string; markdown: string; images: string[] };
export type UpdateResult = {
  project: string;
  postPull?: { ran?: boolean; ok?: boolean; tail?: string };
  restarted?: { ok?: boolean; error?: string; skipped?: boolean } | null;
};

/** The installed library entries behind their origin: what Update all would update. */
export const updatableEntries = (library: LibraryEntry[] | null): LibraryEntry[] => (library || []).filter((e) => e.installed && e.updateAvailable);

export const versionLabel = (row: PluginRow) => (row.activeVersion?.type === 'worktree' ? row.activeVersion.name : 'main');

/** The meta line under a plugin's name. */
export function metaBits(row: PluginRow): string[] {
  const bits = [`project ${row.project}`];
  if (row.version) bits.push(`v${row.version}`);
  if (row.state === 'ready') {
    bits.push(`running ${versionLabel(row)}${row.gitHead ? ` @ ${row.gitHead.slice(0, 7)}` : ''}`);
    if (row.stale) bits.push('restart to use newer code');
    if (row.port) bits.push(`port ${row.port}`);
  } else if ((row.activeVersion?.type ?? 'main') === 'worktree') {
    bits.push(`version ${versionLabel(row)}`);
  }
  if (row.manifestSource?.type === 'worktree') bits.push(`found in worktree ${row.manifestSource.name}`);
  return bits;
}

/** One line for an exit record; a backend found gone says its reason is unknown, since cc could not observe it. */
export function exitSummary(e: ExitRecord): string {
  const when = new Date(e.at).toLocaleString();
  if (e.how === 'stopped') return `stopped by cc · ${when}`;
  if (e.how === 'gone') return `ended while cc wasn't watching, reason unknown · ${when}`;
  const what = e.signal ? `killed by ${e.signal}` : `exited with code ${e.code}`;
  return `${what}${e.stopRequested ? ' (stop requested)' : ''} · ${when}`;
}

export function contributions(row: PluginRow): string[] {
  const out: string[] = [];
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  if (row.conventions?.length) out.push(n(row.conventions.length, 'project convention'));
  if (row.roles?.length) out.push(n(row.roles.length, 'role'));
  if (row.playbooks?.length) out.push(n(row.playbooks.length, 'playbook'));
  return out;
}

export const isUsable = (row: PluginRow) => !['invalid', 'incompatible', 'conflict'].includes(row.state);
export const backendLocalOnly = (row: PluginRow) => (Array.isArray(row.localOnly) ? row.localOnly : []).includes('PLUGIN_BACKEND_LOCAL_ONLY');

const LOCAL_ONLY_PARTS: Record<string, string> = {
  PLUGIN_BACKEND_LOCAL_ONLY: 'its app and tools',
  PLUGIN_DIR_LOCAL_ONLY: 'its skills',
  RUN_CODE_LOCAL_ONLY: 'its run_code functions',
};
/** A row's local-only codes in words; a code without words shows as it is. */
export const localOnlyParts = (codes: string[]): string[] => codes.map((c) => LOCAL_ONLY_PARTS[c] ?? c);

/** A plugin showing a per-row Restart: running, with code moved past its started-at sha. */
export const canRestart = (row: PluginRow) =>
  isUsable(row) && !!row.enabled && !!row.hasBackend && !backendLocalOnly(row) && row.state === 'ready' && !!row.stale;
export const setupFailed = (row: PluginRow) => row.setup?.state === 'failed' || row.setup?.state === 'interrupted';
export const setupIncomplete = (row: PluginRow) => !!row.setup && row.setup.state !== 'ok';
/** An installed entry with a command setup can run. */
export const hasSetup = (entry: LibraryEntry) => entry.installed && !!(entry.postClone || entry.postPull);
/** The library entry a row was installed from: the one that recorded its setup, else another installed as this project. */
export function rowEntry(row: PluginRow, library: LibraryEntry[] | null): LibraryEntry | null {
  const own = (library || []).filter((e) => e.installedAs === row.project);
  return own.find((e) => e.id === row.setup?.entryId) ?? own[0] ?? null;
}
/** The library entry a row's setup runs from: its `rowEntry` among those with a setup command. */
export const setupEntry = (row: PluginRow, library: LibraryEntry[] | null) => rowEntry(row, (library || []).filter(hasSetup));

/** What Restart all would restart. */
export const restartableRows = (rows: PluginRow[] | null) => (rows || []).filter((r) => canRestart(r) && !setupIncomplete(r));
/** What Restart all leaves out because its setup is not complete. */
export const restartSkippedRows = (rows: PluginRow[] | null) => (rows || []).filter((r) => canRestart(r) && setupIncomplete(r));

/** The line a row shows for a setup that is not complete. */
export function setupLine(setup: PluginSetup): string | null {
  const at = (iso: string) => new Date(iso).toLocaleString();
  if (setup.state === 'failed') return `Setup failed: ${setup.command} exited with code ${setup.code} · ${at(setup.finishedAt!)}`;
  if (setup.state === 'interrupted') return `Setup did not finish: cc stopped while ${setup.command} was running · started ${at(setup.startedAt)}`;
  if (setup.state === 'running') return `Setup is running: ${setup.command} · started ${at(setup.startedAt)}`;
  return null;
}

export type SetupResult = {
  setup: { ran?: boolean; ok?: boolean; tail?: string };
  restarted?: { ids?: string[]; ok?: boolean; error?: string } | null;
};

/** A setup re-run that still needs the user's attention. */
export function setupWarning(name: string, result: SetupResult): { text: string; tail?: string } | null {
  if (!result.setup.ok) return { text: `Setup of ${name} failed`, tail: result.setup.tail };
  if (result.restarted && !result.restarted.ok) return { text: `Setup of ${name} finished, but restarting it failed: ${result.restarted.error}` };
  return null;
}

/** Where a failed install or update sends the user. */
const RUN_AGAIN = ' (run setup again under Installed)';

/** A succeeded update can still need the user's attention: a failed hook wins over a failed restart. */
export function updateWarning(name: string, result: UpdateResult): { text: string; tail?: string } | null {
  const hookFailed = !!result.postPull?.ran && !result.postPull.ok;
  if (result.restarted?.skipped) {
    return { text: `Updated ${name}, but its setup failed, so it is still running the old version${RUN_AGAIN}`, tail: hookFailed ? result.postPull?.tail : undefined };
  }
  if (hookFailed) return { text: `Updated ${name}, but its setup failed${RUN_AGAIN}`, tail: result.postPull?.tail };
  if (result.restarted && !result.restarted.ok) return { text: `Updated ${name}, but restarting it failed: ${result.restarted.error}` };
  return null;
}

/** An update puts new code under every plugin of each updated project. */
export function updateChange(results: UpdateResult[], rows: PluginRow[]) {
  const projects = new Set(results.map((r) => r.project));
  return { action: 'update' as const, ids: rows.filter((r) => projects.has(r.project)).map((r) => r.id) };
}

/** A failed postClone after a good clone is a warning, not an install failure. */
export function hookWarning(name: string, verb: string, hook?: { ran?: boolean; ok?: boolean; tail?: string }) {
  if (!hook?.ran || hook.ok) return null;
  return { text: `${verb} ${name}, but its setup failed${RUN_AGAIN}`, tail: hook.tail };
}

/** A list filter's text match over the fields it searches: case-insensitive substring of the trimmed query; an empty query matches everything. */
export function matchesQuery(fields: (string | undefined)[], q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((f) => (f ?? '').toLowerCase().includes(needle));
}

/** The Library filter's text match: name, description or id, case-insensitive; an empty query matches everything. */
export const matchesLibraryQuery = (e: LibraryEntry, q: string): boolean => matchesQuery([e.name, e.description, e.id], q);

/** The Installed filter's text match: name or id (a row has no description). */
export const matchesInstalledQuery = (r: PluginRow, q: string): boolean => matchesQuery([r.name, r.id], q);

/** The rows the Installed list renders, in list order. */
export const visibleRows = (rows: PluginRow[] | null, q: string): PluginRow[] => (rows || []).filter((r) => matchesInstalledQuery(r, q));

/** A list's status line while a filter may hide entries: names the filter only while it hides something. */
export const withShowing = (base: string, shown: number, total: number): string => (shown < total ? `${base} · showing ${shown} of ${total}` : base);

/** Show installed OFF hides only installed entries that are up to date; the entry an action runs on always stays. */
export const libraryEntryShown = (e: LibraryEntry, showInstalled: boolean, busyId: string | null): boolean =>
  !e.installed || showInstalled || !!e.updateAvailable || e.id === busyId;

export type LibraryView = { query: string; showInstalled: boolean };

/** The entries the Library list renders, in list order. */
export const visibleLibrary = (entries: LibraryEntry[] | null, v: LibraryView, busyId: string | null): LibraryEntry[] =>
  (entries || []).filter((e) => matchesLibraryQuery(e, v.query) && libraryEntryShown(e, v.showInstalled, busyId));

/** The Library status line; names the filter only while it hides something. */
export function libraryLine(entries: LibraryEntry[], shown: number): string {
  const n = entries.length;
  const base = `${n} in library · ${entries.filter((e) => e.installed).length} installed`;
  return withShowing(base, shown, n);
}

/** The Library tab's count: entries not yet installed. */
export const availableCount = (entries: LibraryEntry[]): number => entries.filter((e) => !e.installed).length;

/**
 * The image of an info page that `src` shows, or null when it is not one of the page's `images`. A
 * `<name>.light.<ext>` / `<name>.dark.<ext>` link gives the current theme's file when the page has it.
 */
export function infoImageName(src: string, images: string[], theme: 'light' | 'dark'): string | null {
  const path = /^(?:\.\/)?images\/(.+)$/.exec(src)?.[1];
  if (!path) return null;
  let name: string;
  try { name = decodeURIComponent(path); } catch { return null; }
  if (!images.includes(name)) return null;
  const themed = name.replace(/\.(?:light|dark)(\.[^.]+)$/, `.${theme}$1`);
  return images.includes(themed) ? themed : name;
}

/** Where a browser can open an entry's `repo`, or null for a local path or a scheme it cannot open. */
export const repoHref = (repo: string): string | null => (/^https?:\/\//i.test(repo) ? repo : null);
