// The plugin dock in a real browser, with two probe plugins (one keep-alive,
// one plain): the desktop column right of the session whose width is its mode
// (hidden, a split beside the transcript, a rail, the whole row), the one mode
// toggle and Collapse (Close plugin below md) in its header strip, the handle's drag clamps, reset and keys, Back and Escape
// from the full view, a window too narrow for a split, a reload, a session
// width (handle drags) beside it, a toast beside the strip, and the phone layout
// without it. A reload of a probe page makes a new nonce, so every "same page"
// check fails on one. The bodies are shared by the spec files; this module
// declares no tests.
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { api, spawnSession } from './harness/api.ts';
import { installProbePlugin, probeFrame, readProbe, readWidth, widthIs, type Probe, type ProbePlugin } from './harness/pluginProbe.ts';
import { next } from './flows/ui.ts';
import { dragSessionHandle, dragToLimit, parkPointer, sessionHandle, setWidth, widthToggle } from './session-width.shared.ts';
import { SESSION_WIDTH_GUTTER, SESSION_WIDTH_SNAPS } from '../src/app/sessionWidthScale.ts';
import { DOCK_PANEL_DEFAULT_WIDTH, DOCK_PANEL_MIN_WIDTH, DOCK_RAIL_WIDTH, DOCK_TRANSCRIPT_MIN_WIDTH } from '../src/features/views/dockLayout.ts';
import { RESIZE_KEY_STEP } from '../src/lib/useResizableWidth.ts';
import { TOAST_EDGE_GAP } from '../src/ui/toastLayout.ts';

type Args = { page: Page; cc: Cc };
type Box = { x: number; y: number; width: number; height: number };

export const KEEP: ProbePlugin = { id: 'dock-keep', name: 'Dock keep', keepAlive: true };
export const PLAIN: ProbePlugin = { id: 'dock-plain', name: 'Dock plain', keepAlive: false };
// DOCK_STORAGE_KEY (web/src/features/views/dock.ts).
const DOCK_KEY = 'code-conductor:plugin-dock';
// DOCK_COLLAPSED_STORAGE_KEY (web/src/features/views/dock.ts).
const COLLAPSED_KEY = 'code-conductor:plugin-dock-collapsed';
const W = 520;
/** Window widths on the desktop project: the main row (window − the default sidebar) fits no split, a clamped W, and W. */
const NO_SPLIT = 900;
const CLAMPED = 1100;
const ROOMY = 1440;

/** Installs both probe plugins on this spec's cc. */
export async function installProbes(cc: Cc): Promise<void> {
  for (const p of [KEEP, PLAIN]) await installProbePlugin(cc, p);
}

const isDesktop = () => test.info().project.name === 'desktop';
const desktopOnly = () => test.skip(!isDesktop(), 'the dock is a desktop-layout feature');
const label = (flow: string) => `dock-${flow}-${test.info().project.name}`;

const column = (page: Page) => page.locator('[data-plugin-column]');
const section = (page: Page) => page.locator('section[data-view="plugin"]');
const header = (page: Page) => section(page).locator('header');
/** The strip's title: the app switcher while it shows there, else a plain heading. */
const title = (page: Page) => header(page).locator('[data-plugin-title]');
/** The column's mode toggle named `name`, in its header strip. */
const toggle = (page: Page, name: 'Dock to side' | 'Expand to full view') => header(page).getByRole('button', { name, exact: true });
const handle = (page: Page) => page.getByRole('separator', { name: 'Resize plugin dock' });
const main = (page: Page) => page.locator('main').first();
const desktopSidebar = (page: Page) => page.locator('[data-sidebar]:visible');
const historyLength = (page: Page) => page.evaluate(() => history.length);
const storedDock = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), DOCK_KEY);
const framePath = (page: Page, id: string) => {
  const f = probeFrame(page, id);
  return f ? new URL(f.url()).pathname : null;
};

async function boxOf(l: Locator, what: string): Promise<Box> {
  const b = await l.boundingBox();
  expect(b, `${what} has a box`).not.toBeNull();
  return b!;
}
const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;

/** A session of its own, open, with the switcher listing the probes. */
async function onSession(page: Page, cc: Cc, flow: string): Promise<string> {
  const { sessionId } = await spawnSession(cc, label(flow));
  await page.goto(`/#session=${sessionId}`);
  if (isDesktop()) await expect(desktopSidebar(page).getByRole('button', { name: 'Switch app' }), 'fixture check: the catalog loaded').toBeVisible();
  return sessionId;
}

/** Waits until plugin `id`'s page answers, and returns its counters. */
async function loaded(page: Page, id: string, what: string): Promise<Probe> {
  await expect.poll(async () => (await readProbe(page, id).catch(() => null))?.nonce ?? null, { message: `${what}: ${id}'s page loaded`, timeout: 20_000 }).not.toBeNull();
  return (await readProbe(page, id))!;
}

/** Split: the plugin section shown beside the session. */
async function expectSplit(page: Page, what: string) {
  await expect(section(page), `${what}: the plugin section`).toBeVisible();
  await expect(main(page), `${what}: beside the session`).toBeVisible();
}
/** Nothing selected: the column hidden, the session alone. */
async function expectHidden(page: Page, what: string) {
  await expect(section(page), `${what}: no plugin section`).toBeHidden();
  await expect(column(page), `${what}: the column hidden`).toHaveAttribute('data-dock-mode', 'hidden');
}

/** Escape with the pointer clear of every tooltip (a closing tooltip takes the Escape). */
async function escape(page: Page) {
  await parkPointer(page);
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
}

/** A real mouse drag of the dock handle by `dx` px, from its centre. */
async function dragHandle(page: Page, dx: number) {
  const h = await boxOf(handle(page), 'the dock handle');
  const x = h.x + h.width / 2;
  const y = h.y + h.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 10 });
  await page.mouse.up();
}

/** `p` in split, from the full view a pick opens with the full view remembered: the pick, then Dock to side. */
async function dockSplit(page: Page, p: ProbePlugin) {
  await next.openPlugin(page, p.id);
  await toggle(page, 'Dock to side').click();
  await expect(page).toHaveURL(/#session=/);
  await expectSplit(page, `fixture check: ${p.name} docked`);
}

/** `p` in split at W. */
async function dockSplitAtW(page: Page, p: ProbePlugin) {
  await dockSplit(page, p);
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(DOCK_PANEL_DEFAULT_WIDTH));
  await dragHandle(page, DOCK_PANEL_DEFAULT_WIDTH - W);
  await expect(handle(page), 'fixture check: docked at W').toHaveAttribute('aria-valuenow', String(W));
}

// ── flows ────────────────────────────────────────────────────────────────

