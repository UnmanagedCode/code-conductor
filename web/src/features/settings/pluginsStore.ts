// Settings → Plugins' data: the two lists, the actions on them, and what each action
// left to say. At module scope, not in a component: Settings remounts a section on
// every switch and on re-entry, and an action still running then must keep every
// other action locked and land its outcome in the section shown.
import { ApiError } from '@shared/http';
import { createStore, useStore } from '@/state/createStore';
import { json, post, errText, streamAction, capLog } from './api';
import { notifyPluginsChanged, type PluginsChange } from './pluginsSignal';
import {
  hookWarning, restartableRows, restartSkippedRows, setupWarning, updatableEntries, updateChange, updateWarning,
  type LibraryEntry, type PluginRow, type SetupResult, type UpdateResult,
} from './pluginLogic';

export type PluginAction = 'rescan' | 'enable' | 'start' | 'stop' | 'restart' | 'disable' | 'version' | 'autostart';
type Acting = { id: string | null; action: PluginAction };
export const PENDING_LABEL: Record<PluginAction, string> = {
  rescan: 'Rescanning…', enable: 'Enabling…', start: 'Starting…', stop: 'Stopping…',
  restart: 'Restarting…', disable: 'Disabling…', version: 'Switching…', autostart: 'Saving…',
};

type PluginsView = { tab: 'installed' | 'library'; query: string; showInstalled: boolean; installedQuery: string };
type Line = { text: string; error?: boolean } | null;
type ProjectWorktrees = { name: string; worktrees?: { worktreeName?: string }[] };
export type PluginsState = {
  rows: PluginRow[] | null;
  worktrees: Record<string, string[]>;
  library: LibraryEntry[] | null;
  /** Each status line as the last load of its list that succeeded left it. */
  loaded: Line;
  libLoaded: Line;
  /** Why the last load of each list failed. Only a load sets or clears it; it shows beside an action's note and in place of a plain load line. */
  loadError: { rows: string | null; library: string | null };
  /** An action's progress, warning or refusal; shown over the loaded line until the next reload that resets. */
  note: Line;
  libNote: Line;
  libTail: string;
  live: Record<string, string>;
  /** The one-action-at-a-time guard; while held, every plugin control is disabled. */
  busy: boolean;
  /** The control whose action holds the guard: a plugin row's (`id`) or Rescan (`id: null`). */
  acting: Acting | null;
  /** The library entry whose install, update or setup run holds the guard. */
  busyEntry: { id: string; label: string; setup?: boolean } | null;
  updatingAll: string | null;
  restartingAll: string | null;
  /** The selected tab, the Library filter and the Installed filter; kept for the page's lifetime, never touched by a load or a reset. */
  view: PluginsView;
};
const PLUGINS0: PluginsState = {
  rows: null, worktrees: {}, library: null, loaded: { text: 'Loading…' }, libLoaded: { text: 'Loading…' }, loadError: { rows: null, library: null },
  note: null, libNote: null, libTail: '', live: {}, busy: false, acting: null, busyEntry: null, updatingAll: null, restartingAll: null,
  view: { tab: 'installed', query: '', showInstalled: false, installedQuery: '' },
};

export const pluginsStore = createStore<PluginsState>(PLUGINS0);

/** Takes the one-action-at-a-time guard; false while another action holds it. */
function claim(): boolean {
  if (pluginsStore.get().busy) return false;
  pluginsStore.set({ busy: true });
  return true;
}

type Failed = { failed: string };

async function fetchRows(): Promise<{ rows: PluginRow[]; loaded: Line } | Failed> {
  try {
    const { rows, notices } = await json<{ rows: PluginRow[]; notices?: { file: string; reason: string; backup?: string }[] }>('/api/plugins');
    const loaded: Line = notices?.length
      ? { error: true, text: notices.map((n) => `${n.file} couldn't be read (${n.reason})${n.backup ? ` and was reset, so check which plugins are on and which version they run. The old file was kept as ${n.backup}` : ''}`).join(' · ') }
      : { text: rows.length ? `${rows.length} plugin${rows.length === 1 ? '' : 's'}` : 'No plugins found. Install one from the Library tab.' };
    return { rows, loaded };
  } catch (e) {
    return { failed: `Failed to load plugins: ${errText(e)}` };
  }
}

