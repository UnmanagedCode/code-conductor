// The Apps menu in a real browser against a synthetic catalog of about two dozen apps: the menu's box
// and scroll, the sticky filter, the pin buttons and the icons laid out inside their rows, the
// filter's focus rule (fine pointer takes it, coarse does not), and a pin that survives a reload.
// The bodies are shared by the spec file; this module declares no tests.
import type { Locator, Page } from '@playwright/test';
import { expect, test, type Cc } from './harness/fixtures.ts';
import { next } from './flows/ui.ts';
import { PLUGIN_ICONS } from '../../shared/pluginIcons.ts';

type Args = { page: Page; cc: Cc };
type Box = { x: number; y: number; width: number; height: number };

const LONG_ID = 'long-one';
const LONG_LABEL = 'An app whose navigation label runs far past the width of the menu it is listed in'.repeat(2);
const CATEGORIES = ['Planning', 'Review', 'Runtime', 'Tools'];

type Row = { id: string; name: string; navLabel?: string; enabled: true; hasFrontend: true; state: 'ready'; frontendKeepAlive: false; icon: string | null; category: string | null };
/** About 26 enabled frontend rows: four categories (one spelled in two cases), uncategorised ones, built-in icons and null icons, and one label too long for the menu. */
export function catalog(): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 24; i++) {
    const cat = i % 6 === 5 ? null : CATEGORIES[i % 4]!;
    rows.push({
      id: `app-${String(i).padStart(2, '0')}`, name: `Code App ${i}`, enabled: true, hasFrontend: true, state: 'ready', frontendKeepAlive: false,
      icon: i % 3 === 2 ? null : PLUGIN_ICONS[i % PLUGIN_ICONS.length]!,
      category: cat !== null && i % 8 === 1 ? cat.toLowerCase() : cat,
    });
  }
  rows.push({ id: LONG_ID, name: 'Long', navLabel: LONG_LABEL, enabled: true, hasFrontend: true, state: 'ready', frontendKeepAlive: false, icon: 'globe', category: 'Tools' });
  rows.push({ id: 'zz-last', name: 'Zzz last', enabled: true, hasFrontend: true, state: 'ready', frontendKeepAlive: false, icon: 'rocket', category: null });
  return rows;
}

/** `GET /api/plugins` (that exact path) answers with the synthetic catalog. */
async function serveCatalog(page: Page) {
  await page.route((u) => u.pathname === '/api/plugins', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ json: { rows: catalog(), notices: [] } });
  });
}

const menu = (page: Page) => page.getByRole('menu');
const filter = (page: Page) => menu(page).getByRole('textbox', { name: 'Filter apps' });
const entry = (page: Page, id: string) => menu(page).locator(`[data-app-id="${id}"]`);

async function boxOf(l: Locator, what: string): Promise<Box> {
  const b = await l.boundingBox();
  expect(b, `${what} has a box`).not.toBeNull();
  return b!;
}
const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;
const inside = (inner: Box, outer: Box) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && right(inner) <= right(outer) + 0.5 && bottom(inner) <= bottom(outer) + 0.5;

async function openMenu(page: Page) {
  await serveCatalog(page);
  await page.goto('/');
  await next.openSwitcher(page);
  // The menu opens with a zoom animation, which scales every box read while it runs.
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
}