export async function toggleGeometryFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F1, F3): the column's header strip above the frame holds its mode toggle left of the switcher (the plugin's name) and Collapse right of it, inside the strip's end: across the row in full, at the default width beside the session in split, and nothing on Conductor.
  desktopOnly();
  await onSession(page, cc, 'geometry');
  const viewport = page.viewportSize()!;
  await expect(column(page).locator('nav'), 'no navigation strip').toHaveCount(0);
  await expectHidden(page, 'on a session');
  expect(Math.abs(right(await boxOf(main(page), 'the session')) - viewport.width), 'the session reaches the viewport edge').toBeLessThanOrEqual(0.5);

  await next.openPlugin(page, PLAIN.id);
  await expect(section(page)).toBeVisible();
  const s = await boxOf(section(page), 'the section');
  const h = await boxOf(header(page), 'the strip');
  expect(Math.abs(h.y - s.y), 'the strip tops the section').toBeLessThanOrEqual(0.5);
  const dock = await boxOf(toggle(page, 'Dock to side'), 'Dock to side');
  expect(dock.y >= h.y - 0.5 && bottom(dock) <= bottom(h) + 0.5 && dock.x >= h.x - 0.5 && right(dock) <= right(h) + 0.5, 'Dock to side sits in the strip').toBe(true);
  const name = await boxOf(title(page), 'the title');
  expect(right(dock), 'full: Dock to side is left of the name').toBeLessThanOrEqual(name.x + 0.5);
  expect(right(name), 'full: the name ends inside the strip').toBeLessThanOrEqual(right(h) + 0.5);
  await expect(header(page).getByRole('button'), 'full: three buttons: the toggle, the switcher and Collapse').toHaveCount(3);
  const fullCollapse = await boxOf(header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }), 'Collapse plugin dock in full');
  expect(fullCollapse.x, 'full: Collapse is right of the name').toBeGreaterThanOrEqual(right(name) - 0.5);
  expect(right(fullCollapse), 'full: Collapse sits inside the strip\'s end').toBeLessThanOrEqual(right(h) + 0.5);
  const f = await boxOf(section(page).locator('iframe:visible'), 'the frame');
  expect(f.y, 'the frame starts below the strip').toBeGreaterThanOrEqual(bottom(h) - 0.5);
  expect(Math.abs(bottom(f) - bottom(s)), 'the frame reaches the section\'s bottom').toBeLessThanOrEqual(0.5);
  expect(Math.abs(right(await boxOf(column(page), 'the column')) - viewport.width), 'full: the column reaches the viewport edge').toBeLessThanOrEqual(0.5);

  await toggle(page, 'Dock to side').click();
  await expect(page).toHaveURL(/#session=/);
  await expectSplit(page, 'docked');
  expect(Math.abs((await boxOf(section(page), 'the section')).width - DOCK_PANEL_DEFAULT_WIDTH), 'split at the default width').toBeLessThanOrEqual(1);
  const col = await boxOf(column(page), 'the column');
  expect(Math.abs(right(await boxOf(main(page), 'the session')) - col.x), 'the session meets the column').toBeLessThanOrEqual(0.5);
  expect(Math.abs(right(col) - viewport.width), 'split: the column reaches the viewport edge').toBeLessThanOrEqual(0.5);
  const sh = await boxOf(header(page), 'the strip in split');
  const expand = await boxOf(toggle(page, 'Expand to full view'), 'Expand to full view');
  expect(expand.y >= sh.y - 0.5 && bottom(expand) <= bottom(sh) + 0.5, 'Expand sits in the strip').toBe(true);
  await expect(header(page).getByRole('button'), 'three buttons: the toggle, the switcher and Collapse').toHaveCount(3);
  const collapseBox = await boxOf(header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }), 'Collapse plugin dock');
  const sname = await boxOf(title(page), 'the title in split');
  expect(right(expand), 'split: Expand to full view is left of the name').toBeLessThanOrEqual(sname.x + 0.5);
  expect(right(sname), 'split: the name ends inside the strip').toBeLessThanOrEqual(right(sh) + 0.5);
  expect(collapseBox.x, 'split: Collapse is right of the name').toBeGreaterThanOrEqual(right(sname) - 0.5);
  expect(right(collapseBox), 'split: Collapse sits inside the strip\'s end').toBeLessThanOrEqual(right(sh) + 0.5);

  await next.leavePlugin(page);
  await expectHidden(page, 'Conductor');
  expect(Math.abs(right(await boxOf(main(page), 'the session')) - viewport.width), 'the session reaches the viewport edge again').toBeLessThanOrEqual(0.5);
}

