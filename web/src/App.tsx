import { lazy, Suspense } from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useStore } from '@/state/createStore';
import { appStore } from '@/state/app';
import { useRoute } from '@/state/route';
import { useViewOnly } from '@/state/viewOnly';
import { closeSidebarOnMobile, openSidebar, uiStore } from '@/app/ui';
import { themeStore } from '@/app/theme';
import { ConfirmHost, ToastHost } from '@/ui/feedback';
import { OpenWithHost } from '@/features/links/OpenWithHost';
import { ErrorBoundary, RegionFallback } from '@/ui/ErrorBoundary';
import { TOAST_EDGE_GAP } from '@/ui/toastLayout';
import { useSidebarless } from '@/state/focus';
import { useSidebarPage } from '@/state/embed';
import { selectedStore } from '@/features/servers/places';
import { useMenuBar } from '@/features/servers/bar';
import { MenuBar, ServerColumn } from '@/features/servers/MenuBar';
import { HIDDEN_PAGE, ServerFrames } from '@/features/servers/ServerFrames';
import { AppSidebar } from '@/features/sidebar/AppSidebar';
import { SidebarPage } from '@/features/sidebar/SidebarPage';
import { keepFilterEscape } from '@/features/sidebar/FilterBar';
import { SessionView } from '@/features/session/SessionView';
import { PluginView } from '@/features/views/PluginView';
import { dockModeStore } from '@/features/views/dock';
import { LazyDialogsHost } from '@/features/dialogs/LazyDialogsHost';
import { ResumeBanner } from '@/features/resume/ResumeBanner';
import { focusContent } from '@/lib/modalFocus';
import { cn } from '@/lib/utils';

// Full-page views load on first use; the session view is the app's landing page.
const SettingsView = lazy(() => import('@/features/settings/SettingsView').then((m) => ({ default: m.SettingsView })));
const ReviewView = lazy(() => import('@/features/views/ReviewView').then((m) => ({ default: m.ReviewView })));
const CommitsView = lazy(() => import('@/features/views/CommitsView').then((m) => ({ default: m.CommitsView })));
const CostsView = lazy(() => import('@/features/views/CostsView').then((m) => ({ default: m.CostsView })));

// Toasts sit below the views' top bar at every width, so none covers its controls.
// One box for the shell and the root crash fallback: its height and offset follow the visual viewport under a soft
// keyboard (app/viewport.ts), so a crash page follows it as the shell does. The translate makes the shell the
// containing block for position: fixed, so every fixed layer must portal to document.body.
const SHELL_BOX = 'h-(--app-height) [translate:var(--app-left)_var(--app-top)]';

const TOAST_OFFSET = { top: 'calc(env(safe-area-inset-top, 0px) + var(--header-height) + 0.5rem)' };
// On desktop toasts keep TOAST_EDGE_GAP from the window's edge.
const TOAST_OFFSET_DESKTOP = { ...TOAST_OFFSET, right: `${TOAST_EDGE_GAP}px` };

function ViewFallback() {
  return (
    <div className="flex flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircleIcon className="size-5 animate-spin" />
    </div>
  );
}

function MainView() {
  const route = useRoute();
  const viewOnly = useViewOnly();
  switch (route.view) {
    // A read-only UI mode (`view`, `interact`) has no settings page; its lazy chunk is never loaded.
    case 'settings': return viewOnly ? <SessionView /> : <SettingsView />;
    case 'review': return <ReviewView />;
    case 'commits': return <CommitsView />;
    case 'costs': return <CostsView />;
    case 'plugin': return null; // PluginView, the always-mounted column right of this slot, fills the row (keep-alive frames)
    default: return <SessionView />;
  }
}

const sidebarFallback = (className?: string) => (error: Error, reset: () => void) => (
  <RegionFallback region="sidebar" error={error} onRetry={reset} className={className} />
);

/** The routed view, behind its own boundary: a crash or a failed chunk load shows here, and another view or session clears it. */
function MainPane() {
  const view = useRoute().view;
  const activeId = useStore(appStore, (s) => s.activeId);
  return (
    <ErrorBoundary resetKey={`${view} ${activeId ?? ''}`} fallback={(error, reset) => <RegionFallback region="main" error={error} onRetry={reset} />}>
      <Suspense fallback={<ViewFallback />}>
        <MainView />
      </Suspense>
    </ErrorBoundary>
  );
}

