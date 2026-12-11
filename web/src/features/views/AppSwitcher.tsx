// The switcher between Code Conductor and plugin frontends. Its menu is a filter, Conductor, then the apps
// by section (appMenu.ts: Pinned, Recent, one group per plugin category, Other; pins and recents in appPrefs.ts).
// Two families of entry point, in the slots switcherSlots names for the column's
// mode (dockModeStore), the breakpoint and whether a sidebar mounts:
// - the sidebar's Apps button (AppsButton), in every mode whenever a sidebar mounts:
//   the desktop column's or the phone drawer's header;
// - at most one title switcher: the plugin column's bar while it shows a plugin at
//   split or full width, else, with no sidebar (focus mode), the session header's title.
// Every other slot, and every slot until an enabled plugin contributes a frontend,
// renders its plain title (or, for the button, nothing). The catalog is read by the plugin column (PluginView),
// never here. A plugin with a resident (keep-alive) frame is labelled "(running)":
// its page keeps going — possibly with the microphone open — while you're elsewhere.
import * as React from 'react';
import { ChevronDownIcon, ChevronsUpDownIcon, LayoutGridIcon, PinIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { LogoSmall } from '@/components/logo/Logo';
import { useSignal, useStore } from '@/state/createStore';
import { useRoute } from '@/state/route';
import { useSidebarless } from '@/state/focus';
import { useSidebarPage } from '@/state/embed';
import { closeSidebarOnMobile } from '@/app/ui';
import { COARSE_QUERY, useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import { cn } from '@/lib/utils';
import { Hint } from '@/features/sidebar/rows';
import { appLabel, catalogStore, pluginFrames, residentSignal, RESIDENT_SUFFIX, type PluginRow } from './plugins';
import { shownApp, switcherSlots, type SwitcherSlot } from './dockLayout';
import { closeToConductor, dockModeStore, dockStore, selectApp } from './dock';
import { PluginIcon } from './PluginIcon';
import { buildAppMenu } from './appMenu';
import { appPrefsStore, recordRecentApp, togglePin } from './appPrefs';

/** The Conductor entry's value in the switcher's radio group; no plugin id is empty. */
const CONDUCTOR = '';

/** Back to Conductor: the one full close — no plugin docked or in full, and the active session. */
export function exitToConductor() {
  closeToConductor();
  closeSidebarOnMobile();
}

type Switcher = { apps: PluginRow[]; current: PluginRow | null; currentId: string | null; live: Set<string>; desktop: boolean };

/** The switcher's state while `slot` is one of the slots that render a switcher and a plugin contributes a frontend, else null. */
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
  if (!apps.length || !switcherSlots(mode, desktop, sidebarless).includes(slot)) return null;
  const currentId = shownApp({ desktop, view: route.view, routePluginId: route.pluginId, catalogIds: apps.map((p) => p.id), dockId });
  return { apps, current: apps.find((p) => p.id === currentId) ?? null, currentId, live: new Set(pluginFrames.residentIds()), desktop };
}

/** Radix moves focus to an item on mouse move and to the content on leave; while the filter holds focus, neither may. */
const keepFilterFocus = (filterRef: React.RefObject<HTMLInputElement | null>) => (e: React.SyntheticEvent) => {
  if (document.activeElement === filterRef.current) e.preventDefault();
};

const APP_ITEM = '[role="menuitemradio"][data-app-id]';

/** The menu's body: the filter, Conductor, then the sections. Mounted by Radix per open, so the filter starts empty each time. */
function AppsMenuBody({ s, filterRef, switched }: { s: Switcher; filterRef: React.RefObject<HTMLInputElement | null>; switched: React.RefObject<boolean> }) {
  const { apps, current, currentId, live, desktop } = s;
  const [query, setQuery] = React.useState('');
  const { pins, recents } = useStore(appPrefsStore, (p) => p);
  const menu = React.useMemo(() => buildAppMenu({ apps, pins, recents, query }), [apps, pins, recents, query]);
  const headingId = React.useId();
  const refocus = React.useRef<string | null>(null);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const value = current?.id ?? CONDUCTOR;
  const hold = keepFilterFocus(filterRef);
  // After a keyboard pin the entry has moved to another section: focus follows it.
  React.useEffect(() => {
    if (refocus.current === null) return;
    bodyRef.current?.querySelector<HTMLElement>(`[data-app-id="${CSS.escape(refocus.current)}"]`)?.focus();
    refocus.current = null;
  });
  const content = () => bodyRef.current?.closest<HTMLElement>('[role="menu"]') ?? null;
  const onFilterKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // A printable key is the filter's, never Radix's typeahead.
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const root = content();
      (root?.querySelector<HTMLElement>(APP_ITEM) ?? root?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      content()?.querySelector<HTMLElement>(APP_ITEM)?.click();
    }
  };
  const onConductorKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    filterRef.current?.focus();
  };
  const select = (p: PluginRow) => { if (currentId !== p.id) { switched.current = true; recordRecentApp(p.id); selectApp(p.id, desktop); } };
  const onAppKeyDown = (e: React.KeyboardEvent, p: PluginRow) => {
    if (!(e.altKey && e.code === 'KeyP') || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    refocus.current = p.id;
    togglePin(p.id);
  };
  return (
    <div ref={bodyRef}>
      <div className="sticky top-0 z-10 -mx-1 bg-popover p-1">
        <Input
          ref={filterRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onFilterKeyDown}
          aria-label="Filter apps"
          placeholder="Filter apps…"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          className="h-8"
        />
      </div>
      <DropdownMenuLabel>Apps</DropdownMenuLabel>
      {/* The checked entry is the plugin on screen, full or split (Conductor while none, or the route names an unlisted plugin). Picking the shown plugin, or Conductor from Conductor, changes nothing; picking Conductor while the route names an unlisted plugin leaves its view. */}
      <DropdownMenuRadioGroup value={value}>
        <DropdownMenuRadioItem value={CONDUCTOR} onSelect={() => { if (currentId) exitToConductor(); }} onKeyDown={onConductorKeyDown} onPointerMove={hold} onPointerLeave={hold} className="hover:bg-accent">
          <LogoSmall className="size-4" />
          <span className="flex-1">Conductor</span>
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      {menu.noMatch && <div className="px-2 py-1.5 text-sm text-muted-foreground">No matching apps</div>}
      {menu.sections.map((section, i) => (
        <React.Fragment key={section.key}>
          {i > 0 && <DropdownMenuSeparator />}
          <DropdownMenuRadioGroup value={value} aria-labelledby={section.label ? `${headingId}-${section.key}` : undefined}>
            {section.label && <DropdownMenuLabel id={`${headingId}-${section.key}`}>{section.label}</DropdownMenuLabel>}
            {section.apps.map((p) => {
              const pinned = pins.includes(p.id);
              const label = appLabel(p);
              return (
                <div key={p.id} role="none" className="group relative flex items-center">
                  <DropdownMenuRadioItem
                    value={p.id}
                    onSelect={() => select(p)}
                    onKeyDown={(e) => onAppKeyDown(e, p)}
                    onPointerMove={hold}
                    onPointerLeave={hold}
                    aria-keyshortcuts="Alt+P"
                    data-app-id={p.id}
                    className="min-w-0 flex-1 pr-8 hover:bg-accent"
                  >
                    <PluginIcon icon={p.icon} />
                    <span className="flex-1 truncate">{label + (live.has(p.id) ? RESIDENT_SUFFIX : '')}</span>
                  </DropdownMenuRadioItem>
                  <button
                    type="button"
                    tabIndex={-1}
                    data-app-pin={p.id}
                    aria-label={`${pinned ? 'Unpin' : 'Pin'} ${label}`}
                    aria-pressed={pinned}
                    title="Pin (Alt+P)"
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => togglePin(p.id)}
                    className={cn('absolute right-1 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent-foreground/10 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100', pinned ? 'opacity-100' : 'opacity-0')}
                  >
                    <PinIcon className={cn('size-3.5', pinned && 'fill-current')} />
                  </button>
                </div>
              );
            })}
          </DropdownMenuRadioGroup>
        </React.Fragment>
      ))}
    </div>
  );
}