/** Full → split → full → split for probe `p`, all one page load. */
export function noReloadFlow(p: ProbePlugin) {
  return async ({ page, cc }: Args): Promise<void> => {
    // Invariant (F1): Dock to side and Expand to full view never reload the plugin's page.
    desktopOnly();
    await onSession(page, cc, `noreload-${p.id}`);
    await next.openPlugin(page, p.id);
    const { nonce } = await loaded(page, p.id, 'full view');

    await toggle(page, 'Dock to side').click();
    await expect(page).toHaveURL(/#session=/);
    await expectSplit(page, 'docked');
    expect((await readProbe(page, p.id))?.nonce, 'docked: the same page').toBe(nonce);

    await toggle(page, 'Expand to full view').click();
    await expect(page).toHaveURL(new RegExp(`#plugin/${p.id}/$`));
    await expect(main(page), 'the session view is gone').toHaveCount(0);
    expect((await readProbe(page, p.id))?.nonce, 'expanded: the same page').toBe(nonce);

    await toggle(page, 'Dock to side').click();
    await expect(page).toHaveURL(/#session=/);
    await expectSplit(page, 'docked again');
    expect((await readProbe(page, p.id))?.nonce, 'docked again: the same page').toBe(nonce);
  };
}

export async function fullCollapseFlow({ page, cc }: Args): Promise<void> {
  // Invariant: Collapse in the full view docks the plugin as the rail beside the session on the same page, keeping the full mode remembered; Escape does the same from the page's chrome but never from inside the plugin's page; Expand gives split, and a pick from Conductor still opens the full view.
  desktopOnly();
  await onSession(page, cc, 'fullcollapse');
  await next.openPlugin(page, PLAIN.id);
  const { nonce } = await loaded(page, PLAIN.id, 'full view');
  const collapse = header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true });
  const rail = column(page).getByRole('button', { name: 'Expand plugin dock', exact: true });

  await collapse.click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  await expect(page).toHaveURL(/#session=/);
  await expect(main(page), 'beside the session').toBeVisible();
  expect((await readProbe(page, PLAIN.id))?.nonce, 'collapsed: the same page').toBe(nonce);
  expect((await storedDock(page))?.mode, 'the full mode stays remembered').toBe('full');

  await rail.click();
  await expectSplit(page, 'Expand');
  expect((await readProbe(page, PLAIN.id))?.nonce, 'expanded: the same page').toBe(nonce);

  await next.leavePlugin(page);
  await expectHidden(page, 'Conductor');
  await next.openPlugin(page, PLAIN.id);
  await expect(page, 'a pick from Conductor opens full again').toHaveURL(new RegExp(`#plugin/${PLAIN.id}/$`));

  // Escape from the page's chrome collapses; inside the plugin's page it never reaches cc.
  await loaded(page, PLAIN.id, 'full view again');
  await probeFrame(page, PLAIN.id)!.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  await page.keyboard.press('Escape');
  await expect(column(page), 'Escape inside the plugin\'s page').toHaveAttribute('data-dock-mode', 'full');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await escape(page);
  await expect(column(page), 'Escape from the chrome').toHaveAttribute('data-dock-mode', 'rail');
  await expect(page).toHaveURL(/#session=/);
}

export async function fullExitFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F7): Back from the full view lands on the session with that plugin as the rail, never on a split, Escape collapses it to the rail the same way (the Conductor pick then hides that), and a switch between plugins in full costs no history entry (Chromium's queued Back, which happy-dom cannot model).
  desktopOnly();
  await onSession(page, cc, 'exit');
  await dockSplit(page, PLAIN);
  await toggle(page, 'Expand to full view').click();
  await expect(page).toHaveURL(new RegExp(`#plugin/${PLAIN.id}/$`));
  await page.goBack();
  await expect(page).toHaveURL(/#session=/);
  await expect(column(page), 'Back from an expanded split gives the rail').toHaveAttribute('data-dock-mode', 'rail');
  await next.leavePlugin(page);
  await expectHidden(page, 'Conductor from that rail');

  await dockSplit(page, PLAIN);
  await toggle(page, 'Expand to full view').click();
  await expect(page).toHaveURL(new RegExp(`#plugin/${PLAIN.id}/$`));
  await escape(page);
  await expect(page).toHaveURL(/#session=/);
  await expect(column(page), 'Escape from an expanded split gives the rail').toHaveAttribute('data-dock-mode', 'rail');
  await next.leavePlugin(page);
  await expectHidden(page, 'Conductor from that rail');

  await next.openPlugin(page, PLAIN.id);
  const entries = await historyLength(page);
  await next.openPlugin(page, KEEP.id);
  expect(await historyLength(page), 'a switch in full costs no entry').toBe(entries);
  await page.goBack();
  await expect(page).toHaveURL(/#session=/);
  await expect(column(page), 'Back after a switch in full gives the rail').toHaveAttribute('data-dock-mode', 'rail');
  await expect(column(page).locator('[data-dock-rail-label]'), 'the rail is on the plugin switched to').toContainText(KEEP.name);
}

/** Injects `<a target="_top">` to cc's own page at `#plugin/<id>/inner` into `from`'s page and clicks it with the real mouse. */
async function clickTopLink(page: Page, from: ProbePlugin, to: ProbePlugin) {
  const base = await page.evaluate(() => location.pathname + location.search);
  const frame = probeFrame(page, from.id)!;
  await frame.evaluate(([href]) => {
    const a = document.createElement('a');
    a.id = 'cc-top-link';
    a.target = '_top';
    a.href = href;
    a.textContent = 'go';
    a.style.cssText = 'position:fixed;top:40px;left:20px;z-index:9;padding:8px;background:#fff';
    document.body.appendChild(a);
  }, [`${base}#plugin/${to.id}/inner`]);
  await frame.locator('#cc-top-link').click();
}

export async function pluginLinkFlow({ page, cc }: Args): Promise<void> {
  // Invariant: a `target="_top"` link in a docked plugin's page to a `#plugin/` hash of cc is caught by the bridge and shown in the dock, so the top frame's URL and history never change (a real browser's preventDefault, which happy-dom cannot model); from the full view it opens a view entry that remembers the linking page, so the bar's Back and the browser's Back both return to it (a keep-alive page unreloaded).
  desktopOnly();
  await onSession(page, cc, 'link');
  await dockSplit(page, PLAIN);
  await loaded(page, PLAIN.id, 'docked');
  const entries = await historyLength(page);
  await clickTopLink(page, PLAIN, KEEP);
  await expect.poll(async () => (await storedDock(page))?.id, { message: 'the dock switched to the link\'s plugin' }).toBe(KEEP.id);
  await expect(page).toHaveURL(/#session=/);
  expect(await historyLength(page), 'a link shown in the dock costs no entry').toBe(entries);
  await expectSplit(page, 'after the link');
  expect(await storedDock(page)).toMatchObject({ id: KEEP.id, subpath: '/inner' });
  await loaded(page, KEEP.id, 'the linked plugin');
  expect(framePath(page, KEEP.id)).toBe(`/plugins/${KEEP.id}/inner`);

  await toggle(page, 'Expand to full view').click();
  await expect(page).toHaveURL(new RegExp(`#plugin/${KEEP.id}/inner$`));
  await loaded(page, KEEP.id, 'full view');
  const fullNonce = (await readProbe(page, KEEP.id))!.nonce;
  const fullEntries = await historyLength(page);
  await clickTopLink(page, KEEP, PLAIN);
  await expect(page, 'from the full view the link opens a view entry').toHaveURL(new RegExp(`#plugin/${PLAIN.id}/inner$`));
  expect(await historyLength(page), 'the link adds one entry').toBe(fullEntries + 1);
  await header(page).getByRole('button', { name: `Back to ${KEEP.name}`, exact: true }).click();
  await expect(page, 'the bar\'s Back returns to the linking page').toHaveURL(new RegExp(`#plugin/${KEEP.id}/inner$`));
  expect((await readProbe(page, KEEP.id))?.nonce, 'the keep-alive page is the same document').toBe(fullNonce);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#plugin/${PLAIN.id}/inner$`));
  await page.goBack();
  await expect(page, 'the browser\'s Back returns to the linking page').toHaveURL(new RegExp(`#plugin/${KEEP.id}/inner$`));
  expect((await readProbe(page, KEEP.id))?.nonce, 'still the same document').toBe(fullNonce);
}

/** Injects a `http://cc.internal/` link (with `target` when given) into `from`'s page and real-clicks it. */
async function clickInternalLink(page: Page, from: ProbePlugin, href: string, target: string | null) {
  const frame = probeFrame(page, from.id)!;
  await frame.evaluate(([h, t]) => {
    document.getElementById('cc-internal-link')?.remove();
    const a = document.createElement('a');
    a.id = 'cc-internal-link';
    if (t) a.target = t;
    a.href = h!;
    a.textContent = 'go';
    a.style.cssText = 'position:fixed;top:40px;left:20px;z-index:9;padding:8px;background:#fff';
    document.body.appendChild(a);
  }, [href, target]);
  await frame.locator('#cc-internal-link').click();
}

export async function internalLinkFlow({ page, cc }: Args): Promise<void> {
  // Invariant: a `http://cc.internal/#plugin/…` link in a docked plugin's page is caught by the bridge whatever its target: a link with
  // no target steers the docked page in place (same document, never the dead host), and a `_blank` one opens no tab and switches the
  // dock with no URL or history change, after which the bar's Back restores the linking page at its route, still with no history change. Both are a real browser's preventDefault, which happy-dom cannot model.
  desktopOnly();
  await onSession(page, cc, 'internal-link');
  await dockSplit(page, PLAIN);
  const before = await loaded(page, PLAIN.id, 'docked');
  const entries = await historyLength(page);
  let opened = 0;
  page.context().on('page', () => { opened += 1; });

  await clickInternalLink(page, PLAIN, `http://cc.internal/#plugin/${PLAIN.id}/again`, null);
  await expect.poll(() => framePath(page, PLAIN.id), { message: 'the docked page was steered to the link\'s subpath' }).toBe(`/plugins/${PLAIN.id}/again`);
  expect((await readProbe(page, PLAIN.id))?.nonce, 'the same document: the frame never left for the dead host').toBe(before.nonce);

  await clickInternalLink(page, PLAIN, `http://cc.internal/#plugin/${KEEP.id}/inner`, '_blank');
  await expect.poll(async () => (await storedDock(page))?.id, { message: 'the dock switched to the link\'s plugin' }).toBe(KEEP.id);
  expect(await storedDock(page)).toMatchObject({ id: KEEP.id, subpath: '/inner' });
  await expect(page).toHaveURL(/#session=/);
  expect(await historyLength(page), 'a link shown in the dock costs no entry').toBe(entries);
  await expectSplit(page, 'after the link');
  await loaded(page, KEEP.id, 'the linked plugin');
  expect(framePath(page, KEEP.id)).toBe(`/plugins/${KEEP.id}/inner`);
  expect(opened, 'a _blank cc.internal link opens no tab').toBe(0);

  await header(page).getByRole('button', { name: `Back to ${PLAIN.name}`, exact: true }).click();
  expect(await storedDock(page), 'Back restores the linking page at its last route').toMatchObject({ id: PLAIN.id, subpath: '/again' });
  await expect.poll(() => framePath(page, PLAIN.id), { message: 'the restored page shows that route' }).toBe(`/plugins/${PLAIN.id}/again`);
  await expect(page).toHaveURL(/#session=/);
  expect(await historyLength(page), 'Back in the dock costs no entry').toBe(entries);
}

export async function dragClampFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F8): a drag keeps working while the pointer crosses the plugin's iframe (pointer capture carries it in Chromium; this does not show the body[data-resizing] rule is needed), stops at DOCK_PANEL_MIN_WIDTH and at the transcript limit without leaving split, and a double-click resets the default width.
  desktopOnly();
  await onSession(page, cc, 'drag');
  await dockSplitAtW(page, PLAIN);
  await loaded(page, PLAIN.id, 'docked');

  await dragHandle(page, 150);
  await expect(handle(page), 'dragged right, crossing the iframe').toHaveAttribute('aria-valuenow', String(W - 150));
  expect(Math.abs((await boxOf(section(page), 'the section')).width - (W - 150)), 'the section follows').toBeLessThanOrEqual(1);

  await dragHandle(page, 400);
  await expect(handle(page), 'stopped at the minimum').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
  await expectSplit(page, 'below the minimum');
  await expect(page).toHaveURL(/#session=/);

  const entries = await historyLength(page);
  await dragHandle(page, -1000);
  await expectSplit(page, 'past the transcript limit');
  await expect(page).toHaveURL(/#session=/);
  expect(await historyLength(page), 'no history entry').toBe(entries);
  expect((await boxOf(main(page), 'the transcript')).width, 'the transcript keeps its floor').toBeGreaterThanOrEqual(DOCK_TRANSCRIPT_MIN_WIDTH - 0.5);

  const h = await boxOf(handle(page), 'the handle');
  await page.mouse.dblclick(h.x + h.width / 2, h.y + h.height / 2);
  await expect(handle(page), 'a double-click resets').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_DEFAULT_WIDTH));
}

export async function keyboardFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F8): both resize handles are keyboard splitters whose aria value is the box they size: the dock's grows with ArrowLeft, the sidebar's with ArrowRight.
  desktopOnly();
  await onSession(page, cc, 'keys');
  await dockSplit(page, PLAIN);
  await handle(page).focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  const dock = DOCK_PANEL_DEFAULT_WIDTH + 2 * RESIZE_KEY_STEP;
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(dock));
  expect(Math.abs((await boxOf(section(page), 'the section')).width - dock), 'the section is the value').toBeLessThanOrEqual(0.5);
  expect(Math.abs((await boxOf(column(page), 'the column')).width - dock), 'the column is the value').toBeLessThanOrEqual(0.5);

  const sidebar = page.getByRole('separator', { name: 'Resize sidebar' });
  const before = Number(await sidebar.getAttribute('aria-valuenow'));
  await sidebar.focus();
  await page.keyboard.press('ArrowRight');
  await expect(sidebar).toHaveAttribute('aria-valuenow', String(before + RESIZE_KEY_STEP));
  expect(Math.abs((await boxOf(page.locator('aside[data-sidebar]').first(), 'the sidebar')).width - (before + RESIZE_KEY_STEP)), 'the sidebar is the value').toBeLessThanOrEqual(0.5);
}

export async function narrowWindowFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F9, F5, F7): a window too narrow for any split shows the plugin over the session without writing anything, Escape collapses it to the rail and a user's session pick collapses it again, keeping the split selected and remembered; a window too narrow for the stored width clamps split; widening restores the stored width.
  desktopOnly();
  const otherProject = label('narrow-other');
  const { sessionId: other } = await spawnSession(cc, otherProject);
  const sessionId = await onSession(page, cc, 'narrow');
  await dockSplitAtW(page, PLAIN);
  const stored = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));
  const before = await stored();
  const { height } = page.viewportSize()!;

  // (1) No split fits: the plugin covers the session; a clamped split; the stored width again.
  await page.setViewportSize({ width: NO_SPLIT, height });
  await expect(section(page), 'no split fits: the plugin shown').toBeVisible();
  await expect(main(page), 'over the session').toBeHidden();
  const s = await boxOf(section(page), 'the section');
  expect(Math.abs(s.x - right(await boxOf(page.locator('aside[data-sidebar]').first(), 'the sidebar'))), 'from the sidebar').toBeLessThanOrEqual(0.5);
  expect(Math.abs(right(s) - NO_SPLIT), 'to the viewport edge').toBeLessThanOrEqual(0.5);
  await expect(toggle(page, 'Dock to side'), 'no toggle').toHaveCount(0);
  await expect(toggle(page, 'Expand to full view'), 'no toggle').toHaveCount(0);
  await expect(header(page).getByRole('button', { name: 'Switch app', exact: true }), 'the switcher').toBeVisible();
  await expect(header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }), 'Collapse').toBeVisible();
  await expect(header(page).getByRole('button'), 'no other button in the strip').toHaveCount(2);
  expect(await stored(), 'nothing written').toBe(before);

  await page.setViewportSize({ width: CLAMPED, height });
  await expectSplit(page, 'a clamped split');
  expect(Number(await handle(page).getAttribute('aria-valuenow')), 'narrower than W').toBeLessThan(W);
  expect((await boxOf(main(page), 'the transcript')).width, 'the transcript keeps its floor').toBeGreaterThanOrEqual(DOCK_TRANSCRIPT_MIN_WIDTH - 0.5);
  expect(await stored(), 'nothing written').toBe(before);

  await page.setViewportSize({ width: ROOMY, height });
  await expect(handle(page), 'wide again: the stored width').toHaveAttribute('aria-valuenow', String(W));

  // (2) Escape collapses the covering plugin to the rail, with the split remembered and selected.
  await page.setViewportSize({ width: NO_SPLIT, height });
  await expect(main(page), 'fixture check: covered').toBeHidden();
  await escape(page);
  await expect(column(page), 'Escape gave the rail').toHaveAttribute('data-dock-mode', 'rail');
  await expect(main(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#session=${sessionId}$`));
  expect(await storedDock(page)).toMatchObject({ id: PLAIN.id, mode: 'split' });
  expect(await page.evaluate((k) => localStorage.getItem(k), COLLAPSED_KEY), 'collapsed').toBe('true');

  // (3) Expand covers again (a re-pick of the shown plugin does nothing); a session row click collapses it again.
  await column(page).getByRole('button', { name: 'Expand plugin dock', exact: true }).click();
  await expect(section(page), 'fixture check: expanded').toBeVisible();
  await expect(main(page), 'fixture check: covered again').toBeHidden();
  await (await next.sessionRow(page, otherProject, other)).click();
  await expect(page).toHaveURL(new RegExp(`#session=${other}$`));
  await expect(column(page), 'the session pick gave the rail').toHaveAttribute('data-dock-mode', 'rail');
  await expect(main(page)).toBeVisible();
  expect(await storedDock(page), 'split stays selected and remembered').toMatchObject({ id: PLAIN.id, mode: 'split' });

  // (4) Widening keeps the rail; Expand is the split at the stored width.
  await page.setViewportSize({ width: ROOMY, height });
  await expect(column(page), 'wide again: still the rail').toHaveAttribute('data-dock-mode', 'rail');
  await column(page).getByRole('button', { name: 'Expand plugin dock', exact: true }).click();
  await expectSplit(page, 'Expand');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(W));
}