/** The last resort: a crash outside every region replaces the page, not blanks it. */
export function App() {
  return (
    <ErrorBoundary fallback={(error) => <RegionFallback region="app" error={error} retryLabel="Reload page" onRetry={() => location.reload()} className={SHELL_BOX} />}>
      <AppShell />
    </ErrorBoundary>
  );
}

/** The phone menu's drawer: this cc's list, beside the bar of ccs where the menu holds one. Without a sidebar there is no list, and no drawer unless it holds the bar. */
function MenuDrawer() {
  const open = useStore(uiStore, (s) => s.sidebarOpen);
  const instant = useStore(uiStore, (s) => s.sidebarInstant);
  const withBar = useMenuBar() !== null;
  const sidebarless = useSidebarless();
  if (sidebarless && !withBar) return null;
  const list = sidebarless ? <p className="px-4 pt-14 text-sm text-muted-foreground">This cc shows one session, so it has no list.</p> : (
    <ErrorBoundary fallback={sidebarFallback()}>
      <AppSidebar mobile />
    </ErrorBoundary>
  );
  return (
    <Sheet open={open} onOpenChange={(o) => { if (o) openSidebar(); else closeSidebarOnMobile(); }}>
      <SheetContent side="left" instant={instant} className="w-[88%] max-w-sm gap-0 p-0 md:hidden" onOpenAutoFocus={focusContent} onEscapeKeyDown={keepFilterEscape}>
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        {withBar ? (
          <div className="flex min-h-0 flex-1">
            <MenuBar />
            <div className="min-w-0 flex-1">{list}</div>
          </div>
        ) : list}
      </SheetContent>
    </Sheet>
  );
}

/** This cc's own page: its sidebar, the routed view and the plugin column. Hidden, still laid out, while another cc is shown over it. */
function OwnPage() {
  const hidden = useStore(selectedStore, (s) => s.id !== null);
  const columnFull = useStore(dockModeStore, (s) => s.mode === 'full');
  const sidebarless = useSidebarless();
  return (
    <div className={cn('flex min-w-0 flex-1', hidden && HIDDEN_PAGE)} inert={hidden} data-own-page>
      {/* Focus mode (a headless run, a `--replay`, or a `?focus=<sid>` page): one session, no sidebar to pick another. */}
      {!sidebarless && (
        <div className="hidden shrink-0 md:flex">
          <ErrorBoundary fallback={sidebarFallback('w-72 flex-none border-r border-sidebar-border bg-sidebar')}>
            <AppSidebar />
          </ErrorBoundary>
        </div>
      )}
      <MenuDrawer />
      <div className="flex min-w-0 flex-1 flex-col">
        <ResumeBanner />
        <div className="flex min-h-0 min-w-0 flex-1">
          {/* Hidden, still mounted, while the plugin column fills the row (a split too narrow to fit shows over the session). */}
          <div className="contents" hidden={columnFull}>
            <MainPane />
          </div>
          <PluginView />
        </div>
      </div>
    </div>
  );
}

function AppShell() {
  const theme = useStore(themeStore, (s) => s.resolved);
  const sidebarPage = useSidebarPage();
  return (
    <TooltipProvider delayDuration={400}>
      {/* Positioned: the backstop clip for an absolutely positioned box that no positioned pane or wrapper captures, so none can lengthen the page. */}
      <div className={`relative flex ${SHELL_BOX} overflow-hidden bg-background`}>
        {sidebarPage ? <SidebarPage /> : (
          <>
            <ServerColumn />
            {/* Positioned: the servers' pages fill it, over this cc's own. */}
            <div className="relative flex min-w-0 flex-1">
              <OwnPage />
              <ServerFrames />
            </div>
          </>
        )}
      </div>
      <LazyDialogsHost />
      <ConfirmHost />
      <OpenWithHost />
      <ToastHost theme={theme} position="top-right" offset={TOAST_OFFSET_DESKTOP} mobileOffset={TOAST_OFFSET} richColors closeButton />
    </TooltipProvider>
  );
}