export async function layoutFlow({ page }: Args): Promise<void> {
  // Invariant: with two dozen apps the menu stays inside the viewport, scrolls under a sticky filter, never overflows sideways, ellipsizes a long label inside its row, and lays each icon and pin button inside its row without a header overlapping an entry.
  await openMenu(page);
  const m = menu(page);
  const mb = await boxOf(m, 'the menu');
  const vp = page.viewportSize()!;
  expect(inside(mb, { x: 0, y: 0, width: vp.width, height: vp.height }), 'the menu sits inside the viewport').toBe(true);
  expect(await m.evaluate((el) => el.scrollHeight > el.clientHeight), 'the content scrolls').toBe(true);
  expect(await m.evaluate((el) => el.scrollWidth <= el.clientWidth), 'no horizontal overflow').toBe(true);

  await m.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(filter(page), 'the filter stays after scrolling to the bottom').toBeVisible();
  const fb = await boxOf(filter(page), 'the filter');
  expect(fb.y >= mb.y - 0.5 && fb.y - mb.y < 12, `the filter is at the menu's top, not scrolled out of it (offset ${fb.y - mb.y})`).toBe(true);
  // The strip above the filter (inside the border, over the menu's padding) belongs to the filter's wrapper, never to a row scrolling under it.
  const leaks = await m.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const out: string[] = [];
    for (let top = 40; top <= 160; top += 5) {
      el.scrollTop = top;
      for (const dy of [1.5, 2.5, 3.5, 4.5]) {
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + dy);
        if (hit?.closest('[data-app-id], [data-app-pin], [data-slot="dropdown-menu-label"], [data-slot="dropdown-menu-separator"]')) out.push(`scrollTop ${top}, ${dy}px below the menu's top: ${hit.outerHTML.slice(0, 80)}`);
      }
    }
    return out;
  });
  expect(leaks, 'no scrolled content shows or is hit above the sticky filter').toEqual([]);
  await m.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = await boxOf(m.locator('[data-app-id]').last(), 'the last entry');
  expect(last.y >= mb.y && bottom(last) <= bottom(mb) + 0.5, 'the last entry is visible').toBe(true);
  await m.evaluate((el) => { el.scrollTop = 0; });

  const long = entry(page, LONG_ID);
  await long.scrollIntoViewIfNeeded();
  expect(inside(await boxOf(long, 'the long row'), mb), 'the long row stays inside the menu').toBe(true);
  expect(await long.locator('span.truncate').evaluate((el) => [el.scrollWidth > el.clientWidth, getComputedStyle(el).textOverflow]), 'the long label overflows and is ellipsized').toEqual([true, 'ellipsis']);

  for (const id of ['app-00', 'app-05', LONG_ID]) {
    const e = entry(page, id);
    await e.scrollIntoViewIfNeeded();
    const eb = await boxOf(e, `${id} row`);
    expect(inside(await boxOf(e.locator('svg').first(), `${id} icon`), eb), `${id}: the icon is inside its row`).toBe(true);
    const pin = m.locator(`[data-app-pin="${id}"]`);
    const pb = await boxOf(pin, `${id} pin`);
    expect(inside(pb, eb), `${id}: the pin button is inside its row`).toBe(true);
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest('button')?.getAttribute('data-app-pin'), [pb.x + pb.width / 2, pb.y + pb.height / 2] as const), `${id}: a click at the pin's centre hits it`).toBe(id);
  }

  // The pin shows on hover and on a coarse pointer, and is hidden at rest otherwise: the computed opacity, since Playwright counts opacity 0 as visible.
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const opacity = () => m.locator('[data-app-pin="app-05"]').evaluate((el) => getComputedStyle(el).opacity);
  await page.mouse.move(1, 1);
  if (coarse) expect(await opacity(), 'a coarse pointer shows the pin at rest').toBe('1');
  else {
    expect(await opacity(), 'the pin is hidden at rest').toBe('0');
    await entry(page, 'app-05').hover();
    expect(await opacity(), 'hovering its row shows the pin').toBe('1');
  }

  const groups = m.getByRole('group');
  for (let i = 0; i < await groups.count(); i++) {
    const g = groups.nth(i);
    const heading = g.locator('[data-slot="dropdown-menu-label"]');
    if (!(await heading.count())) continue;
    const hb = await boxOf(heading, 'a group header');
    const first = g.locator('[data-app-id]').first();
    if (await first.count()) expect(bottom(hb) <= (await boxOf(first, 'its first entry')).y + 0.5, 'the header sits above its entries').toBe(true);
  }
}

export async function focusFlow({ page }: Args): Promise<void> {
  // Invariant: a fine pointer lands focus in the filter and typing then Enter opens the first match; a coarse pointer keeps it out (no on-screen keyboard) and its field text is at least 16px.
  await openMenu(page);
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  expect(coarse, 'fixture check: the phone project is coarse, desktop is fine').toBe(test.info().project.name === 'phone');
  if (!coarse) {
    await expect(filter(page)).toBeFocused();
    await page.keyboard.type('app 7');
    await expect(menu(page).locator('[data-app-id]')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#plugin\/app-07\//);
  } else {
    await expect(filter(page)).not.toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.closest('[role="menu"]') !== null), 'focus is inside the menu').toBe(true);
    expect(await filter(page).evaluate((el) => parseFloat(getComputedStyle(el).fontSize)), 'field text is at least 16px').toBeGreaterThanOrEqual(16);
  }
}

export async function pinReloadFlow({ page }: Args): Promise<void> {
  // Invariant: a pin stays in the menu open, and after a reload the app is under Pinned.
  await openMenu(page);
  const e = entry(page, 'app-03');
  await e.hover();
  await menu(page).locator('[data-app-pin="app-03"]').click();
  await expect(menu(page), 'the menu stays open').toBeVisible();
  await expect(menu(page).getByRole('group', { name: 'Pinned' }).locator('[data-app-id="app-03"]')).toHaveCount(1);
  await page.reload();
  await next.openSwitcher(page);
  await expect(menu(page).getByRole('group', { name: 'Pinned' }).locator('[data-app-id="app-03"]')).toHaveCount(1);
  await expect(menu(page).getByRole('group', { name: 'Pinned' }).locator('[data-app-id]')).toHaveCount(1);
}
