// Settings → Plugins' data: the two lists, the actions on them, and what each action
// left to say. At module scope, not in a component: Settings remounts a section on
// every switch and on re-entry, and an action still running then must keep every
// other action locked and land its outcome in the section shown.
import { ApiError } from '@shared/http';
import { createStore, useStore } from '@/state/createStore';
import { json, post, errText, streamAction, capLog } from './api';
import { notifyPluginsChanged, type PluginsChange } from './pluginsSignal';
import { entryKey, pluginItems, rowKey, stateStatus, type PluginAction, type PluginItem } from './pluginItems';
import {
  hookWarning, restartableRows, restartSkippedRows, setupWarning, updatableEntries, updateChange, updateWarning,
  type LibraryEntry, type PluginRow, type SetupResult, type UpdateResult,
} from './pluginLogic';

/** An action in progress: a button's, the version select's, the auto-start switch's, or Rescan. */
export type RunningAction = PluginAction | 'rescan' | 'version' | 'autostart';
export const PENDING_LABEL: Record<RunningAction, string> = {
  rescan: 'Rescanning…', enable: 'Enabling…', start: 'Starting…', stop: 'Stopping…', restart: 'Restarting…', disable: 'Disabling…',
  version: 'Switching…', autostart: 'Saving…', install: 'Installing…', update: 'Updating…', setup: 'Running setup…',
};

/** What an action left to say about its plugin; `tail` is its output. */
export type Outcome = { text: string; tone: 'ok' | 'muted' | 'error'; tail?: string };
type Line = { text: string; tone: 'muted' | 'error' } | null;
type ProjectWorktrees = { name: string; worktrees?: { worktreeName?: string }[] };
export type PluginsState = {
  rows: PluginRow[] | null;
  worktrees: Record<string, string[]>;
  library: LibraryEntry[] | null;
  /** What the last load of each list that succeeded had to report. */
  notices: { rows: string | null; library: string | null };
  /** Why the last load of each list failed. Only a load sets or clears it. */
  loadError: { rows: string | null; library: string | null };
  /** The progress or result of an action on the whole list: Rescan, Restart all or Update all. */
  line: Line;
  /** Each action's result, under the item key it ran on (`PluginItem.keys`). */
  outcomes: Record<string, Outcome>;
  /** The output of an install, update or setup still running, under its item key. */
  live: Record<string, string>;
  /** The one-action-at-a-time guard; while held, every plugin control is disabled. */
  busy: boolean;
  /** The action holding the guard and the item key it runs on, null for Rescan; `what` names it ("Updating Code Share"). */
  running: { key: string | null; action: RunningAction; what: string } | null;
  updatingAll: string | null;
  restartingAll: string | null;
  /** The search text; kept for the page's lifetime. */
  query: string;
};
const PLUGINS0: PluginsState = {
  rows: null, worktrees: {}, library: null, notices: { rows: null, library: null }, loadError: { rows: null, library: null },
  line: null, outcomes: {}, live: {}, busy: false, running: null, updatingAll: null, restartingAll: null, query: '',
};

export const pluginsStore = createStore<PluginsState>(PLUGINS0);

/** Whether no load has ended yet, so nothing is known about either list. */
export const stillLoading = (s: PluginsState): boolean => !s.rows && !s.library && !s.loadError.rows && !s.loadError.library;

export const setQuery = (query: string) => pluginsStore.set({ query });

const without = <T>(record: Record<string, T>, keys: string[]) => Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));

/**
 * Takes the one-action-at-a-time guard for an action on the plugins stored under `targets`; false while another action
 * holds it. Drops what earlier actions left to say about them, and every result that is not an error.
 */
function begin(targets: string[], running: PluginsState['running'] = null): boolean {
  const state = pluginsStore.get();
  if (state.busy) return false;
  const items = pluginItems(state.rows, state.library);
  const keys = targets.flatMap((t) => items.find((i) => i.keys.includes(t))?.keys ?? [t]);
  pluginsStore.set({
    busy: true, running,
    line: state.line?.tone === 'error' ? state.line : null,
    outcomes: without(Object.fromEntries(Object.entries(state.outcomes).filter(([, o]) => o.tone === 'error')), keys),
    live: without(state.live, keys),
  });
  return true;
}
const end = () => pluginsStore.set({ busy: false, running: null, updatingAll: null, restartingAll: null });