/** The dropdown around a trigger `children`: the filter, Conductor, then the apps by section. */
function SwitcherMenu({ s, align = 'start', hint, focusColumnOnSwitch, open, onOpenChange, triggerProps, children }: {
  s: Switcher; align?: 'start' | 'end'; /** A tooltip on the trigger. */ hint?: string;
  /** After a pick that changes the shown plugin, focus goes to the plugin column's title switcher instead of back to the trigger, which sits outside the column (where the full view's Escape does not collapse). */
  focusColumnOnSwitch?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void;
  triggerProps?: React.ComponentProps<typeof DropdownMenuTrigger>; children: React.ReactNode;
}) {
  const filterRef = React.useRef<HTMLInputElement>(null);
  const coarse = useMediaQuery(COARSE_QUERY);
  const switched = React.useRef(false);
  const trigger = <DropdownMenuTrigger asChild {...triggerProps}>{children}</DropdownMenuTrigger>;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      {hint ? <Hint label={hint}>{trigger}</Hint> : trigger}
      <DropdownMenuContent
        align={align}
        className="w-56 max-w-(--radix-dropdown-menu-content-available-width) pt-0"
        // No top padding: the filter's sticky wrapper brings its own, so it covers the whole strip above the filter while content scrolls.
        // A touch device keeps Radix's focus on the content: focusing the filter would raise the on-screen keyboard. Focus moves inside the content, so the trap still arms.
        onOpenAutoFocus={(e) => { if (!coarse) { e.preventDefault(); filterRef.current?.focus(); } }}
        onCloseAutoFocus={(e) => {
          const moved = switched.current;
          switched.current = false;
          if (!focusColumnOnSwitch || !moved) return;
          const target = document.querySelector<HTMLElement>('[data-plugin-column] [data-app-switcher]');
          if (target) { e.preventDefault(); target.focus(); }
        }}
      >
        <AppsMenuBody s={s} filterRef={filterRef} switched={switched} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The Conductor ↔ plugin dropdown as a title in the column's bar (the `pane` slot) while it is a switcher slot and a plugin contributes a frontend, else `fallback` (the plain title). */
export function AppSwitcher({ slot, title, fallback, className }: {
  slot: 'pane'; title: React.ReactNode; fallback: React.ReactNode; className?: string;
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
        </span>
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </SwitcherMenu>
  );
}

/** The sidebar header's Apps button (the `sidebar` or `drawer` slot): the same menu, in every dock state, while a plugin contributes a frontend; nothing otherwise. Its menu opens aligned to the button's right edge, over the sidebar. */
export function AppsButton({ slot }: { slot: 'sidebar' | 'drawer' }) {
  const s = useSwitcher(slot);
  if (!s) return null;
  return (
    <SwitcherMenu s={s} align="end" hint="Switch app" focusColumnOnSwitch>
      <Button variant="ghost" size="icon-sm" aria-label="Switch app" data-app-switcher className="text-muted-foreground hover:text-foreground">
        <LayoutGridIcon />
      </Button>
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
