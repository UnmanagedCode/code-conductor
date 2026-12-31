import * as React from 'react';
import {
  BarChart3Icon, FolderInputIcon, FolderPlusIcon, LayersIcon, LoaderCircleIcon, MenuIcon, MoonIcon,
  PowerOffIcon, SettingsIcon, SparklesIcon, SunIcon, TriangleAlertIcon, WifiOffIcon, XIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Wordmark } from '@/components/logo/Logo';
import { useStore } from '@/state/createStore';
import { appStore, activeInstance } from '@/state/app';
import { closeView, useRoute } from '@/state/route';
import { useHostViews, useSidebarPage, useThemeToggleShown, type EmbedLens } from '@/state/embed';
import { useViewOnly } from '@/state/viewOnly';
import { closeSidebarOnMobile, setLens, uiStore } from '@/app/ui';
import { themeStore, toggleTheme } from '@/app/theme';
import { conductStore, startConducting } from '@/features/dialogs/conduct';
import { openAdoptProjectDialog, openNewProjectDialog, openWorkspaceDialog } from '@/features/dialogs/api';
import { openCosts, openSettings } from '@/features/views/api';
import { AppsButton } from '@/features/views/AppSwitcher';
import { NotifyToggle } from '@/features/notifications/NotifyToggle';
import { TopicSwitcher, scopeHeading } from '@/features/topics/TopicSwitcher';
import { cn } from '@/lib/utils';
import { useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import { RESIZE_HANDLE_CLASS, useResizableWidth } from '@/lib/useResizableWidth';
import { useBarWidth } from '@/features/servers/bar';
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY } from './derive';
import { lensScrollOf, setLensScroll } from './state';
import { useSidebarModel } from './useSidebarModel';
import { Hint } from './rows';
import { FilterBar, useSlashToFocus } from './FilterBar';
import { Strip } from './Strip';
import { ProjectsList } from './ProjectsList';
import { ConductorsList } from './ConductorsList';
import { PowerMenu } from './PowerMenu';
import { powerStore } from './restart';
import { staleListsWarning } from './staleLists';
import { SessionWidthControl } from './SessionWidthControl';
import { scrollActiveIntoView } from './reveal';
// Side-effect import: loading reveal installs its selection subscriptions, whether or not a binding above stays used.
import './reveal';
import './filterFallback';
// Side-effect import: the session-list loader the text filter drives.
import './sessionSearch';

/** The lens names: the switcher's tabs and, on a single-lens page, the label standing in for them. */
const LENS_LABELS: Record<EmbedLens, string> = { conductors: 'Conductors', projects: 'Projects' };

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Hint label={label}>
      <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} className="text-muted-foreground hover:text-foreground">
        {children}
      </Button>
    </Hint>
  );
}

/** The header's title: the outlined wordmark, its text kept for headings and screen readers. */
const TITLE = <><Wordmark className="mb-0.5 block h-3 w-auto max-w-full" /><span className="sr-only">Code Conductor</span></>;

function liveSummary(n: number) {
  if (n === 0) return 'All quiet';
  return `${n} agent${n === 1 ? '' : 's'} playing`;
}