export async function collapseFlow({ page, cc }: Args): Promise<void> {
  // Invariant: Collapse, the strip's last button, parks the split as a rail at the viewport edge and the session widens by the freed width; the plain page behind it stays mounted, live and scrolled, Expand restores the width, and a reload keeps the rail.
  desktopOnly();
  await onSession(page, cc, 'collapse');
  await dockSplitAtW(page, PLAIN);
  const before = await loaded(page, PLAIN.id, 'docked');
  const probe = probeFrame(page, PLAIN.id)!;
  await probe.evaluate(() => { document.body.style.minHeight = '5000px'; scrollTo(0, 1234); });
  expect(await probe.evaluate(() => scrollY), 'fixture check: scrolled').toBe(1234);
  const viewport = page.viewportSize()!;

  const collapseBtn = header(page).getByRole('button').last();
  await expect(collapseBtn).toHaveAccessibleName('Collapse plugin dock');
  expect((await boxOf(collapseBtn, 'Collapse')).x, 'Collapse is right of the title').toBeGreaterThanOrEqual(right(await boxOf(title(page), 'the title')) - 0.5);
  const mainBefore = await boxOf(main(page), 'the session');
  await collapseBtn.click();

  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  const col = await boxOf(column(page), 'the rail');
  expect(Math.abs(col.width - DOCK_RAIL_WIDTH), 'the rail width').toBeLessThanOrEqual(0.5);
  expect(Math.abs(right(col) - viewport.width), 'the rail at the viewport edge').toBeLessThanOrEqual(0.5);
  const mainAfter = await boxOf(main(page), 'the session collapsed');
  expect(Math.abs(right(mainAfter) - col.x), 'the session meets the rail').toBeLessThanOrEqual(0.5);
  expect(Math.abs(mainAfter.width - mainBefore.width - (W - DOCK_RAIL_WIDTH)), 'the session widened by the freed width').toBeLessThanOrEqual(1);
  await expect(section(page)).toBeHidden();
  const expandBtn = column(page).getByRole('button', { name: 'Expand plugin dock', exact: true });
  await expect(expandBtn).toBeVisible();
  const eb = await boxOf(expandBtn, 'Expand');
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'), [eb.x + eb.width / 2, eb.y + eb.height / 2] as const), 'Expand is what a click at its centre hits').toBe('Expand plugin dock');
  await expect(column(page).locator('[data-dock-rail]')).toContainText(PLAIN.name);
  // The label's own box includes its padding, so it touches the divider either way; the text's range rect is what moves.
  const bar = await boxOf(column(page).locator('[data-dock-rail] > div').first(), 'the rail bar');
  const ink = await page.evaluate(() => {
    const label = document.querySelector('[data-dock-rail-label]')!;
    const r = document.createRange();
    r.selectNodeContents(label);
    const b = r.getBoundingClientRect();
    const spacing = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--spacing')) * parseFloat(getComputedStyle(document.documentElement).fontSize);
    return { top: b.top, centreX: b.left + b.width / 2, spacing };
  });
  expect(Math.abs(ink.centreX - (eb.x + eb.width / 2)), 'the rail name is centred under Expand').toBeLessThanOrEqual(1);
  expect(ink.top - (bar.y + bar.height), 'the rail name starts a pt-2 below the divider').toBeGreaterThanOrEqual(2 * ink.spacing - 0.5);
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth), 'the parked page adds no horizontal overflow').toBe(true);

  await expect.poll(async () => { const p = await readProbe(page, PLAIN.id); return !!p && p.ticks > before.ticks && p.ws > before.ws; }, { message: 'the page stays live while collapsed' }).toBe(true);
  expect((await readProbe(page, PLAIN.id))?.nonce, 'same page load').toBe(before.nonce);

  await expandBtn.click();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(W));
  expect(Math.abs((await boxOf(section(page), 'the section')).width - W), 'split restored at W').toBeLessThanOrEqual(1);
  expect(Math.abs(right(await boxOf(main(page), 'the session')) - (await boxOf(column(page), 'the column')).x), 'the session meets the column').toBeLessThanOrEqual(0.5);
  expect((await readProbe(page, PLAIN.id))?.nonce, 'same page load after Expand').toBe(before.nonce);
  expect(await probe.evaluate(() => scrollY), 'scroll position kept').toBe(1234);

  await header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }).click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  await page.reload();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  await expect(column(page).getByRole('button', { name: 'Expand plugin dock', exact: true })).toBeVisible();
  await column(page).getByRole('button', { name: 'Expand plugin dock', exact: true }).click();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(W));
}

