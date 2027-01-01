// What Settings → Plugins lists: the installed plugins and the library's entries as one list, and what each item's status,
// group, actions and address are.
import { compareNames, groupByCategory } from '@/features/views/categoryGroups';
import { backendLocalOnly, canRestart, isUsable, matchesQuery, rowEntry, setupEntry, setupFailed, setupIncomplete, type LibraryEntry, type PluginRow } from './pluginLogic';

/** What a plugin's buttons do. */
export type PluginAction = 'install' | 'update' | 'setup' | 'enable' | 'start' | 'stop' | 'restart' | 'disable';

/** One plugin: its row, its library entry, or both. */
export type PluginItem = {
  key: string;
  /** The same before and after an install, which changes `key`. */
  ident: string;
  /** Every key an action on this plugin is stored under. */
  keys: string[];
  name: string;
  id: string | null;
  row: PluginRow | null;
  entry: LibraryEntry | null;
  /** The entry a setup run goes through; null when there is none to run. */
  setup: LibraryEntry | null;
  /** This row stands for its project: the library's entry, Update and setup are its. */
  owner: boolean;
  entryIds: string[];
  icon: string | null;
  category: string | null;
  /** The plugins could not be loaded, so an entry without a row says nothing about the plugin. */
  rowsUnknown: boolean;
};

export const rowKey = (row: PluginRow): string => `row:${row.project}/${row.id ?? ''}`;
export const entryKey = (id: string): string => `entry:${id}`;

/** One item per row, and one per library entry no row came from. `rows` is null when they never loaded. */
export function pluginItems(rows: PluginRow[] | null, library: LibraryEntry[] | null): PluginItem[] {
  // A project can have a second row: a registry record whose plugin is gone.
  const owners = new Map<string, PluginRow>();
  for (const r of rows ?? []) {
    const owner = owners.get(r.project);
    if (!owner || (!isUsable(owner) && isUsable(r))) owners.set(r.project, r);
  }
  const installed = (rows ?? []).map((row): PluginItem => {
    const owner = owners.get(row.project) === row;
    const own = owner ? (library ?? []).filter((e) => e.installedAs === row.project) : [];
    const entry = rowEntry(row, own);
    const key = rowKey(row);
    return {
      key, ident: entry ? entryKey(entry.id) : key, keys: [key, ...own.map((e) => entryKey(e.id))],
      name: row.name, id: row.id, row, entry, setup: setupEntry(row, own), owner, entryIds: own.map((e) => e.id),
      icon: row.icon ?? entry?.icon ?? null, category: row.category ?? entry?.category ?? null, rowsUnknown: false,
    };
  });
  const rest = (library ?? []).filter((e) => !(e.installedAs && owners.has(e.installedAs))).map((entry): PluginItem => {
    const key = entryKey(entry.id);
    return {
      key, ident: key, keys: [key], name: entry.name, id: entry.id, row: null, entry,
      setup: entry.installed && (entry.postClone || entry.postPull) ? entry : null, owner: true, entryIds: [entry.id],
      icon: entry.icon ?? null, category: entry.category ?? null, rowsUnknown: rows === null,
    };
  });
  return [...installed, ...rest];
}

export const isInstalled = (item: PluginItem): boolean => !!item.row || !!item.entry?.installed;

export type StatusKind = 'running' | 'starting' | 'stopped' | 'on' | 'disabled' | 'new' | 'absent' | 'problem' | 'setup' | 'restart' | 'update';
export type PluginStatus = { kind: StatusKind; label: string; tone: 'success' | 'info' | 'muted' | 'warning' | 'destructive' };

const STATES: Record<string, PluginStatus> = {
  ready: { kind: 'running', label: 'running', tone: 'success' },
  starting: { kind: 'starting', label: 'starting', tone: 'info' },
  stopped: { kind: 'stopped', label: 'stopped', tone: 'muted' },
  enabled: { kind: 'on', label: 'on', tone: 'success' },
  disabled: { kind: 'disabled', label: 'disabled', tone: 'muted' },
  discovered: { kind: 'new', label: 'new', tone: 'info' },
};
const WARNING_STATES = ['incompatible', 'conflict'];
/** A row's state in words; a state not known here is a problem under its own name. */
export const stateStatus = (state: string): PluginStatus =>
  STATES[state] ?? { kind: 'problem', label: state, tone: WARNING_STATES.includes(state) ? 'warning' : 'destructive' };

/** Everything the plugin needs the user for, most pressing first; empty when it needs nothing. */
export function attention({ row, entry, rowsUnknown }: PluginItem): PluginStatus[] {
  const out: PluginStatus[] = [];
  if (row && stateStatus(row.state).kind === 'problem') out.push(stateStatus(row.state));
  if (!row && entry?.installed) out.push({ kind: 'problem', label: rowsUnknown ? 'state unknown' : 'no plugin found', tone: 'warning' });
  if (row && setupIncomplete(row)) out.push({ kind: 'setup', label: `setup ${row.setup!.state}`, tone: setupFailed(row) ? 'destructive' : 'info' });
  if (row && canRestart(row)) out.push({ kind: 'restart', label: 'restart for new code', tone: 'warning' });
  if (entry?.installed && entry.updateAvailable) out.push({ kind: 'update', label: 'update available', tone: 'info' });
  return out;
}

