// The plugin view's top bar: on drawer viewports the drawer button sits in a bar above the
// plugin's page, never over it, and stays reachable while the start overlay is up; on desktop
// the same bar carries Dock to side. Every viewport's bar holds the app switcher (labelled
// with the plugin's name) and ends in Collapse plugin dock (desktop) or Close plugin (drawer viewports).
// In focus mode (no sidebar) the bar keeps its switcher, and with the column hidden a top-level
// session's title in the session header is the one switcher.
// The bodies are shared by the per-project spec files.
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { api, spawnSession } from './harness/api.ts';
import { readProbe } from './harness/pluginProbe.ts';

type Ctx = { page: Page };
type CcCtx = { page: Page; cc: Cc };
type Box = { x: number; y: number; width: number; height: number };

export const PROBE = { id: 'topbar-probe', name: 'Topbar probe', keepAlive: false } as const;

const isDesktop = () => test.info().project.name === 'desktop';
const view = (page: Page) => page.locator('section[data-view="plugin"][aria-hidden="false"]');
const openDrawerRoot = (page: Page) => page.locator('[data-slot="sheet-content"][data-state="open"] [data-sidebar]');

/** A laid-out box: the hidden desktop column's rects are all zero. */
async function boxOf(l: Locator, what: string): Promise<Box> {
  const b = await l.boundingBox();
  expect(b, `${what} has a box`).not.toBeNull();
  expect(b!.width, `${what} width`).toBeGreaterThan(0);
  expect(b!.height, `${what} height`).toBeGreaterThan(0);
  return b!;
}

/** What `elementFromPoint` finds at a point: the tag, and whether it is `within` (an element in the page matching the selector, or inside it). */
const hitIs = (page: Page, x: number, y: number, selector: string) => page.evaluate(({ x, y, selector }) => {
  const el = document.elementFromPoint(x, y);
  return !!el && !!el.closest(selector);
}, { x, y, selector });

async function pageLoaded(page: Page) {
  await expect.poll(async () => (await readProbe(page, PROBE.id).catch(() => null))?.nonce ?? null, { message: 'the probe page loaded', timeout: 20_000 }).not.toBeNull();
}

async function drawerOpensFrom(page: Page, menu: Locator) {
  await menu.click();
  await expect(openDrawerRoot(page)).toBeVisible();
  await boxOf(openDrawerRoot(page), 'the open drawer');
}

/** A navigation label no phone bar fits on one line. */
const LONG_LABEL = 'A plugin whose navigation label runs far past the width of a phone bar';

/** `GET /api/plugins` (that exact path) answers with the probe's row carrying LONG_LABEL as its nav label. */
async function longLabel(page: Page) {
  await page.route((u) => u.pathname === '/api/plugins', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json() as { rows: { id: string; navLabel?: string }[] };
    await route.fulfill({ response: res, json: { ...body, rows: body.rows.map((r) => (r.id === PROBE.id ? { ...r, navLabel: LONG_LABEL } : r)) } });
  });
}

