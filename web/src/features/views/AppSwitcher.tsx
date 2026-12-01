// The switcher between Code Conductor and plugin frontends. One shows at a time,
// in the slot switcherSlot names for the column's mode (dockModeStore), the
// breakpoint and whether a sidebar mounts: the plugin column's bar while it shows
// a plugin at split or full width; else the desktop sidebar's or the phone
// drawer's header; else, with no sidebar (focus mode), the session header's title.
// Every other slot, and every slot until an enabled plugin contributes a frontend,
// renders its plain title. The catalog is read by the plugin column (PluginView),
// never here. A plugin with a resident (keep-alive) frame is labelled "(running)":
// its page keeps going — possibly with the microphone open — while you're elsewhere.
import * as React from 'react';
import { ChevronDownIcon, ChevronsUpDownIcon } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { LogoSmall } from '@/components/logo/Logo';
import { useSignal, useStore } from '@/state/createStore';
import { useRoute } from '@/state/route';
import { useSidebarless } from '@/state/focus';
import { useSidebarPage } from '@/state/embed';
import { closeSidebarOnMobile } from '@/app/ui';
import { useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import { cn } from '@/lib/utils';
import { appLabel, catalogStore, pluginFrames, residentSignal, RESIDENT_SUFFIX, type PluginRow } from './plugins';
import { shownApp, switcherSlot, type SwitcherSlot } from './dockLayout';
import { closeToConductor, dockModeStore, dockStore, selectApp } from './dock';
import { PluginIcon } from './PluginIcon';

/** The Conductor entry's value in the switcher's radio group; no plugin id is empty. */
const CONDUCTOR = '';

/** Back to Conductor: the one full close — no plugin docked or in full, and the active session. */
export function exitToConductor() {
  closeToConductor();
  closeSidebarOnMobile();
}

type Switcher = { apps: PluginRow[]; current: PluginRow | null; currentId: string | null; live: Set<string>; desktop: boolean };

/** The switcher's state while `slot` is the one switcher's slot and a plugin contributes a frontend, else null. */
function useSwitcher(slot: SwitcherSlot): Switcher | null {
  const apps = useStore(catalogStore, (s) => s.apps);
  const route = useRoute();
  const dockId = useStore(dockStore, (s) => s.id);
  const mode = useStore(dockModeStore, (s) => s.mode);
  const desktop = useMediaQuery(WIDE_QUERY);
  const sidebarless = useSidebarless();
  const page = useSidebarPage();
  useSignal(residentSignal);
  // The sidebar page lists the plugins' entries only when it hands full-page destinations to the host; nothing is shown or docked in it, so no entry is checked.
  if (page) return apps.length && page.hostViews && slot === 'sidebar' ? { apps, current: null, currentId: null, live: new Set(), desktop } : null;
  if (!apps.length || switcherSlot(mode, desktop, sidebarless) !== slot) return null;
  const currentId = shownApp({ desktop, view: route.view, routePluginId: route.pluginId, catalogIds: apps.map((p) => p.id), dockId });
  return { apps, current: apps.find((p) => p.id === currentId) ?? null, currentId, live: new Set(pluginFrames.residentIds()), desktop };
}

/** The dropdown around a trigger `children`: Conductor, then every listed app. */
function SwitcherMenu({ s, open, onOpenChange, triggerProps, children }: {
  s: Switcher; open?: boolean; onOpenChange?: (open: boolean) => void;
  triggerProps?: React.ComponentProps<typeof DropdownMenuTrigger>; children: React.ReactNode;
}) {
  const { apps, current, currentId, live, desktop } = s;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild {...triggerProps}>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 max-w-(--radix-dropdown-menu-content-available-width)">
        <DropdownMenuLabel>Apps</DropdownMenuLabel>
        {/* The checked entry is the plugin on screen, full or split (Conductor while none, or the route names an unlisted plugin). Picking the shown plugin, or Conductor from Conductor, changes nothing; picking Conductor while the route names an unlisted plugin leaves its view. */}
        <DropdownMenuRadioGroup value={current?.id ?? CONDUCTOR}>
          <DropdownMenuRadioItem value={CONDUCTOR} onSelect={() => { if (currentId) exitToConductor(); }}>
            <LogoSmall className="size-4" />
            <span className="flex-1">Conductor</span>
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {apps.map((p) => (
            <DropdownMenuRadioItem key={p.id} value={p.id} onSelect={() => { if (currentId !== p.id) selectApp(p.id, desktop); }} data-app-id={p.id}>
              <PluginIcon icon={p.icon} />
              <span className="flex-1 truncate">{appLabel(p) + (live.has(p.id) ? RESIDENT_SUFFIX : '')}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The Conductor ↔ plugin dropdown in `slot` while it is the one switcher's slot and a plugin contributes a frontend, else `fallback` (the slot's plain title). */
export function AppSwitcher({ slot, title, subtitle, fallback, className }: {
  slot: SwitcherSlot; title: React.ReactNode; subtitle?: React.ReactNode; fallback: React.ReactNode; className?: string;
}) {
  const s = useSwitcher(slot);
  if (!s) return <>{fallback}</>;
  return (
    <SwitcherMenu s={s}>
      <button
        type="button"
        className={cn('flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left leading-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring', className)}
        aria-label="Switch app"
        data-app-switcher
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold tracking-tight">{s.current ? appLabel(s.current) : title}</span>
          {subtitle && <span className="block truncate text-[11px] text-muted-foreground">{subtitle}</span>}
        </span>
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </SwitcherMenu>
  );
}

/**
 * The session header's title as the one switcher (the `header` slot: no sidebar, the column hidden or in the rail),
 * else `fallback` (its plain h1). The h1 stays the session's heading, named by the session title: the trigger is a
 * button inside it whose name is that title (never the plugin's), described by a "Switch app" hint outside the h1.
 * Touch opens on the tap's click, never on finger-down, so a swipe starting on the title (the header's sticky-prompt
 * swipe zone) opens nothing; mouse and keyboard keep Radix's own handling.
 */
export function SessionTitleSwitcher({ title, sessionTitle, fallback }: { title: string; sessionTitle: string; fallback: React.ReactNode }) {
  const s = useSwitcher('header');
  const [open, setOpen] = React.useState(false);
  const touch = React.useRef(false);
  const hintId = React.useId();
  if (!s) return <>{fallback}</>;
  const onPointerDown = (e: React.PointerEvent) => {
    touch.current = e.pointerType !== 'mouse';
    // Skips Radix's own pointerdown toggle (composeEventHandlers honours defaultPrevented).
    if (touch.current) e.preventDefault();
  };
  const onClick = () => {
    if (!touch.current) return;
    touch.current = false;
    setOpen((o) => !o);
  };
  return (
    <>
      <h1 className="flex min-w-0 text-sm font-semibold" title={sessionTitle}>
        <SwitcherMenu s={s} open={open} onOpenChange={setOpen} triggerProps={{ onPointerDown, onClick }}>
          <button
            type="button"
            data-app-switcher
            aria-describedby={hintId}
            className="-mx-1 flex min-w-0 items-center gap-1 rounded-md px-1 text-left outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring"
          >
            <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap">{title}</span>
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </SwitcherMenu>
      </h1>
      <span id={hintId} className="sr-only">Switch app</span>
    </>
  );
}