/** A navigation label no bar at the dock's floor, nor across a desktop row, fits on one line. */
const LONG_LABEL = 'A plugin whose navigation label runs far past the width of any bar it could sit in '.repeat(3).trim();

/** `GET /api/plugins` (that exact path) answers with PLAIN's row carrying LONG_LABEL as its nav label. */
async function longLabel(page: Page) {
  await page.route((u) => u.pathname === '/api/plugins', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json() as { rows: { id: string; navLabel?: string }[] };
    await route.fulfill({ response: res, json: { ...body, rows: body.rows.map((r) => (r.id === PLAIN.id ? { ...r, navLabel: LONG_LABEL } : r)) } });
  });
}

/** The strip's controls named in `labels` and its switcher: each inside the strip, hit at its centre, none overlapping another; the chevron inside the trigger and the label truncated. */
async function barFits(page: Page, what: string, labels: string[]) {
  await parkPointer(page);
  const h = await boxOf(header(page), `${what}: the strip`);
  const sw = header(page).getByRole('button', { name: 'Switch app', exact: true });
  await expect(sw, `${what}: the switcher in the strip`).toBeVisible();
  await expect(sw, `${what}: it reads the long label`).toContainText(LONG_LABEL);
  const boxes: [string, Box][] = [];
  for (const l of [...labels, 'Switch app']) boxes.push([l, await boxOf(header(page).getByRole('button', { name: l, exact: true }), `${what}: ${l}`)]);
  for (const [l, b] of boxes) {
    expect(b.x >= h.x - 0.5 && b.y >= h.y - 0.5 && right(b) <= right(h) + 0.5 && bottom(b) <= bottom(h) + 0.5, `${what}: ${l} inside the strip`).toBe(true);
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'), [b.x + b.width / 2, b.y + b.height / 2] as const), `${what}: ${l} is what a click at its centre hits`).toBe(l);
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const [la, a] = boxes[i]!;
      const [lb, b] = boxes[j]!;
      expect(right(a) <= b.x + 0.5 || right(b) <= a.x + 0.5 || bottom(a) <= b.y + 0.5 || bottom(b) <= a.y + 0.5, `${what}: ${la} and ${lb} do not overlap`).toBe(true);
    }
  }
  const t = boxes.find(([l]) => l === 'Switch app')![1];
  const chevron = await boxOf(sw.locator('svg').last(), `${what}: the chevron`);
  expect(chevron.x >= t.x - 0.5 && right(chevron) <= right(t) + 0.5 && chevron.y >= t.y - 0.5 && bottom(chevron) <= bottom(t) + 0.5, `${what}: the chevron inside the trigger`).toBe(true);
  expect(await sw.locator('span span').first().evaluate((el) => el.scrollWidth > el.clientWidth), `${what}: the label truncates`).toBe(true);
}