async function fetchLibrary(): Promise<{ library: LibraryEntry[]; libLoaded: Line } | Failed> {
  try {
    const { entries, skipped, notices } = await json<{ entries: LibraryEntry[]; skipped?: { dir: string; file: string | null; reason: string }[]; notices?: string[] }>('/api/plugins/library');
    const problems = [
      ...(skipped?.length ? [`Skipped ${skipped.length} item(s) in your library folders: ${skipped.map((s) => (s.file === null ? `${s.dir} (${s.reason})` : `${s.dir}/${s.file} (${s.reason})`)).join(', ')}`] : []),
      ...(notices ?? []),
    ];
    const libLoaded: Line = problems.length
      ? { error: true, text: problems.join(' · ') }
      : entries.length ? null : { text: 'No library entries.' };
    return { library: entries, libLoaded };
  } catch (e) {
    return { failed: `Failed to load the Plugin Library: ${errText(e)}` };
  }
}

/** Loads are numbered as they start; `applied` is the newest one the store holds the answer (or the failure) of. */
let started = 0;
let applied = 0;

/**
 * Reloads both lists and the load-owned status lines. `reset` also drops both
 * action notes and every live log; a remount's load keeps them. Each list loads
 * without the other, and one that fails keeps what it last loaded. Of two loads
 * that overlap the one started last decides: an older answer landing after it is
 * dropped. Null when the rows failed.
 */
export async function loadPlugins(reset: boolean): Promise<PluginRow[] | null> {
  const mine = ++started;
  const [plugins, projects, lib] = await Promise.all([
    fetchRows(),
    json<ProjectWorktrees[]>('/api/projects').catch((): ProjectWorktrees[] => []),
    fetchLibrary(),
  ]);
  const notes = reset ? { note: null, libNote: null, live: {} } : {};
  if (mine < applied) {
    pluginsStore.set(notes);
    return pluginsStore.get().rows;
  }
  applied = mine;
  const worktrees: Record<string, string[]> = {};
  for (const p of projects) worktrees[p.name] = (p.worktrees || []).map((w) => w.worktreeName).filter((n): n is string => !!n);
  const rowsFailed = 'failed' in plugins;
  const libraryFailed = 'failed' in lib;
  pluginsStore.set({
    ...(rowsFailed ? {} : { ...plugins, worktrees }),
    ...(libraryFailed ? {} : lib),
    loadError: { rows: rowsFailed ? plugins.failed : null, library: libraryFailed ? lib.failed : null },
    ...notes,
  });
  return rowsFailed ? null : plugins.rows;
}

/** For an action that can be started from either tab: its progress and outcome go on both lines. */
const showOnBoth = (line: Line) => pluginsStore.set({ note: line, libNote: line });

/**
 * Opening Settings drops the action notes and live logs. While an action is
 * running it keeps them, so its progress line and log stay on screen, as About's
 * running update does.
 */
export function resetPluginNotes() {
  if (!pluginsStore.get().busy) pluginsStore.set({ note: null, libNote: null, live: {} });
}

export const setView = (v: Partial<PluginsView>) => pluginsStore.set((s) => ({ view: { ...s.view, ...v } }));

const appendLive = (id: string) => (text: string) => pluginsStore.set((s) => ({ live: { ...s.live, [id]: capLog(s.live[id] ?? '', text) } }));

export async function act(label: string, acting: Acting, fn: () => Promise<unknown>, change?: PluginsChange) {
  if (!claim()) return;
  pluginsStore.set({ note: { text: `${label}…` }, acting });
  try {
    await fn();
    await loadPlugins(true);
    // A failed reload leaves its own message on the line, never the progress note.
    pluginsStore.set({ note: null });
    notifyPluginsChanged(change);
  } catch (e) {
    pluginsStore.set({ note: { error: true, text: `${label} failed: ${errText(e)}` } });
  } finally {
    pluginsStore.set({ busy: false, acting: null });
  }
}

