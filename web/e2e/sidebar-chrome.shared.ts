// The sidebar's two forms: a drawer on drawer viewports (phone, android), a fixed column on desktop.
// The bodies are shared by the per-project spec files.
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { spawnSession } from './harness/api.ts';
import { next } from './flows/ui.ts';

type Ctx = { page: Page; cc: Parameters<typeof spawnSession>[0] };

const isDesktop = () => test.info().project.name === 'desktop';
const openSheet = (page: Page) => page.locator('[data-slot="sheet-content"][data-state="open"]');

async function twoSessions(cc: Ctx['cc']) {
  const project = `e2e-chrome-${test.info().project.name}`;
  const a = await spawnSession(cc, project);
  const b = await spawnSession(cc, project);
  return { project, a: a.sessionId, b: b.sessionId };
}

// Invariant: the drawer opens from its toggle and closes from the scrim, Escape and navigating.
/** Drawer viewports: the toggle opens it; the scrim, Escape and navigating to a session close it. */
export async function drawerFlow({ page, cc }: Ctx): Promise<void> {
  test.skip(isDesktop(), 'a desktop has a column, not a drawer');
  const { project, a, b } = await twoSessions(cc);
  await page.goto(`/#session=${a}`);
  await expect(page.locator('#composer-input')).toBeEnabled();
  await expect(openSheet(page)).toHaveCount(0);

  await next.openSidebar(page);
  await expect(openSheet(page)).toBeVisible();

  // A press on the scrim, outside the drawer, closes it.
  const vp = page.viewportSize()!;
  await page.mouse.click(vp.width - 4, Math.round(vp.height / 2));
  await expect(openSheet(page)).toHaveCount(0);

  await next.openSidebar(page);
  await page.keyboard.press('Escape');
  await expect(openSheet(page)).toHaveCount(0);

  // Choosing a session in the drawer navigates there and closes it.
  await next.openSidebar(page);
  await (await next.sessionRow(page, project, b)).click();
  await expect(page).toHaveURL(new RegExp(`#session=${b}`));
  await expect(openSheet(page)).toHaveCount(0);
}

// Invariant: the desktop column has no toggle and is never collapsed by navigating.
/** Desktop: no drawer toggle, and navigating to a session never collapses the column. */
export async function desktopColumnFlow({ page, cc }: Ctx): Promise<void> {
  test.skip(!isDesktop(), 'drawer viewports have no fixed column');
  const { project, a, b } = await twoSessions(cc);
  await page.goto(`/#session=${a}`);
  await expect(page.locator('#composer-input')).toBeEnabled();
  const column = page.locator('[data-sidebar]:visible');
  await expect(column).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open sidebar' }).filter({ visible: true })).toHaveCount(0);

  await (await next.sessionRow(page, project, b)).click();
  await expect(page).toHaveURL(new RegExp(`#session=${b}`));
  await expect(column).toBeVisible();
  await expect(openSheet(page)).toHaveCount(0);
}

const SIDEBAR_KEY = 'code-conductor:sidebar-width';
/** SIDEBAR_MIN_WIDTH and SIDEBAR_DEFAULT_WIDTH (web/src/features/sidebar/derive.ts). */
const SIDEBAR_WIDTHS = [220, 288] as const;

/** `GET /api/plugins` (that exact path) lists one frontend app, so the header's Switch app button shows. */
async function serveOneApp(page: Page) {
  await page.route((u) => u.pathname === '/api/plugins', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ json: { rows: [{ id: 'chrome-app', name: 'Chrome App', enabled: true, hasFrontend: true, state: 'ready', frontendKeepAlive: false }], notices: [] } });
  });
}

type Box = { x: number; y: number; width: number; height: number };
const inside = (inner: Box, outer: Box) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;
const overlap = (a: Box, b: Box) => a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;