export async function barSwitcherFitsFlow({ page, cc }: Args): Promise<void> {
  // Invariant: the bar's switcher never squeezes or covers the strip's controls, even with a long name at the dock's floor; the sidebar holds one Switch app button in every mode, the strip's switcher joins it in split and full only, and the sidebar title stays static.
  desktopOnly();
  await longLabel(page);
  await onSession(page, cc, 'bar-switcher');
  const sidebarButton = desktopSidebar(page).locator('[data-app-switcher]');
  const barSwitchers = column(page).locator('[data-app-switcher]');
  await expect(sidebarButton, 'hidden: one sidebar button').toHaveCount(1);
  await expect(barSwitchers, 'hidden: none in the strip').toHaveCount(0);

  await dockSplit(page, PLAIN);
  await dragHandle(page, DOCK_PANEL_DEFAULT_WIDTH);
  await expect(handle(page), 'fixture check: docked at the floor').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
  await expect(sidebarButton, 'split: one sidebar button').toHaveCount(1);
  await expect(barSwitchers, 'split: one in the strip').toHaveCount(1);
  await barFits(page, 'split at the floor', ['Expand to full view', 'Collapse plugin dock']);

  await header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }).click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  await expect(sidebarButton, 'rail: one sidebar button').toHaveCount(1);
  await expect(barSwitchers, 'rail: none in the strip').toHaveCount(0);
  await expect(desktopSidebar(page).getByRole('button', { name: 'Switch app' }), 'rail: the sidebar\'s button shows').toBeVisible();
  await expect(desktopSidebar(page).getByRole('heading', { level: 1 }), 'rail: the sidebar title is static').toHaveText('Code Conductor');
  await column(page).getByRole('button', { name: 'Expand plugin dock', exact: true }).click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'split');

  await toggle(page, 'Expand to full view').click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'full');
  await expect(sidebarButton, 'full: one sidebar button').toHaveCount(1);
  await expect(barSwitchers, 'full: one in the strip').toHaveCount(1);
  await barFits(page, 'full', ['Dock to side', 'Collapse plugin dock']);
}

export async function backFitsFlow({ page, cc }: Args): Promise<void> {
  // Invariant: the bar's Back to the linking plugin fits beside a long name and every control, at the dock's floor and in the full view: inside the strip, hit at its centre, overlapping none.
  await longLabel(page);
  await onSession(page, cc, 'back-fits');
  if (isDesktop()) {
    await dockSplit(page, KEEP);
    await dragHandle(page, DOCK_PANEL_DEFAULT_WIDTH);
    await expect(handle(page), 'fixture check: docked at the floor').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
    await loaded(page, KEEP.id, 'docked');
    await clickInternalLink(page, KEEP, `http://cc.internal/#plugin/${PLAIN.id}/`, null);
    await expect(header(page).getByRole('button', { name: `Back to ${KEEP.name}`, exact: true }), 'fixture check: the link left a Back').toBeVisible();
    await barFits(page, 'split at the floor after a link', [`Back to ${KEEP.name}`, 'Expand to full view', 'Collapse plugin dock']);
  }
  // Desktop: Back to the first page, then Expand it (a pick while the split shows would dock again); phone: a pick opens the full view.
  const from = KEEP;
  const to = PLAIN;
  if (isDesktop()) {
    await header(page).getByRole('button', { name: `Back to ${from.name}`, exact: true }).click();
    await toggle(page, 'Expand to full view').click();
  } else await next.openPlugin(page, from.id);
  await expect(page).toHaveURL(new RegExp(`#plugin/${from.id}/`));
  await loaded(page, from.id, 'full');
  await clickInternalLink(page, from, `http://cc.internal/#plugin/${to.id}/`, null);
  await expect(header(page).getByRole('button', { name: `Back to ${from.name}`, exact: true }), 'fixture check: the link left a Back').toBeVisible();
  await barFits(page, 'full after a link', isDesktop()
    ? ['Dock to side', `Back to ${from.name}`, 'Collapse plugin dock']
    : ['Open sidebar', `Back to ${from.name}`, 'Close plugin']);
}