/** Ends the live output of `key` and says `outcome` there. */
const settle = (key: string, outcome: Outcome | null) => pluginsStore.set((s) => ({
  live: without(s.live, [key]), outcomes: outcome ? { ...s.outcomes, [key]: outcome } : without(s.outcomes, [key]),
}));
/** A failure keeps the output the server sent with it, else what had streamed. */
const failure = (key: string, what: string, e: unknown): Outcome => {
  const tail = (e instanceof ApiError && e.tail) || pluginsStore.get().live[key];
  return { text: `${what} failed: ${errText(e)}`, tone: 'error', ...(tail ? { tail } : {}) };
};
const warning = ({ text, tail }: { text: string; tail?: string }): Outcome => ({ text, tone: 'error', ...(tail ? { tail } : {}) });

type Failed = { failed: string };

async function fetchRows(): Promise<{ rows: PluginRow[]; notice: string | null } | Failed> {
  try {
    const { rows, notices } = await json<{ rows: PluginRow[]; notices?: { file: string; reason: string; backup?: string }[] }>('/api/plugins');
    const notice = (notices ?? []).map((n) => `${n.file} couldn't be read (${n.reason})${n.backup ? ` and was reset, so check which plugins are on and which version they run. The old file was kept as ${n.backup}` : ''}`).join(' · ');
    return { rows, notice: notice || null };
  } catch (e) {
    return { failed: `Failed to load plugins: ${errText(e)}` };
  }
}

async function fetchLibrary(): Promise<{ library: LibraryEntry[]; notice: string | null } | Failed> {
  try {
    const { entries, skipped, notices } = await json<{ entries: LibraryEntry[]; skipped?: { dir: string; file: string | null; reason: string }[]; notices?: string[] }>('/api/plugins/library');
    const problems = [
      ...(skipped?.length ? [`Skipped ${skipped.length} item(s) in your library folders: ${skipped.map((s) => (s.file === null ? `${s.dir} (${s.reason})` : `${s.dir}/${s.file} (${s.reason})`)).join(', ')}`] : []),
      ...(notices ?? []),
    ];
    return { library: entries, notice: problems.join(' · ') || null };
  } catch (e) {
    return { failed: `Failed to load the Plugin Library: ${errText(e)}` };
  }
}

/** Loads are numbered as they start; `applied` is the newest one the store holds the answer (or the failure) of. */
let started = 0;
let applied = 0;

/**
 * Reloads both lists and what they report. Each list loads without the other, and one that fails keeps what it last
 * loaded. Of two loads that overlap the one started last decides: an older answer landing after it is dropped. Null when
 * the rows failed.
 */
export async function loadPlugins(): Promise<PluginRow[] | null> {
  const mine = ++started;
  const [plugins, projects, lib] = await Promise.all([
    fetchRows(),
    json<ProjectWorktrees[]>('/api/projects').catch((): ProjectWorktrees[] => []),
    fetchLibrary(),
  ]);
  if (mine < applied) return pluginsStore.get().rows;
  applied = mine;
  const worktrees: Record<string, string[]> = {};
  for (const p of projects) worktrees[p.name] = (p.worktrees || []).map((w) => w.worktreeName).filter((n): n is string => !!n);
  const rowsFailed = 'failed' in plugins;
  const libraryFailed = 'failed' in lib;
  pluginsStore.set((s) => ({
    ...(rowsFailed ? {} : { rows: plugins.rows, worktrees }),
    ...(libraryFailed ? {} : { library: lib.library }),
    notices: { rows: rowsFailed ? s.notices.rows : plugins.notice, library: libraryFailed ? s.notices.library : lib.notice },
    loadError: { rows: rowsFailed ? plugins.failed : null, library: libraryFailed ? lib.failed : null },
  }));
  return rowsFailed ? null : plugins.rows;
}

/**
 * Opening Settings drops the list line and the results that carry no output. While an action is running it keeps them,
 * so its progress and log stay on screen, as About's running update does.
 */
export function resetPluginNotes() {
  if (pluginsStore.get().busy) return;
  pluginsStore.set((s) => ({ line: null, outcomes: Object.fromEntries(Object.entries(s.outcomes).filter(([, o]) => o.tail)), live: {} }));
}

const appendLive = (key: string) => (text: string) => pluginsStore.set((s) => ({ live: { ...s.live, [key]: capLog(s.live[key] ?? '', text) } }));

/** Runs an action on a plugin's row, then reloads; `outcome` reads the reloaded row. */
async function actOnRow(row: PluginRow, action: RunningAction, what: string, call: () => Promise<unknown>, outcome: (fresh: PluginRow | undefined) => Outcome, change?: PluginsChange) {
  const key = rowKey(row);
  if (!begin([key], { key, action, what })) return;
  try {
    await call();
    const fresh = await loadPlugins();
    settle(key, fresh ? outcome(fresh.find((r) => rowKey(r) === key)) : { text: 'Done, but the list could not be reloaded', tone: 'muted' });
    notifyPluginsChanged(change);
  } catch (e) {
    settle(key, failure(key, what, e));
  } finally {
    end();
  }
}