// Invariant: below md the view has a bar with the drawer button and the app switcher (even with a long name), and Close plugin, each hit at its centre; the frame starts under it, nothing covers the frame's top-left corner, and the drawer then holds a static title and the Apps button.
/** Drawer viewports: the bar, the frame under it, an uncovered corner, and the button opens the drawer. */
export async function barAboveFrameFlow({ page }: Ctx): Promise<void> {
  test.skip(isDesktop(), 'a desktop has no phone top bar');
  await longLabel(page);
  await page.goto(`/#plugin/${PROBE.id}/`);
  await pageLoaded(page);
  const v = view(page);
  const bar = v.locator('header');
  const menu = v.getByRole('button', { name: 'Open sidebar' });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Open sidebar' })).toBeVisible();
  const sw = bar.getByRole('button', { name: 'Switch app', exact: true });
  await expect(sw).toBeVisible();
  await expect(sw, 'the switcher reads the plugin').toContainText(LONG_LABEL);

  const barBox = await boxOf(bar, 'the bar');
  const frameBox = await boxOf(v.locator('iframe:visible'), 'the frame');
  const menuBox = await boxOf(menu, 'the drawer button');
  const viewBox = await boxOf(v, 'the view');
  expect(Math.abs(frameBox.y + frameBox.height - (viewBox.y + viewBox.height)), 'the frame reaches the view\'s bottom edge').toBeLessThanOrEqual(0.5);
  expect(frameBox.y, 'the frame starts below the bar').toBeGreaterThanOrEqual(barBox.y + barBox.height - 0.5);
  expect(menuBox.x, 'button within the bar (left)').toBeGreaterThanOrEqual(barBox.x - 0.5);
  expect(menuBox.y, 'button within the bar (top)').toBeGreaterThanOrEqual(barBox.y - 0.5);
  expect(menuBox.x + menuBox.width, 'button within the bar (right)').toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
  expect(menuBox.y + menuBox.height, 'button within the bar (bottom)').toBeLessThanOrEqual(barBox.y + barBox.height + 0.5);

  expect(await hitIs(page, frameBox.x + 4, frameBox.y + 4, 'iframe'), 'the frame owns its top-left corner').toBe(true);
  expect(await hitIs(page, menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, 'button[aria-label="Open sidebar"]'), 'the button is hit at its centre').toBe(true);

  const close = bar.getByRole('button', { name: 'Close plugin', exact: true });
  await expect(close, 'Close plugin in the bar').toBeVisible();

  const swBox = await boxOf(sw, 'the switcher');
  expect(swBox.x >= barBox.x - 0.5 && swBox.y >= barBox.y - 0.5 && swBox.x + swBox.width <= barBox.x + barBox.width + 0.5 && swBox.y + swBox.height <= barBox.y + barBox.height + 0.5, 'the switcher within the bar').toBe(true);
  expect(swBox.x, 'the switcher is right of Open sidebar').toBeGreaterThanOrEqual(menuBox.x + menuBox.width - 0.5);
  expect(await hitIs(page, swBox.x + swBox.width / 2, swBox.y + swBox.height / 2, 'button[aria-label="Switch app"]'), 'the switcher is hit at its centre').toBe(true);
  const closeBox = await boxOf(close, 'Close plugin');
  expect(closeBox.x >= swBox.x + swBox.width - 0.5 && closeBox.x + closeBox.width <= barBox.x + barBox.width + 0.5 && closeBox.y >= barBox.y - 0.5 && closeBox.y + closeBox.height <= barBox.y + barBox.height + 0.5, 'Close plugin within the bar, right of the switcher').toBe(true);
  expect(await hitIs(page, closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2, 'button[aria-label="Close plugin"]'), 'Close plugin is hit at its centre').toBe(true);

  const shot = test.info().outputPath('plugin-view.png');
  await page.screenshot({ path: shot });
  await test.info().attach('plugin-view', { path: shot, contentType: 'image/png' });
  await drawerOpensFrom(page, menu);
  await expect(openDrawerRoot(page).getByRole('heading', { level: 1 }), 'the drawer\'s title is static').toHaveText('Code Conductor');
  await expect(page.locator('[data-app-switcher]'), 'the bar\'s switcher and the drawer\'s Apps button').toHaveCount(2);
  await expect(v.locator('[data-app-switcher]'), 'one of them the bar\'s').toHaveCount(1);
  await expect(openDrawerRoot(page).locator('[data-app-switcher]'), 'and one the drawer\'s').toHaveCount(1);
}

// Invariant: while the plugin fails to start, the start overlay sits below the bar and the drawer button stays tappable.
/** Drawer viewports: the failed-start overlay starts under the bar and leaves the button reachable. */
export async function overlayBelowBarFlow({ page }: Ctx): Promise<void> {
  test.skip(isDesktop(), 'a desktop has no phone top bar');
  await page.route(`**/api/plugins/${PROBE.id}/status`, (r) => r.fulfill({ json: { state: 'stopped', name: PROBE.name, frontendKeepAlive: false } }));
  await page.route(`**/api/plugins/${PROBE.id}/start`, (r) => r.fulfill({ status: 500, json: { error: 'boom' } }));
  await page.goto(`/#plugin/${PROBE.id}/`);
  const v = view(page);
  const overlay = v.locator('[data-plugin-overlay]');
  await expect(overlay.getByRole('button', { name: 'Retry' })).toBeVisible();

  const bar = v.locator('header');
  const menu = v.getByRole('button', { name: 'Open sidebar' });
  await expect(bar, 'the bar is above the overlay').toBeVisible();
  const barBox = await boxOf(bar, 'the bar');
  const overlayBox = await boxOf(overlay, 'the overlay');
  expect(overlayBox.y, 'the overlay starts below the bar').toBeGreaterThanOrEqual(barBox.y + barBox.height - 0.5);
  const menuBox = await boxOf(menu, 'the drawer button');
  expect(await hitIs(page, menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, 'button[aria-label="Open sidebar"]'), 'the overlay does not cover the button').toBe(true);

  await drawerOpensFrom(page, menu);
}

