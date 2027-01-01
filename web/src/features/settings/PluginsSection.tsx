import * as React from 'react';
import { LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { localStore } from '@shared/pageScope';
import { useStore } from '@/state/createStore';
import { closeListItem, openListItem, replaceHash, useRoute } from '@/state/route';
import { Status } from './ui';
import { restartableRows } from './pluginLogic';
import { PLUGINS_ADDRESS, groupItems, isInstalled, isLibraryPath, itemAddress, itemAt, matchesSearch, pluginItems, type GroupBy, type PluginItem } from './pluginItems';
import { PENDING_LABEL, loadPlugins, pluginsStore, rescan, restartAll, stillLoading, useUpdateAllPlugins, type PluginsState } from './pluginsStore';
import { PluginList, rowName } from './PluginList';
import { AllPlugins, PluginPane } from './PluginPane';
import { useSettingsHost } from './settingsHost';

/** The section width from which the list and the details stand side by side. */
export const TWO_PANES_MIN_PX = 768;

const GROUP_BY_KEY = 'code-conductor:plugins-group-by';
function readGroupBy(): GroupBy {
  try { return localStore()?.getItem(GROUP_BY_KEY) === 'status' ? 'status' : 'category'; } catch { return 'category'; }
}
function useGroupBy() {
  const [by, setBy] = React.useState(readGroupBy);
  const change = (next: GroupBy) => {
    try { localStore()?.setItem(GROUP_BY_KEY, next); } catch { /* storage unavailable */ }
    setBy(next);
  };
  return [by, change] as const;
}

/** The element's width, known before the first paint; null until it is measured. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const el = ref.current!;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => setWidth(entries[entries.length - 1].contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Why the plugin an address names is not among the items. */
function whyMissing(path: string, { loadError, rows }: PluginsState): string {
  if (isLibraryPath(path) && loadError.library) return 'The library could not be loaded, so this plugin can\'t be shown.';
  if (!isLibraryPath(path) && loadError.rows && !rows) return 'The plugins could not be loaded, so this one can\'t be shown.';
  return 'That plugin is no longer here.';
}

function PageHeader() {
  const { updatable, progress: updating, locked, run: runUpdateAll } = useUpdateAllPlugins();
  const restartable = useStore(pluginsStore, (s) => restartableRows(s.rows).length);
  const restarting = useStore(pluginsStore, (s) => s.restartingAll);
  const rescanning = useStore(pluginsStore, (s) => s.running?.action === 'rescan');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="text-lg font-semibold tracking-tight">Plugins</h2>
        <div className="flex flex-wrap gap-2">
          {(restartable > 0 || restarting !== null) && (
            <Button variant="outline" size="sm" disabled={locked} onClick={() => void restartAll()} title="Restart every running plugin that has newer code, one at a time">{restarting ?? `Restart all (${restartable})`}</Button>
          )}
          {(updatable > 0 || updating !== null) && (
            <Button variant="outline" size="sm" disabled={locked} onClick={runUpdateAll} title="Update every installed plugin that has a newer version, one at a time">{updating ?? `Update all (${updatable})`}</Button>
          )}
          <Button variant="outline" size="sm" disabled={locked} onClick={() => void rescan()} title="Look for new or changed plugins in your projects">
            {rescanning ? <><LoaderCircleIcon className="animate-spin" /> {PENDING_LABEL.rescan}</> : <><RefreshCwIcon /> Rescan</>}
          </Button>
        </div>
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Plugins add apps to the sidebar and tools, skills and conventions to your sessions. They have the same access as cc itself, so only install ones you trust.
      </p>
    </div>
  );
}

/** What the list line says when no action has something to say. */
function countLine(state: PluginsState, items: PluginItem[], shown: number): string | null {
  if (stillLoading(state)) return 'Loading…';
  if (!items.length) return state.loadError.rows || state.loadError.library ? null : 'No plugins found.';
  const installed = items.filter(isInstalled).length;
  return [
    `${installed} installed`,
    ...(state.library ? [`${items.length - installed} not installed`] : []),
    ...(state.library && !state.library.length ? ['No library entries.'] : []),
    ...(shown < items.length ? [`showing ${shown} of ${items.length}`] : []),
  ].join(' · ');
}