export async function install(entry: LibraryEntry) {
  if (!claim()) return;
  pluginsStore.set({ busyEntry: { id: entry.id, label: 'Installing…' }, libNote: { text: `Installing ${entry.name}…` }, libTail: '' });
  try {
    const result = await streamAction(`/api/plugins/library/${entry.id}/install`, appendLive(entry.id));
    await loadPlugins(true);
    notifyPluginsChanged(undefined);
    const w = hookWarning(entry.name, 'Installed', result?.postClone);
    pluginsStore.set(w ? { libNote: { error: true, text: w.text }, libTail: w.tail ?? '' } : { libNote: { text: `Installed ${entry.name}; it is now under Installed` } });
  } catch (e) {
    const tail = e instanceof ApiError ? e.tail : undefined;
    pluginsStore.set({ libNote: { error: true, text: `Installing ${entry.name} failed: ${errText(e)}` }, ...(tail ? { libTail: tail } : {}) });
  } finally {
    pluginsStore.set({ busyEntry: null, busy: false });
  }
}

async function runUpdate(entry: LibraryEntry): Promise<{ ok: true; result: UpdateResult } | { ok: false; error: string; tail?: string }> {
  try {
    return { ok: true, result: await streamAction(`/api/plugins/library/${entry.id}/update`, appendLive(entry.id)) };
  } catch (e) {
    return { ok: false, error: errText(e), tail: e instanceof ApiError ? e.tail : undefined };
  }
}

export async function update(entry: LibraryEntry) {
  if (!claim()) return;
  pluginsStore.set({ busyEntry: { id: entry.id, label: 'Updating…' }, libTail: '' });
  showOnBoth({ text: `Updating ${entry.name}…` });
  try {
    const out = await runUpdate(entry);
    if (out.ok) {
      const fresh = (await loadPlugins(true)) ?? pluginsStore.get().rows ?? [];
      notifyPluginsChanged(updateChange([out.result], fresh));
      const w = updateWarning(entry.name, out.result);
      // The reloaded entry shows a clean update; when the library did not reload, the line has to.
      showOnBoth(w ? { error: true, text: w.text } : pluginsStore.get().loadError.library ? { text: `Updated ${entry.name}` } : null);
      if (w) pluginsStore.set({ libTail: w.tail ?? '' });
    } else {
      showOnBoth({ error: true, text: `Updating ${entry.name} failed: ${out.error}` });
      if (out.tail) pluginsStore.set({ libTail: out.tail });
    }
  } finally {
    pluginsStore.set({ busyEntry: null, busy: false });
  }
}

export async function runSetup(entry: LibraryEntry) {
  if (!claim()) return;
  pluginsStore.set((s) => ({ busyEntry: { id: entry.id, label: 'Running setup…', setup: true }, live: { ...s.live, [entry.id]: '' }, libTail: '' }));
  showOnBoth({ text: `Running setup for ${entry.name}…` });
  try {
    const result: SetupResult = await streamAction(`/api/plugins/library/${entry.id}/setup`, appendLive(entry.id));
    await loadPlugins(true);
    if (result.setup.ok) {
      const ids = result.restarted?.ids;
      notifyPluginsChanged(ids?.length ? { action: 'restart', ids } : undefined);
    }
    const w = setupWarning(entry.name, result);
    showOnBoth(w ? { error: true, text: w.text } : { text: `Setup of ${entry.name} finished` });
    if (w?.tail) pluginsStore.set({ libTail: w.tail });
  } catch (e) {
    const tail = e instanceof ApiError ? e.tail : undefined;
    showOnBoth({ error: true, text: `Running setup for ${entry.name} failed: ${errText(e)}` });
    if (tail) pluginsStore.set({ libTail: tail });
  } finally {
    pluginsStore.set({ busyEntry: null, busy: false });
  }
}