const done = (text: string) => (): Outcome => ({ text, tone: 'ok' });
/** A start that the reloaded row confirms, else what the plugin is instead. */
const came = (text: string) => (fresh: PluginRow | undefined): Outcome => {
  if (!fresh || fresh.state === 'ready') return { text, tone: 'ok' };
  const now = stateStatus(fresh.state);
  return { text: `Now ${now.label}`, tone: now.kind === 'problem' ? 'error' : 'muted' };
};
const ROW_ACTIONS: Record<'enable' | 'start' | 'stop' | 'restart' | 'disable', { doing: string; outcome: (fresh: PluginRow | undefined) => Outcome }> = {
  enable: { doing: 'Enabling', outcome: done('Enabled') },
  start: { doing: 'Starting', outcome: came('Started') },
  stop: { doing: 'Stopping', outcome: done('Stopped') },
  restart: { doing: 'Restarting', outcome: came('Restarted') },
  disable: { doing: 'Disabling', outcome: done('Disabled') },
};

/** Runs what one of the plugin's buttons says. */
export function runAction(item: PluginItem, action: PluginAction): void {
  if (action === 'install') { if (item.entry) void install(item.entry); return; }
  if (action === 'update') { if (item.entry) void update(item.entry); return; }
  if (action === 'setup') { if (item.setup) void runSetup(item.setup); return; }
  const { row } = item;
  if (!row) return;
  const { doing, outcome } = ROW_ACTIONS[action];
  void actOnRow(row, action, `${doing} ${row.name}`, () => post(`/api/plugins/${row.id}/${action}`), outcome, action === 'restart' ? { action, ids: [row.id] } : undefined);
}

/** Runs the plugin from main (`worktree` null) or from one of its project's worktrees. */
export function switchVersion(row: PluginRow, worktree: string | null): void {
  const to = worktree === null ? 'main' : `worktree ${worktree}`;
  void actOnRow(row, 'version', `Switching ${row.name} to ${to}`, () => post(`/api/plugins/${row.id}/version`, worktree === null ? { type: 'main' } : { type: 'worktree', name: worktree }),
    done(`Now runs from ${to}`), { action: 'version', ids: [row.id] });
}

export function setAutoStart(row: PluginRow, on: boolean): void {
  void actOnRow(row, 'autostart', `Turning auto-start ${on ? 'on' : 'off'} for ${row.name}`, () => post(`/api/plugins/${row.id}/autostart`, { autoStart: on }), done(`Auto-start is ${on ? 'on' : 'off'}`));
}

export async function rescan() {
  const what = 'Rescanning';
  if (!begin([], { key: null, action: 'rescan', what })) return;
  pluginsStore.set({ line: { text: `${what}…`, tone: 'muted' } });
  try {
    await post('/api/plugins/rescan');
    await loadPlugins();
    pluginsStore.set({ line: null });
    notifyPluginsChanged(undefined);
  } catch (e) {
    pluginsStore.set({ line: { text: `${what} failed: ${errText(e)}`, tone: 'error' } });
  } finally {
    end();
  }
}

async function install(entry: LibraryEntry) {
  const key = entryKey(entry.id);
  const what = `Installing ${entry.name}`;
  if (!begin([key], { key, action: 'install', what })) return;
  try {
    const result = await streamAction(`/api/plugins/library/${entry.id}/install`, appendLive(key));
    await loadPlugins();
    notifyPluginsChanged(undefined);
    const w = hookWarning(entry.name, 'Installed', result?.postClone);
    settle(key, w ? warning(w) : { text: `Installed ${entry.name}`, tone: 'ok' });
  } catch (e) {
    settle(key, failure(key, what, e));
  } finally {
    end();
  }
}

/** One update's POST: its result, or the failure to show. */
async function runUpdate(entry: LibraryEntry): Promise<{ result: UpdateResult } | { error: string; outcome: Outcome }> {
  const key = entryKey(entry.id);
  try {
    return { result: await streamAction(`/api/plugins/library/${entry.id}/update`, appendLive(key)) };
  } catch (e) {
    return { error: errText(e), outcome: failure(key, `Updating ${entry.name}`, e) };
  }
}

