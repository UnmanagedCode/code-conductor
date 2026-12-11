// Drives the plugin host the way the app mounts it: the real App, its network
// answered at `fetch`, each frame given a stand-in window that records what the
// host posts to it (happy-dom loads no frame document), and the bridge's route
// messages dispatched as a frame posts them.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { App } from '@/App';
import { appStore } from '@/state/app';
import { settle } from '@/test/settle';
import { syncRoute } from '@/state/route';
import type { Instance } from '@/state/types';
import { uiStore } from '@/app/ui';
import { closeDock } from '../dock';
import { pluginFrames, type PluginRow } from '../plugins';
import { APP_PINS_STORAGE_KEY, APP_RECENTS_STORAGE_KEY, appPrefsStore, readAppPrefs } from '../appPrefs';

export type StatusRow = { state?: string; enabled?: boolean; frontendKeepAlive?: boolean };
/** A status read's answer: a row, an HTTP error status, a rejected fetch, or a 200 whose body does not parse. */
export type Answer = StatusRow | number | 'network' | 'unreadable';
/** What the host posted to a frame, and the target origin of each post. */
export type StandIn = { posted: unknown[]; origins: unknown[] };

export const keepRow = (over: StatusRow = {}): StatusRow => ({ state: 'ready', enabled: true, frontendKeepAlive: true, ...over });
export const plainRow = (over: StatusRow = {}): StatusRow => keepRow({ frontendKeepAlive: false, ...over });
export const navigate = (path: string) => ({ cc: 1, type: 'navigate', path });

/** The session the app has open; Conductor returns to its anchor. */
export const ACTIVE: Instance = { id: 'i1', project: 'p', status: 'idle', sessionId: 'sess-1', mode: 'default' };

/** The network the host talks to; a test changes it between steps. */
export const net = {
  status: {} as Record<string, Answer>,
  catalog: [] as PluginRow[],
  /** Every request, as `<METHOD> <url>`. */
  calls: [] as string[],
  /** When set, POST /start answers with this. */
  heldStart: null as Promise<Response> | null,
  /** When set, POST /start refuses with a 409. */
  refuseStart: false,
  /** A plugin's next status read answers with its entry here, once (see holdStatus). */
  heldStatus: {} as Record<string, Promise<Response>>,
  /** POST /api/links/<route> answers `{status?, json}` from here (route: resolve / query / open); unset answers 404. */
  links: {} as Record<string, (body: any) => { status?: number; json: unknown }>,
  /** Each /api/links call's parsed body, as `[route, body]`. */
  linkCalls: [] as [string, any][],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function answer(url: string, method: string, body?: string): Promise<Response> {
  net.calls.push(`${method} ${url}`);
  const link = /^\/api\/links\/([a-z]+)$/.exec(url);
  if (link) {
    const parsed = body ? JSON.parse(body) : null;
    net.linkCalls.push([link[1], parsed]);
    const a = net.links[link[1]]?.(parsed) ?? { status: 404, json: { error: 'no such route' } };
    return json(a.json, a.status ?? 200);
  }
  if (url === '/api/plugins') return json({ rows: net.catalog });
  if (url === '/api/health') return json({ capabilities: { remoteSystems: true, fuseUnion: true, voice: true }, uiMode: 'full' });
  const m = /^\/api\/plugins\/([^/]+)\/(status|start)$/.exec(url);
  if (!m) return json({});
  const row = net.status[m[1]];
  const held = m[2] === 'status' ? net.heldStatus[m[1]] : undefined;
  if (held) { delete net.heldStatus[m[1]]; return held; }
  if (row === undefined) return json({ error: 'unknown plugin' }, 404);
  if (row === 'network') throw new TypeError('Failed to fetch');
  if (row === 'unreadable') return new Response('', { status: 200 });
  if (typeof row === 'number') return json({ error: `HTTP ${row}` }, row);
  if (m[2] === 'status') return json({ name: m[1], ...row });
  if (net.heldStart) return net.heldStart;
  if (net.refuseStart) return json({ error: 'plugin is disabled' }, 409);
  row.state = 'ready';
  return json({ state: 'ready' });
}

/** A fresh network, the URL at `url`, the drawer closed and one live session selected. */
export function resetHost(url = '/') {
  net.status = {};
  net.catalog = [];
  net.calls = [];
  net.heldStart = null;
  net.refuseStart = false;
  net.heldStatus = {};
  net.links = {};
  net.linkCalls = [];
  localStorage.removeItem(APP_PINS_STORAGE_KEY);
  localStorage.removeItem(APP_RECENTS_STORAGE_KEY);
  appPrefsStore.set(readAppPrefs());
  vi.stubGlobal('fetch', vi.fn((url: string, opts: RequestInit = {}) => answer(url, opts.method ?? 'GET', opts.body as string | undefined)));
  history.replaceState(null, '', url);
  syncRoute();
  uiStore.set({ sidebarOpen: false });
  appStore.set({
    connection: 'open', everDropped: false, activeId: ACTIVE.id, sidebarStatus: null,
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [ACTIVE],
  });
}

/** Ends every frame through the host's own paths: leaving the view, then an evicting action naming each resident plugin. The route returns to the session and the dock is closed, so the next test's reset does not leave a plugin view the dock would park. */
export async function endHost() {
  pluginFrames.leave();
  history.replaceState(null, '', '/');
  syncRoute();
  closeDock();
  await act(async () => { await pluginFrames.reconcile({ action: 'restart', ids: pluginFrames.residentIds() }); });
  vi.unstubAllGlobals();
}

export async function mountApp() {
  render(<App />);
  await settle();
}

/** Holds plugin `id`'s next status read until the returned release answers it with `row`. */
export function holdStatus(id: string): (row: StatusRow) => Promise<void> {
  let release!: (r: Response) => void;
  net.heldStatus[id] = new Promise((r) => { release = r; });
  return async (row) => {
    await act(async () => { release(json({ name: id, ...row })); });
    await settle();
  };
}

/** Sets the hash as a link or the address bar does, and lets the host follow. */
export async function go(hash: string) {
  location.hash = hash;
  await settle();
}

export const pluginView = () => document.querySelector('[data-view="plugin"]') as HTMLElement;
export const viewOpen = () => pluginView().getAttribute('aria-hidden') === 'false';
export const residentFrame = (id: string) => document.querySelector(`iframe[data-plugin-frame="resident"][data-plugin-id="${id}"]`) as HTMLIFrameElement | null;
export const sharedFrame = () => document.querySelector('iframe[data-plugin-frame="shared"]') as HTMLIFrameElement | null;
/** The frames in the plugin view that are not hidden. */
export const shownFrames = () => [...pluginView().querySelectorAll('iframe')].filter((f) => !f.hidden);

/** Pins a stand-in window on `frame`. */
export function standInWindow(frame: HTMLIFrameElement): StandIn {
  const win = { posted: [] as unknown[], origins: [] as unknown[], postMessage(m: unknown, origin?: unknown) { win.posted.push(m); win.origins.push(origin); } };
  Object.defineProperty(frame, 'contentWindow', { value: win, configurable: true });
  return win;
}

/** `from`'s frame posts `data` to the app, as a same-origin page does. */
export function postFrom(from: StandIn, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, origin: location.origin, source: from as unknown as Window }));
  });
}

