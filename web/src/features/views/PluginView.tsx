// The plugin column, mounted for the app's lifetime right of the main view so
// keep-alive frames survive and no mode change moves a frame. Its width is its
// mode (dockLayout.ts): hidden, a split beside the session, a rail, or the whole
// row — the full view (`#plugin/<id>/<subpath>`), or a split too narrow to fit.
// Its bar carries the one full ⇄ split toggle, the app switcher (labelled with the plugin's name, whose Conductor
// pick closes the plugin, hiding a keep-alive page and stopping nothing) and, at the far right, Collapse (to the
// rail) where a rail can show or Close plugin where none can (dockLayout's `dismiss`). Left of that, a plugin page's link to another
// plugin adds Back to <plugin>, returning to the page it left (dockBack.ts; the route entry's `from`).
import * as React from 'react';
import { ArrowLeftIcon, LoaderCircleIcon, Maximize2Icon, MenuIcon, PanelRightCloseIcon, PanelRightIcon, PanelRightOpenIcon, PlugIcon, RotateCwIcon, XIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useStore } from '@/state/createStore';
import { useRoute, useViewOrigin } from '@/state/route';
import { useFocusMode } from '@/state/focus';
import { closeSidebarOnMobile, uiStore } from '@/app/ui';
import { useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import { RESIZE_HANDLE_CLASS, useResizableWidth } from '@/lib/useResizableWidth';
import { leaveView, useEscapeToClose } from './ViewShell';
import { AppSwitcher, exitToConductor } from './AppSwitcher';
import { appLabel, catalogStore, hashMirror, overlayStore, pluginFrames } from './plugins';
import { useCatalogRead } from './useCatalogRead';
import { DOCK_PANEL_DEFAULT_WIDTH, DOCK_PANEL_MIN_WIDTH, DOCK_RAIL_WIDTH, dockLayout, maxPanel } from './dockLayout';
import { backToOrigin, collapseFullView, DOCK_WIDTH_STORAGE_KEY, dockBesideStore, dockCollapsedStore, dockFullView, dockModeStore, dockMirror, dockStore, expandDock, followFrameCcLink, setDockCollapsed } from './dock';
import { Kbd } from '@/components/ui/kbd';
import { backTarget, dockBackStore } from './dockBack';
import { cn } from '@/lib/utils';

/** The main row's content width, from its ResizeObserver; null until the first measurement. */
function useAvailableWidth(ref: React.RefObject<HTMLElement | null>) {
  const [available, setAvailable] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const row = ref.current?.parentElement;
    if (!row) return;
    const ro = new ResizeObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setAvailable(last.contentRect.width);
    });
    ro.observe(row);
    return () => ro.disconnect();
  }, [ref]);
  return available;
}

const TOGGLES = {
  dock: { label: 'Dock to side', icon: <PanelRightIcon />, onClick: dockFullView },
  expand: { label: 'Expand to full view', icon: <Maximize2Icon />, onClick: expandDock },
} as const;