async function update(entry: LibraryEntry) {
  const key = entryKey(entry.id);
  if (!begin([key], { key, action: 'update', what: `Updating ${entry.name}` })) return;
  try {
    const out = await runUpdate(entry);
    if ('error' in out) { settle(key, out.outcome); return; }
    const fresh = (await loadPlugins()) ?? pluginsStore.get().rows ?? [];
    notifyPluginsChanged(updateChange([out.result], fresh));
    const w = updateWarning(entry.name, out.result);
    settle(key, w ? warning(w) : { text: `Updated ${entry.name}`, tone: 'ok' });
  } finally {
    end();
  }
}

async function runSetup(entry: LibraryEntry) {
  const key = entryKey(entry.id);
  const what = `Running setup for ${entry.name}`;
  if (!begin([key], { key, action: 'setup', what })) return;
  try {
    const result: SetupResult = await streamAction(`/api/plugins/library/${entry.id}/setup`, appendLive(key));
    await loadPlugins();
    if (result.setup.ok) {
      const ids = result.restarted?.ids;
      notifyPluginsChanged(ids?.length ? { action: 'restart', ids } : undefined);
    }
    const w = setupWarning(entry.name, result);
    settle(key, w ? warning(w) : { text: `Setup of ${entry.name} finished`, tone: 'ok' });
  } catch (e) {
    settle(key, failure(key, what, e));
  } finally {
    end();
  }
}

const plugins = (n: number) => `${n} plugin${n === 1 ? '' : 's'}`;

async function updateAll() {
  const targets = updatableEntries(pluginsStore.get().library);
  if (!targets.length || !begin(targets.map((e) => entryKey(e.id)))) return;
  const results: UpdateResult[] = [];
  const problems: string[] = [];
  try {
    for (const [i, entry] of targets.entries()) {
      const key = entryKey(entry.id);
      const what = `Updating ${entry.name}`;
      pluginsStore.set({
        updatingAll: `Updating ${i + 1}/${targets.length}…`,
        running: { key, action: 'update', what },
        line: { text: `${what} (${i + 1}/${targets.length})…`, tone: 'muted' },
      });
      const out = await runUpdate(entry);
      if ('error' in out) {
        settle(key, out.outcome);
        problems.push(`${entry.name} failed: ${out.error}`);
        continue;
      }
      results.push(out.result);
      const w = updateWarning(entry.name, out.result);
      settle(key, w && warning(w));
      if (w) problems.push(w.text);
    }
    pluginsStore.set({ running: null });
    const fresh = (await loadPlugins()) ?? pluginsStore.get().rows ?? [];
    if (results.length) notifyPluginsChanged(updateChange(results, fresh));
    pluginsStore.set({
      line: { tone: problems.length ? 'error' : 'muted', text: `Updated ${results.length} of ${plugins(targets.length)}${problems.length ? ` — ${problems.join('; ')}` : ''}` },
    });
  } finally {
    end();
  }
}

export async function restartAll() {
  const targets = restartableRows(pluginsStore.get().rows);
  const skipped = restartSkippedRows(pluginsStore.get().rows).map((r) => r.id);
  if (!targets.length || !begin(targets.map(rowKey))) return;
  const restarted: string[] = [];
  const notes: string[] = [];
  try {
    for (const [i, row] of targets.entries()) {
      const key = rowKey(row);
      pluginsStore.set({
        restartingAll: `Restarting ${i + 1}/${targets.length}…`,
        running: { key, action: 'restart', what: `Restarting ${row.name}` },
        line: { text: `Restarting ${row.id} (${i + 1}/${targets.length})…`, tone: 'muted' },
      });
      try {
        await post(`/api/plugins/${row.id}/restart`);
        restarted.push(row.id);
      } catch (e) {
        settle(key, failure(key, `Restarting ${row.name}`, e));
        notes.push(`${row.id} failed: ${errText(e)}`);
      }
    }
    pluginsStore.set({ running: null });
    await loadPlugins();
    if (restarted.length) notifyPluginsChanged({ action: 'restart', ids: restarted });
    const tone = notes.length ? 'error' : 'muted';
    if (skipped.length) notes.push(`skipped, setup not complete: ${skipped.join(', ')}`);
    pluginsStore.set({ line: { tone, text: `Restarted ${restarted.length} of ${plugins(targets.length)}${notes.length ? ` — ${notes.join('; ')}` : ''}` } });
  } finally {
    end();
  }
}

/** Update all as either Settings page offers it: how many entries a run would update, its progress label while one runs, and whether any plugin action holds the guard. */
export function useUpdateAllPlugins() {
  const updatable = useStore(pluginsStore, (s) => updatableEntries(s.library).length);
  const progress = useStore(pluginsStore, (s) => s.updatingAll);
  const locked = useStore(pluginsStore, (s) => s.busy);
  return { updatable, progress, locked, run: () => void updateAll() };
}