// Invariant: on desktop the view's bar holds Dock to side, the app switcher (the plugin's name) and Collapse plugin dock, no Close plugin and no drawer button, and the frame fills the rest of the view below it.
/** Desktop: the bar with Dock to side, the switcher and Collapse plugin dock, no Close plugin and no drawer button, and the frame from the bar's bottom to the view's. */
export async function desktopStripFlow({ page }: Ctx): Promise<void> {
  test.skip(!isDesktop(), 'drawer viewports have the phone bar');
  await page.goto(`/#plugin/${PROBE.id}/`);
  await pageLoaded(page);
  const v = view(page);
  const bar = v.locator('header');
  await expect(v.getByRole('button', { name: 'Open sidebar' })).toHaveCount(0);
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Switch app', exact: true })).toContainText(PROBE.name);
  await expect(bar.getByRole('button', { name: 'Dock to side', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Collapse plugin dock', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Close plugin', exact: true }), 'no Close plugin in the bar').toHaveCount(0);
  const barBox = await boxOf(bar, 'the bar');
  const viewBox = await boxOf(v, 'the view');
  const frameBox = await boxOf(v.locator('iframe:visible'), 'the frame');
  expect(frameBox.y, 'the frame starts below the bar').toBeGreaterThanOrEqual(barBox.y + barBox.height - 0.5);
  expect(Math.abs(frameBox.y + frameBox.height - (viewBox.y + viewBox.height)), 'the frame reaches the view\'s bottom edge').toBeLessThanOrEqual(0.5);
}

/** Whether `inner` lies within `outer`, to half a pixel. */
const inside = (inner: Box, outer: Box) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5
  && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;

// Invariant: in focus mode (no sidebar) a plugin's full view keeps a working app switcher in its bar, hit at its centre, with no Open sidebar button; below md Close plugin sits right of it, on desktop Dock to side and Collapse show; one switcher in the page.
/** Every viewport: the bar's switcher with no sidebar. */
export async function focusBarFlow({ page }: Ctx): Promise<void> {
  await page.goto(`/?focus=nope#plugin/${PROBE.id}/`);
  await pageLoaded(page);
  const v = view(page);
  const bar = v.locator('header');
  const sw = bar.getByRole('button', { name: 'Switch app', exact: true });
  await expect(sw, 'the bar\'s switcher').toBeVisible();
  await expect(sw).toContainText(PROBE.name);
  await expect(page.getByRole('button', { name: 'Open sidebar' }), 'no Open sidebar in focus mode').toHaveCount(0);
  const barBox = await boxOf(bar, 'the bar');
  const swBox = await boxOf(sw, 'the switcher');
  expect(inside(swBox, barBox), 'the switcher within the bar').toBe(true);
  expect(await hitIs(page, swBox.x + swBox.width / 2, swBox.y + swBox.height / 2, 'button[aria-label="Switch app"]'), 'the switcher is hit at its centre').toBe(true);
  if (isDesktop()) {
    await expect(bar.getByRole('button', { name: 'Dock to side', exact: true }), 'Dock to side: the catalog is listed').toBeVisible();
    await expect(bar.getByRole('button', { name: 'Collapse plugin dock', exact: true })).toBeVisible();
  } else {
    const closeBox = await boxOf(bar.getByRole('button', { name: 'Close plugin', exact: true }), 'Close plugin');
    expect(closeBox.x, 'Close plugin is right of the switcher').toBeGreaterThanOrEqual(swBox.x + swBox.width - 0.5);
  }
  await expect(page.locator('[data-app-switcher]'), 'one switcher in the page').toHaveCount(1);
  await sw.click();
  const menu = page.getByRole('menu');
  await expect(menu.locator(`[data-app-id="${PROBE.id}"]`), 'the menu lists the probe').toBeVisible();
  await expect(menu.getByRole('menuitemradio').first(), 'Conductor first').toContainText('Conductor');
  await page.keyboard.press('Escape');
}