export function PluginView() {
  const route = useRoute();
  const columnRef = React.useRef<HTMLDivElement>(null);
  const hostRef = React.useRef<HTMLDivElement>(null);
  const overlay = useStore(overlayStore, (s) => s.overlay);
  const apps = useStore(catalogStore, (s) => s.apps);
  const catalogIds = React.useMemo(() => apps.map((a) => a.id), [apps]);
  const dock = useStore(dockStore, (s) => s);
  const collapsed = useStore(dockCollapsedStore, (s) => s.collapsed);
  const desktop = useMediaQuery(WIDE_QUERY);
  const focus = useFocusMode();
  const available = useAvailableWidth(columnRef);

  // Before the first measurement the window bounds the handle (the layout still treats null as fitting).
  const room = available ?? window.innerWidth;
  // The default release commits the clamped width and the default toggle (double-click, Enter) resets to the default width.
  const { width, live, handleProps } = useResizableWidth({
    storageKey: DOCK_WIDTH_STORAGE_KEY,
    min: DOCK_PANEL_MIN_WIDTH,
    max: maxPanel(room),
    defaultWidth: DOCK_PANEL_DEFAULT_WIDTH,
    edge: 'left',
    label: 'Resize plugin dock',
  });
  const { mode, shownId, toggle, dismiss } = dockLayout({
    desktop, view: route.view, routePluginId: route.pluginId, catalogIds, dockId: dock.id, available, collapsed,
  });
  const rail = mode === 'rail';
  const routeFull = route.view === 'plugin';
  const shown = mode !== 'hidden';
  const from = useViewOrigin();
  const stack = useStore(dockBackStore, (s) => s.stack);
  const backId = mode === 'split' || mode === 'full' ? backTarget({ full: routeFull, viewId: route.pluginId, from, stack, listed: catalogIds }) : null;
  const backApp = backId ? apps.find((a) => a.id === backId) : undefined;
  const backLabel = backApp ? appLabel(backApp) : '';
  const title = shownId ? appLabel(apps.find((a) => a.id === shownId) ?? { name: shownId }) : '';

  React.useLayoutEffect(() => {
    dockModeStore.set({ mode });
    return () => dockModeStore.set({ mode: 'hidden' });
  }, [mode]);

  React.useLayoutEffect(() => {
    dockBesideStore.set({ id: routeFull ? null : shownId });
    return () => dockBesideStore.set({ id: null });
  }, [routeFull, shownId]);

  React.useLayoutEffect(() => {
    pluginFrames.attach(hostRef.current);
    pluginFrames.setLinkHandler(followFrameCcLink);
    return () => { pluginFrames.attach(null); pluginFrames.setLinkHandler(null); };
  }, []);

  const subpath = routeFull ? `/${route.pluginPath}` : dock.subpath;
  React.useEffect(() => {
    if (!shownId) {
      pluginFrames.leave();
      return;
    }
    pluginFrames.enter({ id: shownId, subpath }, routeFull ? hashMirror : dockMirror);
    if (routeFull) closeSidebarOnMobile();
  }, [shownId, subpath, routeFull]);

  // The column owns the switcher's catalog read: it is mounted in every shell, sidebar or none.
  useCatalogRead();

  // A keyboard activation hands focus to the control that replaces the pressed one; otherwise it would sit in the inert section.
  const focusAfter = React.useRef<'rail' | 'bar' | null>(null);
  const collapseRef = React.useRef<HTMLButtonElement>(null);
  const expandRef = React.useRef<HTMLButtonElement>(null);
  const collapse = React.useCallback((kb: boolean) => {
    focusAfter.current = kb ? 'rail' : null;
    if (routeFull) collapseFullView(); else setDockCollapsed(true);
  }, [routeFull]);
  const restore = (kb: boolean) => { focusAfter.current = kb ? 'bar' : null; setDockCollapsed(false); };
  // Full pane: Escape goes Back where a Back target shows; else collapses where Collapse is offered (focus in the column or on the body), else leaves the view; split and the rail ignore it.
  const collapseByKey = React.useCallback(() => collapse(true), [collapse]);
  useEscapeToClose(mode === 'full', routeFull && backId ? backToOrigin : dismiss === 'collapse' ? collapseByKey : leaveView, dismiss === 'collapse' ? columnRef : undefined);
  React.useLayoutEffect(() => {
    const target = focusAfter.current === 'rail' ? expandRef.current : focusAfter.current === 'bar' ? collapseRef.current : null;
    target?.focus();
    focusAfter.current = null;
  }, [mode]);

  const t = toggle ? TOGGLES[toggle] : null;
  return (
    <div
      ref={columnRef}
      className={cn('relative flex min-w-0', mode === 'full' ? 'flex-1' : 'shrink-0', mode === 'hidden' && 'hidden', rail && 'overflow-clip')}
      style={mode === 'split' ? { width: live ?? width } : rail ? { width: DOCK_RAIL_WIDTH } : undefined}
      data-plugin-column
      data-dock-mode={mode}
    >
      {mode === 'split' && (
        <div
          {...handleProps}
          className={cn('absolute inset-y-0 -left-1 z-10', RESIZE_HANDLE_CLASS)}
          data-resize-handle="plugin-dock"
        />
      )}
      {rail && (
        <div className="flex w-full flex-col items-center border-l bg-background" data-dock-rail>
          <div className="flex h-(--header-height) shrink-0 items-center justify-center border-b">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button ref={expandRef} variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label="Expand plugin dock" onClick={(e) => restore(e.detail === 0)}>
                  <PanelRightOpenIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left">Expand plugin dock</TooltipContent>
            </Tooltip>
          </div>
          {/* pt-2 pb-2, not py-2: py is logical padding-block, which vertical-rl turns into side padding */}
          <span data-dock-rail-label className="min-h-0 truncate pt-2 pb-2 text-xs font-medium text-muted-foreground [writing-mode:vertical-rl]">{title}</span>
        </div>
      )}
      {/* In the rail the section stays laid out at the split width behind the clip, so its frames never resize or reload. */}
      <section
        className={cn('relative flex min-w-0 flex-1 flex-col overflow-hidden bg-background', mode === 'split' && 'border-l', !shown && 'hidden', rail && 'invisible absolute inset-y-0 left-full')}
        style={rail ? { width } : undefined}
        aria-hidden={!shown || rail}
        inert={rail}
        data-view="plugin"
      >
        {/* The column's bar, above the plugin's page and never over it. */}
        <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur">
          {t && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={t.label} onClick={t.onClick}>
                  {t.icon}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t.label}</TooltipContent>
            </Tooltip>
          )}
          {!desktop && !focus && (
            <Button variant="ghost" size="icon-sm" aria-label="Open sidebar" onClick={() => uiStore.set({ sidebarOpen: true })}>
              <MenuIcon />
            </Button>
          )}
          <div data-plugin-title className="flex min-w-0 flex-1">
            <AppSwitcher slot="pane" title={title} className="hover:bg-accent" fallback={<h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>} />
          </div>
          {backId && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={`Back to ${backLabel}`} onClick={backToOrigin} data-plugin-back>
                  <ArrowLeftIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="flex items-center gap-1.5">
                Back to {backLabel}
                {routeFull && <Kbd className="bg-background/20 text-background">Esc</Kbd>}
              </TooltipContent>
            </Tooltip>
          )}
          {dismiss === 'collapse' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button ref={collapseRef} variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label="Collapse plugin dock" onClick={(e) => collapse(e.detail === 0)}>
                  <PanelRightCloseIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Collapse plugin dock</TooltipContent>
            </Tooltip>
          )}
          {dismiss === 'close' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label="Close plugin" onClick={exitToConductor}>
                  <XIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Close plugin</TooltipContent>
            </Tooltip>
          )}
        </header>
        {/* Positioned: the frames and the start overlay fill the area below the bar. */}
        <div className="relative min-h-0 flex-1">
          {/* Never conditional and never re-parented: moving an iframe in the DOM reloads it. */}
          <div ref={hostRef} className="absolute inset-0" data-plugin-host />
          {overlay && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/90 p-6" data-plugin-overlay>
              <div className="w-full max-w-lg space-y-4 text-center">
                {overlay.retry ? <PlugIcon className="mx-auto size-8 text-destructive" /> : <LoaderCircleIcon className="mx-auto size-8 animate-spin text-primary" />}
                <pre className={cn('max-h-80 overflow-auto text-left font-sans text-sm whitespace-pre-wrap', overlay.retry ? 'rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-destructive' : 'text-center text-muted-foreground')}>
                  {overlay.message}
                </pre>
                {overlay.retry && (
                  <Button onClick={() => void pluginFrames.load(overlay.retry!)}><RotateCwIcon /> Retry</Button>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