// Invariant: the header's controls (the Switch app button between the bell and Settings included) share one line and end on the content column's right edge, overlap nothing and are hit at their centres; on a drawer the close × is one of them; on desktop the row stays one line with every control inside the header at the narrowest and the default width, the wordmark scaled inside its h1.
/** The sidebar header's controls line up: one vertical centre, one right edge with the Conduct button. */
export async function headerAlignFlow({ page, cc }: Ctx): Promise<void> {
  await serveOneApp(page);
  const { sessionId: sid } = await spawnSession(cc, `e2e-chrome-align-${test.info().project.name}`);
  await page.goto(`/#session=${sid}`);
  await expect(page.locator('#composer-input')).toBeEnabled();
  await next.openSidebar(page);
  const root = isDesktop() ? page.locator('[data-sidebar]:visible') : openSheet(page);
  await expect(root).toBeVisible();
  const sidebar = isDesktop() ? root : root.locator('[data-sidebar]');
  // Measure after the slide-in, not mid-animation.
  await root.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));

  const rect = async (loc: Locator, name: string) => {
    const b = await loc.boundingBox();
    expect(b, name).not.toBeNull();
    expect(b!.width, name).toBeGreaterThan(0);
    expect(b!.height, name).toBeGreaterThan(0);
    return { midY: b!.y + b!.height / 2, right: b!.x + b!.width, box: b! };
  };
  const apps = sidebar.getByRole('button', { name: 'Switch app', exact: true });
  await expect(apps, 'the catalog loaded: the header holds Switch app').toBeVisible();
  const settings = await rect(sidebar.getByRole('button', { name: 'Settings', exact: true }), 'settings');
  const bell = await rect(sidebar.getByRole('button', { name: /^Turn notifications (on|off)$/ }), 'bell');
  const appsRect = await rect(apps, 'switch app');
  const conduct = await rect(sidebar.locator('[data-conduct]'), 'conduct');
  const close = root.getByRole('button', { name: 'Close', exact: true });

  expect(Math.abs(settings.midY - bell.midY), '⚙ and 🔔 on one line').toBeLessThanOrEqual(1);
  expect(Math.abs(appsRect.midY - bell.midY), 'Switch app on the bell\'s line').toBeLessThanOrEqual(1);
  expect(appsRect.box.x, 'Switch app is right of the bell').toBeGreaterThanOrEqual(bell.right - 0.5);
  expect(appsRect.right, 'Switch app is left of the gear').toBeLessThanOrEqual(settings.box.x + 0.5);
  expect(overlap(appsRect.box, bell.box) || overlap(appsRect.box, settings.box), 'Switch app overlaps neither neighbour').toBe(false);
  expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('button[aria-label="Switch app"]'), { x: appsRect.box.x + appsRect.box.width / 2, y: appsRect.box.y + appsRect.box.height / 2 }), 'Switch app is hit at its centre').toBe(true);
  if (isDesktop()) {
    await expect(close).toHaveCount(0);
    expect(Math.abs(settings.right - conduct.right), "⚙ ends on the content column's right edge").toBeLessThanOrEqual(1);
    for (const width of SIDEBAR_WIDTHS) {
      await page.evaluate(([k, w]) => localStorage.setItem(k, String(w)), [SIDEBAR_KEY, width] as const);
      await page.reload();
      await expect(page.locator('#composer-input')).toBeEnabled();
      const column = page.locator('[data-sidebar]:visible');
      await expect(column.getByRole('button', { name: 'Switch app', exact: true }), `${width}px: the button shows`).toBeVisible();
      const columnBox = (await column.boundingBox())!;
      expect(Math.round(columnBox.width), `fixture check: the column is ${width}px wide`).toBe(width);
      const h1 = column.getByRole('heading', { level: 1 });
      const row = h1.locator('xpath=../..');
      const rowBox = (await row.boundingBox())!;
      const buttons = row.locator('button');
      const boxes: Box[] = [];
      for (const b of await buttons.all()) boxes.push((await b.boundingBox())!);
      expect(boxes.length, `${width}px: the header's controls`).toBeGreaterThanOrEqual(4);
      expect(new Set(boxes.map((b) => Math.round(b.y + b.height / 2))).size, `${width}px: one line`).toBe(1);
      for (const [i, b] of boxes.entries()) {
        expect(inside(b, rowBox), `${width}px: control ${i} inside the header`).toBe(true);
        expect(b.width, `${width}px: control ${i} keeps its width`).toBeGreaterThanOrEqual(28);
        for (const o of boxes.slice(i + 1)) expect(overlap(b, o), `${width}px: controls overlap`).toBe(false);
      }
      const h1Box = (await h1.boundingBox())!;
      const mark = (await h1.locator('svg').first().boundingBox())!;
      expect(inside(mark, h1Box), `${width}px: the wordmark lies inside the title box (scaled, not cut)`).toBe(true);
      const shot = test.info().outputPath(`sidebar-header-${width}.png`);
      await row.screenshot({ path: shot });
      await test.info().attach(`sidebar-header-${width}`, { path: shot, contentType: 'image/png' });
    }
    return;
  }
  const x = await rect(close, 'close');
  expect(Math.abs(x.midY - settings.midY), "× on the header controls' line").toBeLessThanOrEqual(1);
  expect(Math.abs(x.midY - bell.midY), '× on the bell\'s line').toBeLessThanOrEqual(1);
  expect(Math.abs(x.right - conduct.right), "× ends on the content column's right edge").toBeLessThanOrEqual(1);
}