export async function persistFlow({ page, cc }: Args): Promise<void> {
  // Invariant (reload): the docked page's own navigation stays off the URL, and a reload restores split on that plugin at its width and its route, checked in the switcher.
  desktopOnly();
  await onSession(page, cc, 'persist');
  await dockSplitAtW(page, KEEP);
  await loaded(page, KEEP.id, 'docked');
  await probeFrame(page, KEEP.id)!.evaluate((p) => history.pushState(null, '', p), `/plugins/${KEEP.id}/inner`);
  await expect.poll(async () => (await storedDock(page))?.subpath, { message: 'the page\'s route reaches the dock' }).toBe('/inner');
  await expect(page, 'the URL stays on the session').toHaveURL(/#session=/);

  await page.reload();
  await expectSplit(page, 'reloaded');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(W));
  await next.openSwitcher(page);
  await expect(page.getByRole('menuitemradio', { name: new RegExp(`^${KEEP.name}`) }), 'checked in the switcher').toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await loaded(page, KEEP.id, 'reloaded');
  expect(framePath(page, KEEP.id)).toBe(`/plugins/${KEEP.id}/inner`);
  await expect(page).toHaveURL(/#session=/);
}

export async function sessionWidthFlow({ page, cc }: Args): Promise<void> {
  // Invariant: beside the dock a session width still applies — Normal is capped at its width in a transcript wider than it, a Wide set before docking renders clamped to the narrowed transcript (a gutter clear per side) and stays the setting, a session dragged to its limit leaves a gutter clear per side — and the transcript never runs under the column.
  desktopOnly();
  await onSession(page, cc, 'width');
  const list = page.locator('[data-conversation] [data-session-width]').first();
  await expect(list).toBeVisible();
  const [normal, wide] = SESSION_WIDTH_SNAPS;
  // Wide fits the full-width row, not the narrowed transcript beside the dock: set it first, so docking only clamps its rendering.
  await setWidth(page, { width: wide.px, full: false });
  await dockSplit(page, PLAIN);
  await dragHandle(page, DOCK_PANEL_DEFAULT_WIDTH - DOCK_PANEL_MIN_WIDTH);
  await expect(handle(page), 'fixture check: docked at the minimum').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
  const transcript = (await boxOf(main(page), 'the transcript')).width;
  expect(transcript, 'fixture check: the transcript is wider than Normal').toBeGreaterThan(normal.px + 1);
  expect(transcript, 'fixture check: the transcript is narrower than Wide').toBeLessThan(wide.px);
  const room = () => page.locator('[data-conversation]').evaluate((el) => el.clientWidth);
  const leftOfColumn = async (name: string) => {
    const l = await boxOf(list, `${name}: the list`);
    expect(right(l), `${name}: left of the column`).toBeLessThanOrEqual((await boxOf(column(page), 'the column')).x + 0.5);
    return l;
  };
  await expect(list, 'Wide stays the setting').toHaveAttribute('data-session-width', String(wide.px));
  const clamped = await leftOfColumn(wide.label);
  expect(clamped.width, `${wide.label}: grows past Normal`).toBeGreaterThan(normal.px + 1);
  expect(Math.abs(clamped.width - ((await room()) - 2 * SESSION_WIDTH_GUTTER)), `${wide.label}: clamped a gutter clear per side`).toBeLessThanOrEqual(0.5);
  await setWidth(page, { width: normal.px, full: false });
  expect(Math.abs((await leftOfColumn(normal.label)).width - normal.px), 'Normal is capped at its width').toBeLessThanOrEqual(0.5);
  await dragToLimit(page);
  const limit = await leftOfColumn('Limit');
  expect(Math.abs(limit.width - ((await room()) - 2 * SESSION_WIDTH_GUTTER)), 'the limit leaves a gutter clear per side').toBeLessThanOrEqual(0.5);
}

export async function dockWidthFlow({ page, cc }: Args): Promise<void> {
  // Invariant: a page in the side pane (split or rail) carries --cc-session-width none whatever the setting, from its head's parse on; the full view carries the setting; each mode change and each setting change reaches the live page.
  desktopOnly();
  await onSession(page, cc, 'dock-width');
  await page.evaluate((v) => localStorage.setItem('code-conductor:session-column', v), JSON.stringify({ width: 896, full: false }));
  await page.reload();
  await dockSplit(page, KEEP);
  await widthIs(page, KEEP.id, 'none', 'docked under Resizable');

  // A reload restores the split, so the page's head is parsed while docked.
  await page.reload();
  await expect(column(page), 'fixture check: split restored').toHaveAttribute('data-dock-mode', 'split');
  await loaded(page, KEEP.id, 'reloaded docked');
  expect((await readWidth(page, KEEP.id))!.atParse, 'none when its head was parsed in the side pane').toBe('none');
  await widthIs(page, KEEP.id, 'none', 'reloaded docked');

  await toggle(page, 'Expand to full view').click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'full');
  await widthIs(page, KEEP.id, '896px', 'expanded under Resizable');
  await toggle(page, 'Dock to side').click();
  await expectSplit(page, 'docked again');
  await widthIs(page, KEEP.id, 'none', 'docked again');

  await header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }).click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'rail');
  await widthIs(page, KEEP.id, 'none', 'in the rail');
  await column(page).getByRole('button', { name: 'Expand plugin dock', exact: true }).click();
  await expectSplit(page, 'out of the rail');
  await widthIs(page, KEEP.id, 'none', 'out of the rail');

  await widthToggle(page).click();
  await expect(widthToggle(page), 'fixture check: Full on').toHaveAccessibleName('Session width: Full');
  await widthIs(page, KEEP.id, 'none', 'docked under Full');
  await toggle(page, 'Expand to full view').click();
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'full');
  await widthIs(page, KEEP.id, 'none', 'expanded under Full');
  await widthToggle(page).click();
  await widthIs(page, KEEP.id, '896px', 'expanded, Full off');
}