async function updateAll() {
  const targets = updatableEntries(pluginsStore.get().library);
  if (!targets.length || !claim()) return;
  pluginsStore.set({ libTail: '' });
  const outcomes: ({ name: string } & Awaited<ReturnType<typeof runUpdate>>)[] = [];
  try {
    for (const [i, entry] of targets.entries()) {
      pluginsStore.set({
        updatingAll: `Updating ${i + 1}/${targets.length}…`,
        busyEntry: { id: entry.id, label: 'Updating…' },
        libNote: { text: `Updating ${entry.name} (${i + 1}/${targets.length})…` },
      });
      outcomes.push({ name: entry.name, ...(await runUpdate(entry)) });
    }
    pluginsStore.set({ busyEntry: null });
    const fresh = (await loadPlugins(true)) ?? pluginsStore.get().rows ?? [];
    const ok = outcomes.filter((o): o is { name: string; ok: true; result: UpdateResult } => o.ok);
    if (ok.length) notifyPluginsChanged(updateChange(ok.map((o) => o.result), fresh));
    const problems: { name: string; text: string; tail?: string }[] = [];
    for (const o of outcomes) {
      if (!o.ok) problems.push({ name: o.name, text: `${o.name} failed: ${o.error}`, tail: o.tail });
      else {
        const w = updateWarning(o.name, o.result);
        if (w) problems.push({ name: o.name, ...w });
      }
    }
    const tails = problems.filter((p) => p.tail);
    pluginsStore.set({
      libNote: {
        error: problems.length > 0,
        text: `Updated ${ok.length} of ${targets.length} plugin${targets.length === 1 ? '' : 's'}${problems.length ? ` — ${problems.map((p) => p.text).join('; ')}` : ''}`,
      },
      ...(tails.length ? { libTail: tails.map((p) => `── ${p.name} ──\n${p.tail}`).join('\n\n') } : {}),
    });
  } finally {
    pluginsStore.set({ updatingAll: null, busyEntry: null, busy: false });
  }
}

export async function restartAll() {
  const targets = restartableRows(pluginsStore.get().rows);
  const skipped = restartSkippedRows(pluginsStore.get().rows).map((r) => r.id);
  if (!targets.length || !claim()) return;
  const outcomes: { id: string; error?: string }[] = [];
  try {
    for (const [i, row] of targets.entries()) {
      pluginsStore.set({
        restartingAll: `Restarting ${i + 1}/${targets.length}…`,
        acting: { id: row.id, action: 'restart' },
        note: { text: `Restarting ${row.id} (${i + 1}/${targets.length})…` },
      });
      try {
        await post(`/api/plugins/${row.id}/restart`);
        outcomes.push({ id: row.id });
      } catch (e) {
        outcomes.push({ id: row.id, error: errText(e) });
      }
    }
    pluginsStore.set({ acting: null });
    await loadPlugins(true);
    const okIds = outcomes.filter((o) => !o.error).map((o) => o.id);
    if (okIds.length) notifyPluginsChanged({ action: 'restart', ids: okIds });
    const failures = outcomes.filter((o) => o.error);
    const notes = failures.map((f) => `${f.id} failed: ${f.error}`);
    if (skipped.length) notes.push(`skipped, setup not complete: ${skipped.join(', ')}`);
    const text = `Restarted ${okIds.length} of ${targets.length} plugin${targets.length === 1 ? '' : 's'}${notes.length ? ` — ${notes.join('; ')}` : ''}`;
    pluginsStore.set({ note: { text, error: failures.length > 0 } });
  } finally {
    pluginsStore.set({ restartingAll: null, acting: null, busy: false });
  }
}

/** Update all as either Settings page offers it: how many entries a run would update, its progress label while one runs, and whether any plugin action holds the guard. */
export function useUpdateAllPlugins() {
  const updatable = useStore(pluginsStore, (s) => updatableEntries(s.library).length);
  const progress = useStore(pluginsStore, (s) => s.updatingAll);
  const locked = useStore(pluginsStore, (s) => s.busy);
  return { updatable, progress, locked, run: () => void updateAll() };
}
