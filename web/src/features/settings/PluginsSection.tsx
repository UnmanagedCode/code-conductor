import * as React from 'react';
import { ArrowLeftIcon, LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { localStore } from '@shared/pageScope';
import { cn } from '@/lib/utils';
import { useStore } from '@/state/createStore';
import { closeListItem, openListItem, replaceHash, useRoute } from '@/state/route';
import { Status } from './ui';
import { restartableRows } from './pluginLogic';
import { PLUGINS_ADDRESS, groupItems, isInstalled, isLibraryPath, itemAddress, itemAt, matchesSearch, pluginItems, type GroupBy, type PluginItem } from './pluginItems';
import { PENDING_LABEL, loadPlugins, pluginsStore, rescan, restartAll, stillLoading, useUpdateAllPlugins, type PluginsState } from './pluginsStore';
import { PluginList, ROW, rowName } from './PluginList';
import { PluginPane } from './PluginPane';
import { useSettingsHost } from './settingsHost';
import { placeIn, showPlace, type ViewPlace } from './viewPlace';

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

/** The element's width, known before the first paint; null until it is measured. `beforeChange` runs while the page is still laid out for the old one. */
function useWidth(ref: React.RefObject<HTMLElement | null>, beforeChange: (next: number) => void): number | null {
  const [width, setWidth] = React.useState<number | null>(null);
  const before = React.useRef(beforeChange);
  React.useLayoutEffect(() => { before.current = beforeChange; });
  React.useLayoutEffect(() => {
    const el = ref.current!;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1].contentRect.width;
      before.current(next);
      setWidth(next);
    });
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

const fits = (width: number) => width >= TWO_PANES_MIN_PX;
/** Both panes, or the one that shows. */
type Layout = 'two' | 'list' | 'details';
/** A list's scroll position and the plugin that was selected there when it was left. */
type Left = { top: number; ident: string | null };

// The parts of the details that can hold the place in a scrolled view. The strip sticks to its top, so it cannot.
const READ = ['h1', 'h2', 'h3', 'h4', 'p', 'li', 'img', 'pre', 'dt', 'button'].map((t) => `${t}:not([data-plugin-strip] *)`).join();

export function PluginsSection() {
  const state = useStore(pluginsStore, (s) => s);
  const { rows, library, query, notices, loadError, line, busy } = state;
  const route = useRoute();
  const path = route.view === 'settings' && route.section === 'plugins' ? route.settingsPath : null;
  const host = useSettingsHost();
  const root = React.useRef<HTMLDivElement>(null);
  const frame = React.useRef<HTMLDivElement>(null);
  const listBox = () => root.current!.querySelector<HTMLElement>('[data-plugin-list]');
  /** What the last render showed, and the plugin last shown in any. */
  const was = React.useRef<{ layout: Layout | null; ident: string | null; last: string | null }>({ layout: null, ident: null, last: null });
  /** Taken as the width crosses the limit: the place in the pane that both layouts show, and whether the focus was in the page. */
  const crossing = React.useRef<{ place: ViewPlace; focused: boolean }>({ place: null, focused: false });
  /** Where the list was left, as the page's own content and as a pane. */
  const left = React.useRef<{ page: Left | null; pane: Left | null }>({ page: null, pane: null });
  const width = useWidth(root, (next) => {
    const { layout, ident } = was.current;
    if (!layout || fits(next) === (layout === 'two')) return;
    const list = listBox();
    const scroller = layout !== 'two' ? host.scroller.current : path !== null ? frame.current : list;
    const blocks = path !== null ? frame.current!.querySelectorAll(READ) : list!.querySelectorAll(`[${ROW}]`);
    crossing.current = { place: scroller && placeIn(scroller, Array.from(blocks)), focused: root.current!.contains(document.activeElement) };
    if (layout === 'two') left.current.pane = { top: list!.scrollTop, ident };
  });
  const measured = width !== null;
  const twoPanes = measured && fits(width);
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

  const select = (item: PluginItem) => {
    setGone(null);
    if (!twoPanes) left.current.page = { top: host.scroller.current?.scrollTop ?? 0, ident: item.ident };
    (twoPanes ? replaceHash : openListItem)(itemAddress(item));
  };

  const layout: Layout | null = !measured ? null : twoPanes ? 'two' : alone ? 'details' : 'list';
  const ident = selected?.ident ?? null;
  // Only while the list shows: the details that replace it scroll the same element.
  React.useLayoutEffect(() => {
    const scroller = host.scroller.current;
    if (layout !== 'list' || !scroller) return;
    const record = () => { left.current.page = { top: scroller.scrollTop, ident: left.current.page?.ident ?? null }; };
    scroller.addEventListener('scroll', record, { passive: true });
    return () => scroller.removeEventListener('scroll', record);
  }, [layout, host]);

  React.useLayoutEffect(() => {
    const before = was.current;
    const last = ident ?? before.last;
    was.current = { layout, ident, last };
    if (!layout || (before.layout === layout && before.ident === ident)) return;
    const page = host.scroller.current;
    // The frame takes the focus only as a pane.
    const unfocused = () => !document.activeElement || document.activeElement === document.body || (!twoPanes && document.activeElement === frame.current);
    const focusHeading = () => frame.current?.querySelector<HTMLElement>('[data-plugin-heading]')?.focus({ preventScroll: true });
    const row = () => (last ? rowName(root.current, last) : null);
    /** Puts the list back where it was left; the plugin selected since then is brought into view. */
    const returnTo = (scroller: HTMLElement | null, place: Left | null) => {
      if (scroller) scroller.scrollTop = place?.top ?? 0;
      if (place?.ident !== last) row()?.closest(`[${ROW}]`)?.scrollIntoView({ block: 'nearest' });
    };

    if (before.layout && (before.layout === 'two') !== twoPanes) {
      const { place, focused } = crossing.current;
      if (twoPanes && page) page.scrollTop = 0;
      const scroller = !twoPanes ? page : path !== null ? frame.current : listBox();
      if (scroller) showPlace(scroller, place);
      if (before.layout === 'details') returnTo(listBox(), left.current.pane);
      if (focused && unfocused()) {
        const target = layout === 'details' ? null : row();
        if (target) target.focus({ preventScroll: true }); else focusHeading();
      }
    } else if (layout === 'two') {
      if (frame.current) frame.current.scrollTop = 0;
    } else if (layout === 'details') {
      if (page) page.scrollTop = 0;
      if (unfocused()) focusHeading();
    } else if (before.layout === 'details') {
      returnTo(page, left.current.page);
      row()?.focus({ preventScroll: true });
    }
  }, [layout, ident, twoPanes, path, host]);

  // The list line and its errors are not on screen beside a plugin that shows alone.
  const errors = [loadError.rows, loadError.library].filter((e): e is string => !!e);
  const paneErrors = alone ? errors : loadError.library && (!library || (path !== null && isLibraryPath(path))) ? [loadError.library] : [];
  const counts = line ? null : gone ?? countLine(state, items, found.length);
  return (
    <div ref={root} className={twoPanes ? 'flex h-(--section-height) min-h-[28rem] min-w-0 flex-col gap-4' : 'min-w-0 space-y-4'} data-plugins-page>
      {!alone && <PageHeader />}
      {!alone && (
        <div className="space-y-1 [overflow-wrap:anywhere] empty:hidden" data-plugins-lines>
          <Status text={line?.text ?? counts} tone={line?.tone} />
          <Status text={notices.rows} tone="error" />
          <Status text={notices.library} tone="error" />
          {errors.map((text) => <Status key={text} text={text} tone="error" />)}
        </div>
      )}
      {/* One tree for every width: a pane that shows before and after the width crosses the limit stays mounted, with what is loaded, open and focused in it. */}
      <div className={twoPanes ? 'grid min-h-0 flex-1 grid-cols-[21rem_minmax(0,1fr)] overflow-hidden rounded-xl border' : 'min-w-0'}>
        {!alone && <PluginList groups={groupItems(found, by)} selected={ident} by={by} framed={twoPanes} empty={!items.length} onBy={setBy} onSelect={select} />}
        {(twoPanes || alone) && (
          <div
            ref={frame}
            {...(twoPanes ? { 'data-plugin-frame': true, role: 'region', 'aria-label': selected ? `Details of ${selected.name}` : 'Details', tabIndex: 0 } : {})}
            className={cn('@container/details min-w-0', twoPanes && 'min-h-0 overflow-y-auto px-5 pb-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&>*]:pt-5')}
          >
            {alone && (
              <div className="mb-3">
                <Button size="sm" variant="link" className="px-0 text-foreground has-[>svg]:px-0" onClick={goBack}><ArrowLeftIcon /> All plugins</Button>
              </div>
            )}
            {selected
              ? <PluginPane key={selected.ident} item={selected} missing={paneErrors} />
              : path !== null && <div><Status text={missing ?? 'Loading…'} /></div>}
          </div>
        )}
      </div>
    </div>
  );
}