export function AppSidebar({ mobile = false }: { mobile?: boolean }) {
  const m = useSidebarModel();
  const lens = useStore(uiStore, (s) => s.lens);
  const rootRef = React.useRef<HTMLElement>(null);
  // Each lens keeps its own scroll offset, across switches and remounts (the phone drawer re-opening).
  const bodyRef = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = lensScrollOf(lens);
  }, [lens]);
  // Mounting with a selection (the phone drawer re-opening) opens onto its row.
  React.useLayoutEffect(() => {
    if (rootRef.current) scrollActiveIntoView(rootRef.current);
  }, []);
  const starting = useStore(conductStore, (s) => s.starting);
  const active = useStore(appStore, activeInstance);
  const route = useRoute();
  const viewOnly = useViewOnly();
  const page = useSidebarPage();
  const hostViews = useHostViews();
  // The limit is for all that stands beside the page: the bar of servers comes out of it.
  const { width, live, handleProps } = useResizableWidth({
    storageKey: SIDEBAR_WIDTH_STORAGE_KEY, min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_MAX_WIDTH - useBarWidth(), defaultWidth: SIDEBAR_DEFAULT_WIDTH, edge: 'right', label: 'Resize sidebar',
  });
  // The desktop copy is hidden below `md` and never takes `/`; the drawer copy exists only while the drawer is open.
  const wide = useMediaQuery(WIDE_QUERY);
  const filterActive = mobile || wide || !!page;
  const lensTabs = !page || page.lenses.length > 1;
  useSlashToFocus(filterActive && (!page || page.lenses.includes('projects')), rootRef);
  const liveCount = m.instances.filter((i) => i.status === 'turn' || i.displayStatus === 'running').length;
  // A topic or Other scope titles the header with its name and counts; All keeps the wordmark and live summary.
  const heading = scopeHeading({ topics: m.topics, scope: m.scope, counts: m.counts });
  const title = heading?.title ?? TITLE;
  const subtitle = heading?.subtitle ?? liveSummary(liveCount);

  const go = (fn: () => void) => () => { closeSidebarOnMobile(); fn(); };
  const toggleSettings = () => {
    if (route.view === 'settings') closeView(active?.sessionId ?? null);
    else { closeSidebarOnMobile(); openSettings(); }
  };

  return (
    <aside
      ref={rootRef}
      className={cn('relative flex h-full flex-col bg-sidebar text-sidebar-foreground', page && 'w-full', !mobile && !page && 'border-r border-sidebar-border')}
      style={mobile || page ? undefined : { width: live ?? width }}
      data-sidebar
    >
      <div className="flex items-center gap-1 px-3 pt-[max(env(safe-area-inset-top,0px),1rem)] pb-3">
        <TopicSwitcher topics={m.topics} scope={m.scope} counts={m.counts} />
        <div className="ml-1 min-w-0 flex-1 leading-tight">
          <h1 className="truncate text-sm font-semibold tracking-tight">{title}</h1>
          <div className="truncate text-[11px] text-muted-foreground">{subtitle}</div>
        </div>
        <NotifyToggle />
        <AppsButton slot={mobile ? 'drawer' : 'sidebar'} />
        {!viewOnly && hostViews && (
          <HeaderButton label={route.view === 'settings' ? 'Close settings' : 'Settings'} onClick={toggleSettings}>
            <SettingsIcon />
          </HeaderButton>
        )}
        {mobile && (
          <HeaderButton label="Close" onClick={closeSidebarOnMobile}>
            <XIcon />
          </HeaderButton>
        )}
      </div>

      {!viewOnly && (
        <div className="px-3">
          <Hint label="Start a conductor: a session that orchestrates other sessions for you (uses the Conductor role's model)">
            <Button className="w-full justify-start gap-2 shadow-sm" disabled={starting} onClick={() => void startConducting()} data-conduct>
              {starting ? <LoaderCircleIcon className="animate-spin" /> : <SparklesIcon />}
              Conduct
              <span className="ml-auto text-[11px] font-normal opacity-80">{starting ? 'starting…' : 'new conductor'}</span>
            </Button>
          </Hint>
        </div>
      )}

      <Strip m={m} />

      <div className="mt-3 flex items-center gap-1.5 px-3">
        {lensTabs ? (
          <Tabs value={lens} onValueChange={(v) => setLens(v as 'conductors' | 'projects')} className="min-w-0 flex-1">
            <TabsList className="w-full">
              {/* Below 360px (a host's narrow panel) the tabs give up padding so both labels fit beside the ≡ button. */}
              <TabsTrigger value="conductors" className="max-[360px]:px-1">{LENS_LABELS.conductors}</TabsTrigger>
              <TabsTrigger value="projects" className="max-[360px]:px-1">{LENS_LABELS.projects}</TabsTrigger>
            </TabsList>
          </Tabs>
        ) : (
          <div className="min-w-0 flex-1 truncate text-[10px] font-semibold tracking-wide text-muted-foreground uppercase" data-lens-label>
            {LENS_LABELS[lens]}
          </div>
        )}
        <DropdownMenu modal={false}>
          <Hint label="Project actions">
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Project actions" className="text-muted-foreground"><MenuIcon /></Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" className="w-56 max-w-(--radix-dropdown-menu-content-available-width)" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DropdownMenuItem onSelect={go(openNewProjectDialog)}><FolderPlusIcon /> New project</DropdownMenuItem>
            <DropdownMenuItem onSelect={go(openAdoptProjectDialog)}><FolderInputIcon /> Add existing directory</DropdownMenuItem>
            <DropdownMenuItem onSelect={go(() => openWorkspaceDialog(null))}><LayersIcon /> New workspace</DropdownMenuItem>
            {hostViews && <DropdownMenuSeparator />}
            {hostViews && <DropdownMenuItem onSelect={go(openCosts)}><BarChart3Icon /> Costs</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {lens === 'projects' && <FilterBar m={m} active={filterActive} />}

      <div ref={bodyRef} onScroll={(e) => setLensScroll(lens, e.currentTarget.scrollTop)} className="min-h-24 flex-1 overflow-y-auto overscroll-contain pb-3" data-sidebar-body>
        <div className="mt-2 px-2">
          {lens === 'conductors' ? <ConductorsList m={m} /> : <ProjectsList m={m} />}
        </div>
      </div>

      <Footer mobile={mobile} />

      {!mobile && !page && (
        <div
          {...handleProps}
          className={cn('absolute inset-y-0 -right-1 z-10', RESIZE_HANDLE_CLASS)}
          data-resize-handle
        />
      )}
    </aside>
  );
}