/** A session title no phone header fits on one line. */
const LONG_TITLE = 'A top-level session whose title runs far past the width of a phone header';

/** A real touch swipe (CDP touch events) of `dy` px starting at `l`'s centre. */
async function swipeFrom(page: Page, l: Locator, dy: number) {
  const b = await boxOf(l, 'the swipe start');
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: string, at?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at === undefined ? [] : [{ x, y: at }] } as never);
  await touch('touchStart', y);
  for (let i = 1; i <= 12; i++) await touch('touchMove', y + (dy * i) / 12);
  await touch('touchEnd');
  await cdp.detach();
}

// Invariant: in focus mode a top-level session's title is the one switcher: inside the header's h1, within the header and hit at its centre with its chevron, truncated on a phone; a tap (click on desktop) opens Conductor and the probe; a pick opens the probe (below md replacing the session) and a way back returns to the title switcher; a real swipe from it opens nothing.
/** Every viewport: the session title as the switcher, and a round trip through the probe. */
export async function focusTitleSwitcherFlow({ page, cc }: CcCtx): Promise<void> {
  const s = await spawnSession(cc, `topbar-focus-${test.info().project.name}`);
  const t = await api(cc, 'PUT', `/api/sessions/${s.sessionId}/title`, { title: LONG_TITLE });
  expect(t.status, `PUT title: ${JSON.stringify(t.body)}`).toBeLessThan(300);
  await page.goto(`/?focus=${s.sessionId}`);
  const header = page.locator('[data-session-header]');
  const trigger = header.locator('h1 [data-app-switcher]');
  await expect(trigger, 'the title is the switcher').toBeVisible();
  await expect(trigger).toContainText(LONG_TITLE);
  await expect(page.locator('[data-app-switcher]'), 'one switcher in the page').toHaveCount(1);
  const headerBox = await boxOf(header, 'the header');
  const tBox = await boxOf(trigger, 'the title switcher');
  expect(inside(tBox, headerBox), 'the trigger within the header').toBe(true);
  expect(inside(await boxOf(trigger.locator('svg'), 'the chevron'), headerBox), 'the chevron within the header').toBe(true);
  expect(await hitIs(page, tBox.x + tBox.width / 2, tBox.y + tBox.height / 2, '[data-session-header] h1 [data-app-switcher]'), 'the trigger is hit at its centre').toBe(true);
  const menu = page.getByRole('menu');
  if (!isDesktop()) {
    const text = trigger.locator('span').first();
    expect(await text.evaluate((e) => e.scrollWidth > e.clientWidth), 'the title truncates').toBe(true);
    await trigger.tap();
  } else {
    await trigger.click();
  }
  await expect(menu.locator(`[data-app-id="${PROBE.id}"]`), 'the menu lists the probe').toBeVisible();
  await expect(menu.getByRole('menuitemradio').first(), 'Conductor first').toContainText('Conductor');
  const shot = test.info().outputPath('title-switcher.png');
  await page.screenshot({ path: shot });
  await test.info().attach('title-switcher', { path: shot, contentType: 'image/png' });
  const entry = menu.locator(`[data-app-id="${PROBE.id}"]`);
  if (isDesktop()) await entry.click(); else await entry.tap();
  await pageLoaded(page);
  const bar = view(page).locator('header');
  await expect(bar.getByRole('button', { name: 'Switch app', exact: true }), 'the full view\'s bar holds the switcher').toBeVisible();
  if (isDesktop()) {
    await bar.getByRole('button', { name: 'Switch app', exact: true }).click();
    await menu.getByRole('menuitemradio').first().click();
  } else {
    await expect(header, 'the full view replaces the session').toHaveCount(0);
    await bar.getByRole('button', { name: 'Close plugin', exact: true }).tap();
  }
  await expect(trigger, 'back on the session, the title is the switcher again').toBeVisible();
  await expect(page.locator('[data-app-switcher]'), 'one switcher in the page').toHaveCount(1);
  if (!isDesktop()) {
    // Last: Chrome fires no click for a tap right after a swipe (any button), so no tap may follow these.
    await swipeFrom(page, trigger, 80);
    await swipeFrom(page, trigger, -80);
    await expect(menu, 'a swipe from the title opens no menu').toHaveCount(0);
  }
}