export function PluginsSection() {
  const state = useStore(pluginsStore, (s) => s);
  const { rows, library, query, notices, loadError, line, busy } = state;
  const route = useRoute();
  const path = route.view === 'settings' && route.section === 'plugins' ? route.settingsPath : null;
  const host = useSettingsHost();
  const root = React.useRef<HTMLDivElement>(null);
  const width = useWidth(root);
  const measured = width !== null;
  const twoPanes = measured && width >= TWO_PANES_MIN_PX;
  const [by, setBy] = useGroupBy();

  /** The mount's own load has ended, so an address that names nothing will stay that way. */
  const [settled, setSettled] = React.useState(false);
  React.useEffect(() => {
    let mounted = true;
    void loadPlugins().then(() => { if (mounted) setSettled(true); });
    return () => { mounted = false; };
  }, []);

  const items = React.useMemo(() => pluginItems(rows, library), [rows, library]);
  const found = items.filter((i) => matchesSearch(i, query));

  // With nothing chosen, two panes show the plugin that was first when they opened: an action can reorder the list, which
  // must not change what is beside it.
  const [first, setFirst] = React.useState<string | null>(null);
  const addressed = path === null ? null : itemAt(path, items);
  let selected = addressed;
  if (path === null && twoPanes) {
    selected = items.find((i) => i.ident === first) ?? groupItems(items, by)[0]?.items[0] ?? null;
    if (selected && selected.ident !== first) setFirst(selected.ident);
  }
  /** The details stand in place of the list. */
  const alone = measured && !twoPanes && path !== null;
  const missing = path !== null && !addressed && settled ? whyMissing(path, state) : null;

  // An install, a repaired manifest: the address becomes the one the plugin has now.
  const ownAddress = addressed && itemAddress(addressed);
  React.useEffect(() => { if (ownAddress && ownAddress !== route.hash) replaceHash(ownAddress); }, [ownAddress, route.hash]);

  const [gone, setGone] = React.useState<string | null>(null);
  const goBack = React.useCallback(() => closeListItem(PLUGINS_ADDRESS), []);
  React.useEffect(() => {
    if (!alone || missing === null) return;
    setGone(missing);
    goBack();
  }, [alone, missing, goBack]);
  React.useEffect(() => { if (busy) setGone(null); }, [busy]);

  React.useLayoutEffect(() => {
    if (!alone) return;
    const { back } = host;
    back.current = goBack;
    return () => { back.current = null; };
  }, [alone, goBack, host]);

  /** Where the list was, and on which plugin, when a plugin's page took its place. */
  const left = React.useRef<{ top: number; ident: string | null }>({ top: 0, ident: null });
  const select = (item: PluginItem) => {
    setGone(null);
    left.current.ident = item.ident;
    (twoPanes ? replaceHash : openListItem)(itemAddress(item));
  };

  // Only while the list shows: the page that replaces it scrolls the same element.
  React.useLayoutEffect(() => {
    const scroller = host.scroller.current;
    if (!measured || twoPanes || alone || !scroller) return;
    const record = () => { left.current.top = scroller.scrollTop; };
    scroller.addEventListener('scroll', record, { passive: true });
    return () => scroller.removeEventListener('scroll', record);
  }, [measured, twoPanes, alone, host]);

  /** What one pane last showed; null before the first measure and while there are two. */
  const was = React.useRef<'list' | 'details' | null>(null);
  React.useLayoutEffect(() => {
    const before = was.current;
    was.current = !measured || twoPanes ? null : alone ? 'details' : 'list';
    if (!before || !was.current || before === was.current) return;
    const scroller = host.scroller.current;
    if (alone) {
      if (scroller) scroller.scrollTop = 0;
      root.current?.querySelector<HTMLElement>('[data-plugin-heading]')?.focus({ preventScroll: true });
    } else {
      if (scroller) scroller.scrollTop = left.current.top;
      if (left.current.ident) rowName(root.current, left.current.ident)?.focus({ preventScroll: true });
    }
  }, [measured, twoPanes, alone, host]);

  // The list line and its errors are not on screen beside a plugin that shows alone.
  const errors = [loadError.rows, loadError.library].filter((e): e is string => !!e);
  const paneErrors = alone ? errors : loadError.library && (!library || (path !== null && isLibraryPath(path))) ? [loadError.library] : [];
  const pane = selected
    ? <PluginPane key={selected.ident} item={selected} onBack={alone ? goBack : null} missing={paneErrors} />
    : path !== null && (
      <div className="space-y-3">
        {alone && <AllPlugins onClick={goBack} />}
        <Status text={missing ?? 'Loading…'} />
      </div>
    );

  const counts = line ? null : gone ?? countLine(state, items, found.length);
  const list = (
    <PluginList groups={groupItems(found, by)} selected={selected?.ident ?? null} by={by} framed={twoPanes} empty={!items.length} onBy={setBy} onSelect={select} />
  );
  return (
    <div ref={root} className={twoPanes ? 'flex h-(--section-height) min-h-[28rem] min-w-0 flex-col gap-4' : 'min-w-0 space-y-4'} data-plugins-page>
      {alone ? <div className="@container/details min-w-0">{pane}</div> : (
        <>
          <PageHeader />
          <div className="space-y-1 [overflow-wrap:anywhere] empty:hidden" data-plugins-lines>
            <Status text={line?.text ?? counts} tone={line?.tone} />
            <Status text={notices.rows} tone="error" />
            <Status text={notices.library} tone="error" />
            {errors.map((text) => <Status key={text} text={text} tone="error" />)}
          </div>
          {twoPanes ? (
            <div className="grid min-h-0 flex-1 grid-cols-[21rem_minmax(0,1fr)] overflow-hidden rounded-xl border">
              {list}
              {/* Keyed so that each plugin opens at its top. */}
              <div key={selected?.ident} data-plugin-frame role="region" aria-label={selected ? `Details of ${selected.name}` : 'Details'} tabIndex={0} className="@container/details min-h-0 min-w-0 overflow-y-auto px-5 pb-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&>*]:pt-5">
                {pane}
              </div>
            </div>
          ) : list}
        </>
      )}
    </div>
  );
}