/** The statuses the details show: the plugin's state, then what it needs. */
export function statuses(item: PluginItem): PluginStatus[] {
  const needs = attention(item);
  if (!item.row) return needs.length ? needs : [{ kind: 'absent', label: 'not installed', tone: 'muted' }];
  const state = stateStatus(item.row.state);
  return state.kind === 'problem' ? needs : [state, ...needs];
}
/** The one status a row in the list shows. */
export const status = (item: PluginItem): PluginStatus => attention(item)[0] ?? statuses(item)[0];

const runsHere = (row: PluginRow) => isUsable(row) && !!row.enabled && !!row.hasBackend && !backendLocalOnly(row);
/** Start, or Stop, whichever applies to an enabled plugin cc can run; else null. */
const startOrStop = (row: PluginRow): PluginAction | null => (!runsHere(row) ? null : row.state === 'ready' || row.state === 'starting' ? 'stop' : 'start');

/** The action the plugin's row offers: the one that fixes it when it needs attention. */
export function mainAction(item: PluginItem): PluginAction | null {
  const { row, entry } = item;
  const behind: PluginAction | null = entry?.installed && entry.updateAvailable ? 'update' : null;
  if (!row) return isInstalled(item) ? behind : 'install';
  if (!isUsable(row)) return behind;
  if (row.setup?.state === 'running') return null;
  if (setupFailed(row) && item.setup) return 'setup';
  if (behind) return behind;
  if (canRestart(row)) return 'restart';
  return row.enabled ? startOrStop(row) : 'enable';
}

/** Every action the details' header offers, the main one first. A setup run is offered where the details speak of the setup. */
export function headerActions(item: PluginItem): PluginAction[] {
  const { row, entry } = item;
  const offered = new Set<PluginAction>();
  const main = mainAction(item);
  if (main && main !== 'setup') offered.add(main);
  if (row && isUsable(row)) {
    if (!row.enabled) offered.add('enable');
    const run = startOrStop(row);
    if (run) offered.add(run);
    if (canRestart(row)) offered.add('restart');
  }
  if (entry?.installed && entry.updateAvailable) offered.add('update');
  if (row && isUsable(row) && row.enabled) offered.add('disable');
  return [...offered];
}

export type GroupBy = 'category' | 'status';
export type PluginGroup = { key: string; label: string; note?: string; items: PluginItem[] };

const compareItems = (a: PluginItem, b: PluginItem) =>
  Number(!isInstalled(a)) - Number(!isInstalled(b)) || compareNames(a.name, b.name) || (a.key < b.key ? -1 : 1);

export const ATTENTION_KEY = 'needs-attention';
const STATUS_GROUPS: { label: string; note?: string; kinds: StatusKind[] }[] = [
  { label: 'Running', kinds: ['running', 'starting'] },
  { label: 'Stopped', note: 'start when you open them', kinds: ['stopped'] },
  { label: 'Always on', kinds: ['on'] },
  { label: 'Not enabled', kinds: ['disabled', 'new'] },
  { label: 'Not installed', kinds: ['absent'] },
];

/** The list's groups: what needs attention, then the rest by category or by status. */
export function groupItems(items: PluginItem[], by: GroupBy): PluginGroup[] {
  const needs = items.filter((i) => attention(i).length).sort(compareItems);
  const rest = items.filter((i) => !attention(i).length);
  const groups: PluginGroup[] = by === 'category'
    ? groupByCategory(rest, { category: (i) => i.category, compare: compareItems }).map((g) => ({ ...g, key: `category:${g.key}` }))
    : STATUS_GROUPS.map(({ label, note, kinds }) => ({ key: label, label, note, items: rest.filter((i) => kinds.includes(status(i).kind)).sort(compareItems) })).filter((g) => g.items.length);
  return needs.length ? [{ key: ATTENTION_KEY, label: 'Needs attention', items: needs }, ...groups] : groups;
}

export const matchesSearch = (item: PluginItem, query: string): boolean => matchesQuery([item.name, item.id ?? undefined, item.entry?.description], query);

/** The page's own address, with nothing selected. */
export const PLUGINS_ADDRESS = '#settings/plugins';

export function itemAddress({ row, entry }: PluginItem): string {
  const segments = row ? ['project', row.project, ...(row.id ? [row.id] : [])] : ['library', entry!.id];
  return `${PLUGINS_ADDRESS}/${segments.map(encodeURIComponent).join('/')}`;
}

/** Whether what follows `#settings/plugins/` names a library entry rather than a project's plugin. */
export const isLibraryPath = (path: string): boolean => path.startsWith('library/');

/** The item `path`, the part of an address after `#settings/plugins/`, names; null for none. */
export function itemAt(path: string, items: PluginItem[]): PluginItem | null {
  let segments: string[];
  try { segments = path.split('/').map(decodeURIComponent); } catch { return null; }
  if (segments.length < 2 || segments.includes('')) return null;
  const [kind, name, id = null] = segments;
  if (kind === 'library' && segments.length === 2) return items.find((i) => i.entryIds.includes(name)) ?? null;
  if (kind !== 'project' || segments.length > 3) return null;
  const own = items.filter((i) => i.row?.project === name);
  // A repaired manifest can gain or change its id.
  return own.find((i) => (i.id || null) === id) ?? (own.length === 1 ? own[0] : null);
}
