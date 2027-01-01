import * as React from 'react';
import { DownloadIcon, InfoIcon, LoaderCircleIcon, PlayIcon, PlugIcon, PowerIcon, RefreshCwIcon, RotateCwIcon, SquareIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { NativeSelect } from '@/components/ui/native-select';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { SectionIntro, SettingsCard, Status, LogBox } from './ui';
import { ApiError } from '@shared/http';
import { json, post, errText, streamAction, capLog } from './api';
import { notifyPluginsChanged, type PluginsChange } from './pluginsSignal';
import {
  availableCount, backendLocalOnly, canRestart, contributions, exitSummary, hasSetup, hookWarning, isUsable, libraryLine, localOnlyParts, matchesLibraryQuery, metaBits, restartableRows, restartSkippedRows, rowEntry, setupEntry, setupFailed, setupLine, setupWarning, updatableEntries, updateChange, updateWarning, visibleLibrary, visibleRows, withShowing,
  type LibraryEntry, type PluginRow, type PluginSetup, type SetupResult, type UpdateResult,
} from './pluginLogic';
import { PluginDetailsDialog } from './PluginDetails';
import { createStore, useStore } from '@/state/createStore';

const STATE_VARIANT: Record<string, 'success' | 'warning' | 'destructive' | 'secondary' | 'info'> = {
  ready: 'success', starting: 'info', stopped: 'secondary', disabled: 'secondary', crashed: 'destructive', failed: 'destructive',
  invalid: 'destructive', incompatible: 'warning', conflict: 'warning',
};

type PluginAction = 'rescan' | 'enable' | 'start' | 'stop' | 'restart' | 'disable' | 'version' | 'autostart';
type Acting = { id: string | null; action: PluginAction };
const PENDING_LABEL: Record<PluginAction, string> = {
  rescan: 'Rescanning…', enable: 'Enabling…', start: 'Starting…', stop: 'Stopping…',
  restart: 'Restarting…', disable: 'Disabling…', version: 'Switching…', autostart: 'Saving…',
};

type PluginsView = { tab: 'installed' | 'library'; query: string; showInstalled: boolean; installedQuery: string };
type Line = { text: string; error?: boolean } | null;
type ProjectWorktrees = { name: string; worktrees?: { worktreeName?: string }[] };
type PluginsState = {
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

// The section's lists, status lines, output and running action live at module
// scope, not in the component: Settings remounts a section on every switch and
// on re-entry, and an action still running then must keep every other action
// locked and land its outcome in the section shown.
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

const setView = (v: Partial<PluginsView>) => pluginsStore.set((s) => ({ view: { ...s.view, ...v } }));

const appendLive = (id: string) => (text: string) => pluginsStore.set((s) => ({ live: { ...s.live, [id]: capLog(s.live[id] ?? '', text) } }));

async function act(label: string, acting: Acting, fn: () => Promise<unknown>, change?: PluginsChange) {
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

async function install(entry: LibraryEntry) {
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

async function update(entry: LibraryEntry) {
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

async function runSetup(entry: LibraryEntry) {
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

async function restartAll() {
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

type LogView = { text: string; exists: boolean } | { error: string } | null;

/** A backend's stdout+stderr file: the current run's tail, or the previous run's, fetched when asked for. */
function BackendLog({ id }: { id: string }) {
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState<LogView>(null);
  const seq = React.useRef(0);
  const load = async (file: 'current' | 'previous') => {
    const mine = ++seq.current;
    setView(null);
    let next: LogView;
    try { next = await json<{ text: string; exists: boolean }>(`/api/plugins/${id}/log${file === 'previous' ? '?file=previous' : ''}`); }
    catch (e) { next = { error: errText(e) }; }
    if (mine === seq.current) setView(next);
  };
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => { const next = !open; setOpen(next); if (next) void load('current'); else seq.current++; }}>Log</Button>
        {open && <Button size="sm" variant="outline" onClick={() => void load('previous')}>Previous run</Button>}
      </div>
      {open && view && ('error' in view
        ? <Status className="mt-1" text={view.error} tone="error" />
        : view.text ? <LogBox text={view.text} className="mt-1" /> : <div className="mt-1 text-xs text-muted-foreground">No output</div>)}
    </div>
  );
}

// The setup labels are wider than a card in the narrowest layout, so these buttons wrap.
const WRAPPING = 'h-auto min-h-8 max-w-full whitespace-normal';

/**
 * A setup that is not complete, with its output and the way to run it again. `entry` is null when the library has no command for the row,
 * or has never loaded (`libraryLoaded` false), which the status line reports.
 * `running`: this page's own re-run of the project is in progress, so the loaded `setup` may be the previous run's.
 */
function SetupNotice({ setup, entry, libraryLoaded, running, liveText, locked }: { setup: PluginSetup; entry: LibraryEntry | null; libraryLoaded: boolean; running: boolean; liveText: string; locked: boolean }) {
  const inProgress = running || setup.state === 'running';
  // Only a loaded 'running' record carries the command and start time of the run under way.
  const text = running && setup.state !== 'running' ? 'Setup is running' : setupLine(setup)!;
  return (
    <div className="mt-2 space-y-2 break-words [overflow-wrap:anywhere]" data-setup={inProgress ? 'running' : setup.state}>
      {inProgress
        ? <div className="text-xs text-muted-foreground">{text}</div>
        : <Status text={text} tone="error" />}
      {!inProgress && setup.tail && (
        <details><summary className="cursor-pointer text-xs text-destructive">Setup output</summary><LogBox text={setup.tail} className="mt-1" /></details>
      )}
      {running && <LogBox text={liveText} className="max-h-40" />}
      {(running || setup.state !== 'running') && (entry
        ? (
          <Button size="sm" className={WRAPPING} disabled={locked} onClick={() => void runSetup(entry)}>
            {running ? <><LoaderCircleIcon className="animate-spin" /> Running setup…</> : <><RotateCwIcon /> Run setup again</>}
          </Button>
        )
        : libraryLoaded && <div className="text-xs text-muted-foreground">The library no longer has a setup command for this plugin, so you can't run it here.</div>)}
    </div>
  );
}

// One column per 24rem of the Settings column; auto-fill (not auto-fit) keeps a lone card at one track's width.
const CARD_GRID = 'grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,24rem),1fr))]';

function CountChip({ n, title }: { n: number | null; title?: string }) {
  return n === null ? null : <span className="rounded-full bg-background/60 px-1.5 text-xs text-muted-foreground tabular-nums" title={title}>{n}</span>;
}

function FilterInput({ label, placeholder, value, onChange }: { label: string; placeholder: string; value: string; onChange: (v: string) => void }) {
  return <Input type="search" aria-label={label} placeholder={placeholder} className="min-w-0 flex-1 basis-48" value={value} onChange={(e) => onChange(e.target.value)} />;
}

/** A dashed notice under a list. Carries no `role="status"`: the card's `Status` is the list's status line. */
function EmptyNotice({ text, children, ...data }: { text: string; children?: React.ReactNode; [k: `data-${string}`]: string | null }) {
  return (
    <div {...data} className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed px-4 py-3 text-sm text-muted-foreground">
      <span className="min-w-0 break-words">{text}</span>
      {children}
    </div>
  );
}

/** A library entry's install, update and setup controls, as its card and its Details dialog show them. */
function LibraryActions({ entry: e, busyEntry, locked }: { entry: LibraryEntry; busyEntry: PluginsState['busyEntry']; locked: boolean }) {
  if (busyEntry?.id === e.id) return <Button size="sm" className={WRAPPING} disabled><LoaderCircleIcon className="animate-spin" /> {busyEntry.label}</Button>;
  if (!e.installed) return <Button size="sm" disabled={locked} onClick={() => void install(e)}><DownloadIcon /> Install</Button>;
  return (
    <>
      <span className="min-w-0 text-xs break-words text-muted-foreground">installed as {e.installedAs}{!e.updateAvailable && ' · up to date'}</span>
      {e.updateAvailable && <Button size="sm" disabled={locked} onClick={() => void update(e)}><RefreshCwIcon /> Update</Button>}
      {hasSetup(e) && <Button size="sm" variant="ghost" className={cn(WRAPPING, 'text-muted-foreground')} disabled={locked} onClick={() => void runSetup(e)}>Run setup again</Button>}
    </>
  );
}

/** Opens an entry's Details, from its Library card or its Installed row. Only reads, so it stays available while an action holds the guard. */
function DetailsButton({ entry, onOpen }: { entry: LibraryEntry; onOpen: (id: string, opener: HTMLElement) => void }) {
  return <Button size="sm" variant="outline" className="ml-auto" aria-label={`Details of ${entry.name}`} onClick={(e) => onOpen(entry.id, e.currentTarget)}><InfoIcon /> Details</Button>;
}

export function PluginsSection() {
  const { rows, worktrees, library, loaded, libLoaded, loadError, note, libNote, libTail, live, acting, busyEntry, view } = useStore(pluginsStore, (s) => s);
  const { updatable, progress: updatingAll, locked, run: runUpdateAll } = useUpdateAllPlugins();
  const restartable = useStore(pluginsStore, (s) => restartableRows(s.rows).length);
  const restartingAll = useStore(pluginsStore, (s) => s.restartingAll);
  const [detailsId, setDetailsId] = React.useState<string | null>(null);
  const detailsOpener = React.useRef<HTMLElement | null>(null);
  const showInstalledRef = React.useRef<HTMLButtonElement>(null);
  const installedTabRef = React.useRef<HTMLButtonElement>(null);
  const openDetails = (id: string, opener: HTMLElement) => { detailsOpener.current = opener; setDetailsId(id); };
  React.useEffect(() => { void loadPlugins(false); }, []);
  // From the whole library: an install can drop the entry out of the filtered list while its dialog is open.
  const details = library?.find((e) => e.id === detailsId) ?? null;
  // The library no longer has the entry, so its dialog closes; kept, the id would open it again once a load brings the entry back.
  if (detailsId !== null && !details) setDetailsId(null);
  const shownRows = visibleRows(rows, view.installedQuery);
  // A load error stands in for a plain count or Loading…; a loaded line that is itself an error stays beside it.
  const installedError = [loadError.rows, loadError.library].filter(Boolean).join(' · ');
  const status = note ?? (installedError && !loaded?.error ? null : loaded && !loaded.error && rows && shownRows.length < rows.length ? { text: withShowing(loaded.text, shownRows.length, rows.length) } : loaded);
  const installedEmpty = !!rows?.length && !shownRows.length;
  const shown = visibleLibrary(library, view, busyEntry?.id ?? null);
  const libStatus = libNote ?? (loadError.library && !libLoaded?.error ? null : libLoaded ?? (library ? { text: libraryLine(library, shown.length) } : null));
  // A hidden installed entry the query matches: what Show installed would add to a no-match list.
  const hiddenMatch = !view.showInstalled && (library || []).some((e) => e.installed && matchesLibraryQuery(e, view.query));
  const emptyKind = !library?.length || shown.length ? null : view.query.trim() ? 'no-match' : !view.showInstalled ? 'all-installed' : null;
  const isActing = (id: string | null, a: PluginAction) => acting?.id === id && acting.action === a;
  const label = (id: string | null, a: PluginAction, icon: React.ReactNode, idle: string) =>
    isActing(id, a) ? <><LoaderCircleIcon className="animate-spin" /> {PENDING_LABEL[a]}</> : <>{icon}{icon ? ' ' : ''}{idle}</>;

  return (
    <div className="space-y-6">
      <SectionIntro title="Plugins">
        Plugins add apps to the sidebar and tools, skills and conventions to your sessions. They have the same access as cc itself, so only install ones you trust.
      </SectionIntro>
      <Tabs value={view.tab} onValueChange={(t) => setView({ tab: t === 'library' ? 'library' : 'installed' })} data-plugins-tabs>
        <TabsList aria-label="Plugin lists" className="h-auto max-w-full flex-wrap justify-start">
          <TabsTrigger ref={installedTabRef} value="installed" className="h-8 min-w-0">Installed <CountChip n={rows ? rows.length : null} /></TabsTrigger>
          <TabsTrigger value="library" className="h-8 min-w-0">
            Library <CountChip n={library ? availableCount(library) : null} title={library ? `${availableCount(library)} not installed of ${library.length}` : undefined} />
          </TabsTrigger>
        </TabsList>
        <TabsContent value="installed">
      <SettingsCard
        title="Installed"
        action={
          <div className="flex flex-wrap justify-end gap-2">
            {(restartable > 0 || restartingAll !== null) && (
              <Button variant="outline" size="sm" disabled={locked} onClick={() => void restartAll()} title="Restart every running plugin that has newer code, one at a time">
                {restartingAll ?? `Restart all (${restartable})`}
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={locked} onClick={() => void act('Rescanning', { id: null, action: 'rescan' }, () => post('/api/plugins/rescan'))} title="Look for new or changed plugins in your projects">{label(null, 'rescan', <RefreshCwIcon />, 'Rescan')}</Button>
          </div>
        }
      >
        <Status text={status?.text} tone={status?.error ? 'error' : 'muted'} />
        <Status text={installedError} tone="error" />
        <div className="flex flex-wrap items-center gap-3" data-installed-filter>
          <FilterInput label="Filter installed" placeholder="Search name" value={view.installedQuery} onChange={(installedQuery) => setView({ installedQuery })} />
        </div>
        <div className={CARD_GRID} data-testid="plugin-list">
          {shownRows.map((row) => {
            const localOnly = Array.isArray(row.localOnly) ? row.localOnly : [];
            const contribs = contributions(row);
            const entry = setupEntry(row, library);
            const catalogEntry = rowEntry(row, library);
            // Matched by the running entry's project, not the row id (two rows can share one) nor `entry` (the run may be another entry's).
            const settingUp = !!busyEntry?.setup && !!library?.some((e) => e.id === busyEntry.id && e.installedAs === row.project);
            return (
              <div key={`${row.project}/${row.id}`} data-plugin={row.id} className="min-w-0 rounded-xl border px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <PlugIcon className="size-4 text-muted-foreground" />
                  <span className="min-w-0 font-medium break-words">{row.name}</span>
                  <Badge variant={STATE_VARIANT[row.state] ?? 'secondary'}>{row.state}</Badge>
                </div>
                <div className="mt-1 text-xs break-words [overflow-wrap:anywhere] text-muted-foreground">{metaBits(row).join(' · ')}</div>
                {contribs.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">{contribs.map((c) => <Badge key={c} variant="outline" className="max-w-full min-w-0 shrink text-left font-normal whitespace-normal [overflow-wrap:anywhere]">{c}</Badge>)}</div>
                )}
                {!!row.conventions?.length && (
                  <ul className="mt-2 space-y-0.5 text-xs">
                    {row.conventions.map((c) => (
                      <li key={c.name} className="break-words"><span className="font-medium">{c.hasScaffold ? `${c.name} · setup steps` : c.name}</span> <span className="text-muted-foreground">{c.description}</span></li>
                    ))}
                  </ul>
                )}
                {!!row.errors?.length && <Status className="mt-2" text={row.errors.join('; ')} tone="error" />}
                {!!row.warnings?.length && <Status className="mt-2" text={row.warnings.join('; ')} tone="muted" />}
                {row.hasBackend && !backendLocalOnly(row) && !!row.exits?.length && (
                  <div className="mt-1 text-xs break-words [overflow-wrap:anywhere] text-muted-foreground">Last exit: {exitSummary(row.exits[0])}</div>
                )}
                {row.crashTail && (
                  <details className="mt-2"><summary className="cursor-pointer text-xs text-destructive">Crash output</summary><LogBox text={row.crashTail} className="mt-1" /></details>
                )}
                {row.hasBackend && !backendLocalOnly(row) && isUsable(row) && <BackendLog id={row.id} />}
                {row.setup && (setupFailed(row) || row.setup.state === 'running') && (
                  <SetupNotice setup={row.setup} entry={entry} libraryLoaded={!!library} running={settingUp} liveText={settingUp ? live[busyEntry!.id] ?? '' : ''} locked={locked} />
                )}
                {(isUsable(row) || catalogEntry) && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {isUsable(row) && (!row.enabled ? (
                      <Button size="sm" disabled={locked} onClick={() => void act(`Enabling ${row.id}`, { id: row.id, action: 'enable' }, () => post(`/api/plugins/${row.id}/enable`))}>{label(row.id, 'enable', <PowerIcon />, 'Enable')}</Button>
                    ) : (
                      <>
                        {row.hasBackend && !backendLocalOnly(row) && (
                          <>
                            {row.state === 'ready' || row.state === 'starting' ? (
                              <>
                                <Button size="sm" variant="outline" disabled={locked} onClick={() => void act(`Stopping ${row.id}`, { id: row.id, action: 'stop' }, () => post(`/api/plugins/${row.id}/stop`))}>{label(row.id, 'stop', <SquareIcon />, 'Stop')}</Button>
                                {canRestart(row) && (
                                  <Button size="sm" variant="outline" disabled={locked} onClick={() => void act(`Restarting ${row.id}`, { id: row.id, action: 'restart' }, () => post(`/api/plugins/${row.id}/restart`), { action: 'restart', ids: [row.id] })}>{label(row.id, 'restart', <RotateCwIcon />, 'Restart')}</Button>
                                )}
                              </>
                            ) : (
                              <Button size="sm" variant="outline" disabled={locked} onClick={() => void act(`Starting ${row.id}`, { id: row.id, action: 'start' }, () => post(`/api/plugins/${row.id}/start`))}>{label(row.id, 'start', <PlayIcon />, 'Start')}</Button>
                            )}
                            <NativeSelect
                              size="sm"
                              aria-label={`Active version of ${row.name}`}
                              title="Run the plugin from main or from one of its worktrees"
                              disabled={locked}
                              value={row.activeVersion?.type === 'worktree' && (worktrees[row.project] || []).includes(row.activeVersion.name) ? `worktree:${row.activeVersion.name}` : 'main'}
                              onChange={(e) => {
                                const v = e.target.value;
                                const body = v === 'main' ? { type: 'main' } : { type: 'worktree', name: v.slice('worktree:'.length) };
                                void act(`Switching ${row.id} to ${v}`, { id: row.id, action: 'version' }, () => post(`/api/plugins/${row.id}/version`, body), { action: 'version', ids: [row.id] });
                              }}
                            >
                              <option value="main">main</option>
                              {(worktrees[row.project] || []).map((w) => <option key={w} value={`worktree:${w}`}>worktree {w}</option>)}
                            </NativeSelect>
                            {isActing(row.id, 'version') && (
                              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><LoaderCircleIcon className="size-3.5 animate-spin" /> {PENDING_LABEL.version}</span>
                            )}
                            <Label className="text-xs font-normal text-muted-foreground" title="Start this plugin when cc starts">
                              <Switch
                                checked={row.autoStart === true}
                                disabled={locked}
                                aria-label={`Auto-start ${row.name}`}
                                onCheckedChange={(v) => void act(`Turning auto-start ${v ? 'on' : 'off'} for ${row.id}`, { id: row.id, action: 'autostart' }, () => post(`/api/plugins/${row.id}/autostart`, { autoStart: v }))}
                              />
                              Auto-start
                            </Label>
                            {isActing(row.id, 'autostart') && (
                              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><LoaderCircleIcon className="size-3.5 animate-spin" /> {PENDING_LABEL.autostart}</span>
                            )}
                          </>
                        )}
                        <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={locked} onClick={() => void act(`Disabling ${row.id}`, { id: row.id, action: 'disable' }, () => post(`/api/plugins/${row.id}/disable`))}>{label(row.id, 'disable', null, 'Disable')}</Button>
                      </>
                    ))}
                    {catalogEntry && <DetailsButton entry={catalogEntry} onOpen={openDetails} />}
                  </div>
                )}
                {row.enabled && localOnly.length > 0 && (
                  <div className="mt-2 text-xs text-warning" title="These parts only work on the machine cc runs on" data-local-only>
                    This plugin's project is on {row.system}, so these don't work: {localOnlyParts(localOnly).join(', ')}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {installedEmpty && (
          <EmptyNotice data-installed-empty="no-match" text={`No installed plugins match "${view.installedQuery.trim()}".`}>
            <Button size="sm" variant="outline" onClick={() => setView({ installedQuery: '' })}>Clear search</Button>
          </EmptyNotice>
        )}
      </SettingsCard>
        </TabsContent>

        <TabsContent value="library">
      <SettingsCard
        title="Plugin Library"
        description="Plugins you can install. A plugin is enabled as soon as it is installed."
        action={
          <Button variant="outline" size="sm" disabled={!updatable || locked} onClick={runUpdateAll} title="Update every installed plugin that has a newer version, one at a time">
            {updatingAll ?? (updatable ? `Update all (${updatable})` : 'Update all')}
          </Button>
        }
      >
        <Status text={libStatus?.text} tone={libStatus?.error ? 'error' : 'muted'} />
        <Status text={loadError.library} tone="error" />
        <div className="flex flex-wrap items-center gap-3" data-library-filter>
          <FilterInput label="Filter library" placeholder="Search name or description" value={view.query} onChange={(query) => setView({ query })} />
          <Label className="text-xs font-normal text-muted-foreground">
            <Switch ref={showInstalledRef} checked={view.showInstalled} aria-label="Show installed" data-library-show-installed onCheckedChange={(v) => setView({ showInstalled: v })} />
            Show installed
          </Label>
        </div>
        <div className={CARD_GRID} data-testid="library-list">
          {shown.map((e) => (
            <div key={e.id} data-entry={e.id} className={cn('flex min-w-0 flex-col rounded-xl border px-4 py-3', e.installed && 'bg-muted/30')}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 font-medium break-words">{e.name}</span>
                {e.installed && <Badge variant="success">installed</Badge>}
              </div>
              {e.description && <p className="mt-1 text-sm break-words text-muted-foreground">{e.description}</p>}
              <div className="mt-1 truncate font-mono text-xs text-muted-foreground" title={e.repo}>{e.repo}</div>
              <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
                <LibraryActions entry={e} busyEntry={busyEntry} locked={locked} />
                <DetailsButton entry={e} onOpen={openDetails} />
              </div>
              <LogBox text={live[e.id] ?? ''} className="mt-2 max-h-40" />
            </div>
          ))}
        </div>
        {emptyKind && (
          <EmptyNotice
            data-library-empty={emptyKind}
            text={emptyKind === 'all-installed' ? 'Every library plugin is installed and up to date.' : `No library plugins match "${view.query.trim()}".`}
          >
            {emptyKind === 'no-match' && <Button size="sm" variant="outline" onClick={() => setView({ query: '' })}>Clear search</Button>}
            {(emptyKind === 'all-installed' || hiddenMatch) && <Button size="sm" variant="outline" onClick={() => setView({ showInstalled: true })}>Show installed</Button>}
          </EmptyNotice>
        )}
        {libTail && (
          <details open className="rounded-lg border"><summary className="cursor-pointer px-3 py-2 text-xs font-medium">Install output</summary><LogBox text={libTail} className="rounded-none" /></details>
        )}
      </SettingsCard>
        </TabsContent>
      </Tabs>
      <PluginDetailsDialog
        entry={details}
        onClose={() => setDetailsId(null)}
        // The opening button can be gone: an install takes its card out of the Library, where Show installed brings it back.
        returnFocus={() => (detailsOpener.current?.isConnected ? detailsOpener.current : showInstalledRef.current ?? installedTabRef.current)}
        actions={details && <LibraryActions entry={details} busyEntry={busyEntry} locked={locked} />}
        log={details ? live[details.id] ?? '' : ''}
        note={libNote}
        loadError={loadError.library}
      />
    </div>
  );
}