/** The bridge in `from`'s frame reports its route, as a plugin page's own navigation does. */
export const postRoute = (from: StandIn, path: string) => postFrom(from, { cc: 1, type: 'route', path });

// ── the plugin dock (the desktop column beside the session) ─────────────────

export const column = () => document.querySelector('[data-plugin-column]') as HTMLElement | null;
export const host = () => document.querySelector('[data-plugin-host]') as HTMLElement | null;
/** The `aria-label` of every button in the plugin column, in DOM order. */
export const columnButtons = () => [...(column()?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label'));
/** Clicks the column button named `label`, asserted present. */
export async function pressColumn(label: string) {
  const b = column()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;
  expect(b, `the column's "${label}" control`).not.toBeNull();
  await act(async () => { fireEvent.click(b!); });
  await settle();
}
/** The session view is mounted and no `[hidden]` ancestor hides it. */
export const sessionShown = () => {
  const s = document.querySelector('[data-view="session"]');
  return s !== null && s.closest('[hidden]') === null;
};
export const dockHandle = () => document.querySelector('[role="separator"][aria-label="Resize plugin dock"]') as HTMLElement | null;

/** A drag of the handle by `dx` px: down, one move, up. */
export function dragBy(el: HTMLElement, dx: number) {
  act(() => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500, pointerId: 1 }));
    el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: 500 + dx, pointerId: 1 }));
  });
  act(() => {
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: 500 + dx, pointerId: 1 }));
  });
}

type Observed = { cb: (entries: unknown[]) => void; targets: Set<Element> };
const observed: Observed[] = [];

/** Replaces happy-dom's ResizeObserver (whose observe never calls back) with one `emitWidth` drives; `endHost` unstubs it. */
export function stubResizeObserver() {
  observed.length = 0;
  vi.stubGlobal('ResizeObserver', class {
    private rec: Observed;
    constructor(cb: (entries: unknown[]) => void) { this.rec = { cb, targets: new Set() }; observed.push(this.rec); }
    observe(el: Element) { this.rec.targets.add(el); }
    unobserve(el: Element) { this.rec.targets.delete(el); }
    disconnect() { this.rec.targets.clear(); }
  });
}

/** The main row (the plugin column's parent) reports a content width of `px`. */
export function emitWidth(px: number) {
  const row = column()?.parentElement;
  act(() => {
    for (const o of observed) if (row && o.targets.has(row)) o.cb([{ target: row, contentRect: { width: px } }]);
  });
}