export async function sessionHandleCoexistFlow({ page, cc }: Args): Promise<void> {
  // Invariant: at the session limit with the dock at its minimum, the session handles are physically disjoint from the dock handle, the sidebar handle and the scrollbar, and each grab moves only its own box.
  desktopOnly();
  await onSession(page, cc, 'coexist');
  await setWidth(page, { width: 768 });
  await dockSplit(page, PLAIN);
  await dragHandle(page, DOCK_PANEL_DEFAULT_WIDTH - DOCK_PANEL_MIN_WIDTH);
  await expect(handle(page), 'fixture check: docked at the minimum').toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
  await expect(sessionHandle(page, 'right')).toHaveCount(1);
  await dragToLimit(page);
  const sessionWidth = () => page.locator('[data-conversation] [data-session-width]').first().getAttribute('data-session-width');
  const limit = await sessionWidth();
  expect(Number(limit), 'fixture check: dragged off Normal').toBeGreaterThan(768);

  const sidebarHandle = page.getByRole('separator', { name: 'Resize sidebar' });
  const [sl, sr, dock, sidebar] = [
    await boxOf(sessionHandle(page, 'left'), 'the session left handle'),
    await boxOf(sessionHandle(page, 'right'), 'the session right handle'),
    await boxOf(handle(page), 'the dock handle'),
    await boxOf(sidebarHandle, 'the sidebar handle'),
  ];
  const scrollerEdge = await page.locator('[data-conversation]').evaluate((el) => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth);
  expect(right(sr), 'the right handle is clear of the scrollbar').toBeLessThanOrEqual(scrollerEdge + 0.5);
  expect(right(sr), 'the right handle is left of the dock handle').toBeLessThan(dock.x);
  expect(sl.x, 'the left handle is right of the sidebar handle').toBeGreaterThanOrEqual(right(sidebar) - 0.5);
  for (const [edge, b] of [['left', sl], ['right', sr]] as const) {
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-session-handle]')?.getAttribute('data-session-handle') ?? null, [b.x + b.width / 2, b.y + b.height / 2]);
    expect(hit, `a press at the ${edge} handle's centre lands on it`).toBe(edge);
  }

  await dragHandle(page, -40);
  await expect(handle(page), 'the dock grab moves the dock').not.toHaveAttribute('aria-valuenow', String(DOCK_PANEL_MIN_WIDTH));
  expect(await sessionWidth(), 'the dock grab leaves the session setting').toBe(limit);

  const dockNow = await handle(page).getAttribute('aria-valuenow');
  await dragSessionHandle(page, 'right', -40, { release: true });
  await expect.poll(sessionWidth, { message: 'the session grab moves the session setting' }).not.toBe(limit);
  await expect(handle(page), 'the session grab leaves the dock').toHaveAttribute('aria-valuenow', dockNow!);
}

export async function phoneFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F10): below md a remembered split shows nothing beside the session, a pick opens the full-page view with the phone bar, its switcher and Close plugin but no toggle or Collapse, and Close plugin hides it.
  test.skip(isDesktop(), 'the phone layout has no split');
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [DOCK_KEY, JSON.stringify({ id: PLAIN.id, subpath: '/', mode: 'split' })] as const);
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [COLLAPSED_KEY, 'true'] as const);
  await onSession(page, cc, 'phone');
  await expect(column(page).locator('[data-dock-rail]'), 'no rail below md').toHaveCount(0);
  await next.openSidebar(page);
  await expect(page.getByRole('button', { name: 'Switch app' }).filter({ visible: true }), 'fixture check: the catalog loaded').toBeVisible();
  await expect(section(page)).toBeHidden();

  await next.openPlugin(page, PLAIN.id);
  await expect(section(page)).toBeVisible();
  await loaded(page, PLAIN.id, 'full view');
  await expect(header(page).getByRole('button', { name: 'Open sidebar' }), 'the phone bar').toBeVisible();
  await expect(toggle(page, 'Dock to side')).toHaveCount(0);
  await expect(toggle(page, 'Expand to full view')).toHaveCount(0);
  await expect(header(page).getByRole('button', { name: 'Switch app', exact: true }), 'the switcher in the phone bar').toBeVisible();
  await expect(header(page).getByRole('button', { name: 'Close plugin' }), 'Close plugin in the phone bar').toBeVisible();
  await expect(header(page).getByRole('button', { name: 'Collapse plugin dock' }), 'no Collapse in the full view').toHaveCount(0);
  await expect(column(page)).toHaveAttribute('data-dock-mode', 'full');

  await header(page).getByRole('button', { name: 'Close plugin' }).click();
  await expect(section(page)).toBeHidden();
}

export async function toastClearsToggleFlow({ page, cc }: Args): Promise<void> {
  // Invariant (F1): a toast sits below the column's strip, so Collapse at its end stays hit-testable, and keeps TOAST_EDGE_GAP from the window's edge.
  desktopOnly();
  const { id, sessionId } = await spawnSession(cc, label('toast'), { worktree: true, persistent: true });
  await expect.poll(async () => {
    const row = ((await api(cc, 'GET', '/api/instances')).body as { id: string; status: string; sessionId: string | null }[]).find((r) => r.id === id);
    return row?.status === 'idle' && !!row.sessionId;
  }, { message: 'fixture check: the worktree session is idle', timeout: 20_000 }).toBe(true);
  await page.goto(`/#session=${sessionId}`);
  await dockSplit(page, PLAIN);
  // The worktree matches its parent, so Sync answers ok and toasts that it is up to date.
  await page.locator('[data-session-header]').getByRole('button', { name: 'Sync', exact: true }).click();
  const toast = page.locator('[data-sonner-toast]');
  await expect(toast, 'fixture check: Sync raised a toast').toHaveCount(1);
  await expect(toast).toBeVisible();
  // Sonner slides a toast in from above, so its box is read once it has landed.
  const strip = bottom(await boxOf(header(page), 'the strip'));
  await expect.poll(async () => (await boxOf(toast, 'the toast')).y, { message: 'the toast starts below the strip' }).toBeGreaterThanOrEqual(strip - 0.5);
  const b = await boxOf(header(page).getByRole('button', { name: 'Collapse plugin dock', exact: true }), 'Collapse');
  const hit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('button[aria-label="Collapse plugin dock"]'), { x: b.x + b.width / 2, y: b.y + b.height / 2 });
  expect(hit, 'Collapse is hit at its centre').toBe(true);
  expect(right(await boxOf(toast, 'the toast')), 'the toast keeps the edge gap').toBeCloseTo(page.viewportSize()!.width - TOAST_EDGE_GAP, 0);
}