function ThemeButton() {
  const theme = useStore(themeStore, (s) => s.resolved);
  return (
    <HeaderButton label={theme === 'dark' ? 'Light theme' : 'Dark theme'} onClick={toggleTheme}>
      {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
    </HeaderButton>
  );
}

function Footer({ mobile }: { mobile: boolean }) {
  const page = useSidebarPage();
  const themeShown = useThemeToggleShown();
  const status = useStore(appStore, (s) => s.sidebarStatus);
  const connection = useStore(appStore, (s) => s.connection);
  const everDropped = useStore(appStore, (s) => s.everDropped);
  const stale = useStore(appStore, (s) => s.staleLists);
  const stopped = useStore(powerStore, (s) => s.stopped);
  const reconnecting = connection === 'reconnecting' && everDropped;
  const staleShown = !status && !reconnecting && stale.length > 0;
  const text = status?.text ?? (reconnecting ? 'Reconnecting…' : staleShown ? staleListsWarning(stale) : null);
  return (
    <div className="flex items-center gap-2 border-t border-sidebar-border px-3 py-2 pb-[max(env(safe-area-inset-bottom,0px),0.5rem)]" data-sidebar-footer>
      <div className={cn('flex min-w-0 flex-1 items-center gap-1.5 text-xs', text ? 'text-warning' : 'text-muted-foreground')} aria-live="polite" data-sidebar-status>
        {text ? (
          <>
            {stopped ? <PowerOffIcon className="size-3.5 shrink-0" />
              : staleShown ? <TriangleAlertIcon className="size-3.5 shrink-0" />
              : reconnecting && !status ? <WifiOffIcon className="size-3.5 shrink-0" /> : <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />}
            <span className="truncate">{text}</span>
          </>
        ) : connection === 'open' ? (
          <><span className="size-1.5 rounded-full bg-success" /> Connected</>
        ) : (
          <><LoaderCircleIcon className="size-3.5 animate-spin" /> Connecting…</>
        )}
      </div>
      {!mobile && !page && <SessionWidthControl />}
      {themeShown && <ThemeButton />}
      <PowerMenu />
    </div>
  );
}