// ── the app switchers (Radix DropdownMenus in two families: the title switcher, the plugin column's bar (`pane`) or in focus mode a top-level session's title (`header`); and the sidebar's Apps button, in the desktop column or the phone drawer) ──

/** The sidebar column outside the phone drawer. */
export const sidebar = () => [...document.querySelectorAll('[data-sidebar]')].find((e) => !e.closest('[data-slot="sheet-content"]')) as HTMLElement;
/** Every switcher trigger in the page, CSS-hidden copies counted (happy-dom applies no stylesheet). */
const triggers = () => [...document.querySelectorAll<HTMLElement>('[data-app-switcher]')];
/** The sidebar's Apps button (the desktop column's or the open drawer's), or null; asserts there is at most one in the page. */
export const sidebarApps = () => {
  const all = triggers().filter((t) => t.closest('[data-sidebar]'));
  expect(all.length, 'at most one sidebar Apps button in the page').toBeLessThanOrEqual(1);
  return all[0] ?? null;
};
/** The title switcher (the bar's or the focus session header's), or null; asserts there is at most one in the page. */
export const titleSwitcher = () => {
  const all = triggers().filter((t) => !t.closest('[data-sidebar]'));
  expect(all.length, 'at most one title switcher in the page').toBeLessThanOrEqual(1);
  return all[0] ?? null;
};
/** The app switcher's trigger wherever it shows: the title switcher if there is one, else the sidebar's Apps button. Asserts at most one of each family. */
export const switcher = () => {
  const title = titleSwitcher();
  const button = sidebarApps();
  return title ?? button;
};

/** Which family a trigger is taken from: the sidebar's Apps button, or the title switcher; unset, the title switcher if any. */
export type SwitcherFrom = { from?: 'sidebar' | 'title' };
const triggerFrom = (o?: SwitcherFrom) => (o?.from === 'sidebar' ? sidebarApps() : o?.from === 'title' ? titleSwitcher() : switcher());

/** Opens a switcher's menu (focus + ArrowDown, as Radix opens on a keyboard press) and returns it. Unset `from` takes the title switcher, else the Apps button; with the wanted trigger absent from the page it opens the drawer first (a phone's Apps button on a session lives there). While it is open Radix hides the rest from role queries. */
export async function openSwitcher(o?: SwitcherFrom): Promise<HTMLElement> {
  if (!triggerFrom(o) && o?.from !== 'title' && !uiStore.get().sidebarOpen) {
    await act(async () => { uiStore.set({ sidebarOpen: true }); });
    await settle();
  }
  const trigger = triggerFrom(o);
  expect(trigger, 'the app switcher').not.toBeNull();
  await act(async () => { trigger!.focus(); fireEvent.keyDown(trigger!, { key: 'ArrowDown' }); });
  await settle();
  return screen.getByRole('menu');
}
export async function closeSwitcher() {
  await act(async () => { fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' }); });
  await settle();
}
/** The menu's entries in order, whatever their item role: Conductor, then one per plugin. */
export const switcherEntries = (menu: HTMLElement) => [...menu.querySelectorAll('[role^="menuitem"]')] as HTMLElement[];
/** An entry's plugin id; the Conductor entry carries none. */
export const entryId = (e: HTMLElement) => e.getAttribute('data-app-id') ?? 'conductor';
/** The ids of the entries marked current. */
export const checkedApps = (menu: HTMLElement) => switcherEntries(menu).filter((e) => e.getAttribute('aria-checked') === 'true').map(entryId);
/** The ids of the checked entries, read by opening and closing the menu. */
export async function checkedNow(o?: SwitcherFrom): Promise<string[]> {
  const menu = await openSwitcher(o);
  const out = checkedApps(menu);
  await closeSwitcher();
  return out;
}
/** Picks the entry `id` ('conductor' for Conductor) from the switcher (`from` as for `openSwitcher`). */
export async function pickApp(id: string, o?: SwitcherFrom) {
  const menu = await openSwitcher(o);
  const entry = switcherEntries(menu).find((e) => entryId(e) === id);
  expect(entry, `the switcher's "${id}" entry`).toBeTruthy();
  await act(async () => { fireEvent.click(entry!); });
  await settle();
}

// ── the dock fixture shared by the dock suites ──────────────────────────────

/** Two apps, one plain and one keep-alive, in catalog order. */
export const DOCK_CATALOG: PluginRow[] = [
  { id: 'alpha', name: 'Alpha', enabled: true, hasFrontend: true, frontendKeepAlive: false, state: 'ready' },
  { id: 'beta', name: 'Beta', enabled: true, hasFrontend: true, frontendKeepAlive: true, state: 'ready' },
];

/** Plugin `id` in split: picked (the full view, with nothing remembered), then Dock to side. */
export async function dockSplit(id: string) {
  await pickApp(id);
  await pressColumn('Dock to side');
  expect(viewOpen(), `fixture check: ${id} split, its section shown`).toBe(true);
  expect(sessionShown(), `fixture check: ${id} split, beside the session`).toBe(true);
}
