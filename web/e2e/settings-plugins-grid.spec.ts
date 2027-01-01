// Settings → Plugins lays both lists out as a responsive card grid that follows
// the Settings column (several columns on a wide one, one on a phone), with one
// list shown per tab. Rows and library entries are served page-locally; nothing
// on the shared cc is written.
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { SESSION_WIDTH_DEFAULT, SESSION_WIDTH_MIN } from '../src/app/sessionWidthScale.ts';

// Underscores and dots, not hyphens: CSS breaks a word at a hyphen, so only this form is unbreakable.
const LONG = 'Extremely_Long_Unbreakable_Token_For_Layout_Testing.v2';
const EPS = 0.5;
// The storage keys the sidebar width and the session column are persisted under (e2e cannot import them).
const SIDEBAR_KEY = 'code-conductor:sidebar-width';
const COLUMN_KEY = 'code-conductor:session-column';

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `grid-plug-${n}`, name: `Grid Plug ${n}`, project: `grid-proj-${n}`, state: 'stopped', enabled: true, hasBackend: true, localOnly: [], ...over,
});
const longRow = row(0, {
  id: 'grid-plug-long', name: LONG, project: LONG, errors: [`${LONG} ${LONG}`], conventions: [{ name: LONG, description: LONG }],
  exits: [{ pid: 1, startedAt: new Date(0).toISOString(), at: new Date(0).toISOString(), how: 'exit', code: 1, signal: null, stopRequested: false, lastAliveAt: null }],
  setup: { entryId: 'grid-lib-long', hook: 'postPull', command: LONG, state: 'failed', startedAt: new Date(0).toISOString(), finishedAt: new Date(0).toISOString(), code: 1, tail: `${LONG} ${LONG}` },
});
const entry = (n: number, over: Record<string, unknown> = {}) => ({
  id: `grid-lib-${n}`, name: `Grid Lib ${n}`, description: 'A page-local library entry.', repo: `https://example.test/grid-lib-${n}`,
  installed: false, installedAs: null, updateAvailable: false, ...over,
});
const longEntry = entry(0, { id: 'grid-lib-long', name: LONG, repo: `https://example.test/${LONG}/${LONG}/${LONG}`, installed: true, installedAs: LONG, updateAvailable: true, postPull: LONG });

type Setup = { viewport: { width: number; height: number }; sidebar: number; column?: { width: number; full: boolean }; rows: unknown[]; entries: unknown[] };

async function openPlugins(page: Page, s: Setup): Promise<void> {
  await page.route('**/api/plugins', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { rows: s.rows, notices: [] } }) : r.fallback()));
  await page.route('**/api/plugins/library', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { entries: s.entries, skipped: [] } }) : r.fallback()));
  await page.setViewportSize(s.viewport);
  await page.goto('/#settings/plugins');
  await page.evaluate(([sk, w, ck, c]) => {
    localStorage.setItem(sk, w);
    if (c) localStorage.setItem(ck, c); else localStorage.removeItem(ck);
  }, [SIDEBAR_KEY, String(s.sidebar), COLUMN_KEY, s.column ? JSON.stringify(s.column) : ''] as const);
  await page.reload();
  await expect(page.locator('[data-plugins-tabs]')).toBeVisible();
}

async function showTab(page: Page, tab: 'Installed' | 'Library'): Promise<void> {
  const trigger = page.locator('[data-plugins-tabs]').getByRole('tab', { name: new RegExp(`^${tab}`) });
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-selected', 'true');
}

const listOf = (page: Page, tab: 'Installed' | 'Library') => page.getByTestId(tab === 'Installed' ? 'plugin-list' : 'library-list');
const cardsOf = (page: Page, tab: 'Installed' | 'Library') => listOf(page, tab).locator(tab === 'Installed' ? '[data-plugin]' : '[data-entry]');

async function boxes(cards: Locator): Promise<{ left: number; right: number; width: number }[]> {
  return cards.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { left: Math.round(r.left), right: r.right, width: r.width }; }));
}
const columns = async (cards: Locator) => new Set((await boxes(cards)).map((b) => b.left)).size;

async function noSidewaysScroll(page: Page, label: string): Promise<void> {
  const o = await page.evaluate(() => {
    const de = document.documentElement;
    const col = document.querySelector('[data-settings-view] > .overflow-y-auto')!;
    return { doc: de.scrollWidth - de.clientWidth, col: col.scrollWidth - col.clientWidth };
  });
  expect(o.doc, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(0);
  expect(o.col, `${label}: the Settings column scrolls sideways`).toBeLessThanOrEqual(0);
}

/** Every card's box sits inside its grid, no visible descendant or painted text leaves its card, and the grid itself does not scroll sideways. */
async function expectContained(page: Page, tab: 'Installed' | 'Library', label: string): Promise<void> {
  await expect(cardsOf(page, tab).first()).toBeVisible();
  const r = await listOf(page, tab).evaluate((grid, eps) => {
    const g = grid.getBoundingClientRect();
    const escapes: string[] = [];
    for (const card of Array.from(grid.children)) {
      const c = card.getBoundingClientRect();
      if (c.left < g.left - eps || c.right > g.right + eps) escapes.push(`card ${card.getAttribute('data-plugin') ?? card.getAttribute('data-entry')} leaves the grid`);
      // Painted text that outruns a shrunk element's own box shows up only as the card's scrollable overflow.
      const over = card.scrollWidth - card.clientWidth;
      if (over > eps) escapes.push(`card ${card.getAttribute('data-plugin') ?? card.getAttribute('data-entry')} scrolls sideways by ${over}px`);
      for (const d of Array.from(card.querySelectorAll('*'))) {
        const b = d.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        if (b.left < c.left - eps || b.right > c.right + eps) escapes.push(`${d.tagName.toLowerCase()} "${(d.textContent ?? '').trim().slice(0, 30)}" [${Math.round(b.left)}..${Math.round(b.right)}] outside card [${Math.round(c.left)}..${Math.round(c.right)}]`);
      }
    }
    return { escapes, over: grid.scrollWidth - grid.clientWidth };
  }, EPS);
  expect(r.escapes, `${label}: descendants outside their card`).toEqual([]);
  expect(r.over, `${label}: the grid scrolls sideways`).toBeLessThanOrEqual(0);
}

const WIDE = { viewport: { width: 1920, height: 1080 }, sidebar: 220, column: { width: SESSION_WIDTH_MIN, full: true } };

test.describe('Settings → Plugins grid', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop-only point');
  });

  // A wide Settings column holds several cards per row in both lists.
  test('a Full-width column on a wide screen lays both lists out in several columns', async ({ page }) => {
    await openPlugins(page, { ...WIDE, rows: [longRow, ...[1, 2, 3, 4, 5].map((n) => row(n))], entries: [longEntry, ...[1, 2, 3, 4, 5].map((n) => entry(n))] });
    await expect(cardsOf(page, 'Installed')).toHaveCount(6);
    expect(await columns(cardsOf(page, 'Installed')), 'installed columns').toBeGreaterThanOrEqual(3);
    await showTab(page, 'Library');
    await expect(cardsOf(page, 'Library')).toHaveCount(6);
    expect(await columns(cardsOf(page, 'Library')), 'library columns').toBeGreaterThanOrEqual(3);
  });

  // Unbreakable text wraps or truncates inside its card; nothing makes the page or the column scroll sideways.
  test('long unbreakable names, errors and repo URLs stay inside their cards and nothing scrolls sideways', async ({ page }) => {
    await openPlugins(page, { ...WIDE, rows: [longRow, ...[1, 2, 3].map((n) => row(n))], entries: [longEntry, ...[1, 2, 3].map((n) => entry(n))] });
    for (const tab of ['Installed', 'Library'] as const) {
      await showTab(page, tab);
      await expect(cardsOf(page, tab).first()).toBeVisible();
      await expectContained(page, tab, tab);
      await noSidewaysScroll(page, tab);
    }
    const repo = page.locator('[data-entry="grid-lib-long"] .truncate');
    const t = await repo.evaluate((e) => ({ scroll: e.scrollWidth, client: e.clientWidth, right: e.getBoundingClientRect().right, card: e.closest('[data-entry]')!.getBoundingClientRect().right }));
    expect(t.scroll, 'the long repo line is truncated').toBeGreaterThan(t.client);
    expect(t.right, 'its right edge stays inside the card').toBeLessThanOrEqual(t.card + EPS);
  });

  // The narrowest desktop card: a 768px viewport with the widest sidebar leaves a card of about 130px.
  test('at 768px beside the widest sidebar every card still holds its content, badges included', async ({ page }) => {
    await openPlugins(page, { viewport: { width: 768, height: 900 }, sidebar: 560, rows: [longRow, row(1)], entries: [longEntry, entry(1)] });
    for (const tab of ['Installed', 'Library'] as const) {
      await showTab(page, tab);
      await expectContained(page, tab, `${tab} @ 768px, sidebar 560`);
    }
  });

  // auto-fill: a lone card keeps one column's width rather than spanning the whole grid.
  test('a single installed plugin does not stretch across the grid', async ({ page }) => {
    await openPlugins(page, { ...WIDE, rows: [row(1)], entries: [] });
    await expect(cardsOf(page, 'Installed')).toHaveCount(1);
    const card = (await boxes(cardsOf(page, 'Installed')))[0];
    const grid = (await listOf(page, 'Installed').boundingBox())!;
    expect(card.width, 'the lone card is narrower than half the grid').toBeLessThan(grid.width / 2);
  });

  // The grid follows the Settings column: a Normal width holds one column, whatever the screen.
  test('a Normal column holds one column of cards', async ({ page }) => {
    await openPlugins(page, { viewport: { width: 1440, height: 900 }, sidebar: 288, column: { width: SESSION_WIDTH_DEFAULT, full: false }, rows: [1, 2, 3, 4].map((n) => row(n)), entries: [1, 2, 3, 4].map((n) => entry(n)) });
    await expect(cardsOf(page, 'Installed')).toHaveCount(4);
    expect(await columns(cardsOf(page, 'Installed'))).toBe(1);
    await showTab(page, 'Library');
    await expect(cardsOf(page, 'Library')).toHaveCount(4);
    expect(await columns(cardsOf(page, 'Library'))).toBe(1);
  });
});

test.describe('Settings → Plugins grid on a phone', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'phone-only point');
  });

  // One column at the project's viewport and at the 320px floor, with every control inside its card and the tab list on screen.
  test('both lists stay one readable column with no sideways scroll, at the phone viewport and at 320px', async ({ page }) => {
    const size = page.viewportSize()!;
    // A running row behind its checkout has the most controls: Stop, Restart, version, Auto-start, Disable and Details.
    const fullRow = row(1, { state: 'ready', stale: true });
    const fullEntry = entry(1, { installed: true, installedAs: 'grid-proj-1', updateAvailable: true });
    await openPlugins(page, { viewport: size, sidebar: 220, rows: [longRow, fullRow, row(2)], entries: [longEntry, fullEntry, entry(2)] });
    for (const width of [size.width, 320]) {
      await page.setViewportSize({ width, height: size.height });
      for (const tab of ['Installed', 'Library'] as const) {
        await showTab(page, tab);
        await expect(cardsOf(page, tab).first()).toBeVisible();
        const label = `${tab} @ ${width}px`;
        expect(await columns(cardsOf(page, tab)), `${label}: columns`).toBe(1);
        await noSidewaysScroll(page, label);
        const tabs = (await page.locator('[data-plugins-tabs] [role="tablist"]').boundingBox())!;
        expect(tabs.x, `${label}: tab list left`).toBeGreaterThanOrEqual(-EPS);
        expect(tabs.x + tabs.width, `${label}: tab list right`).toBeLessThanOrEqual(width + EPS);
        const stray = await cardsOf(page, tab).evaluateAll((cards) => cards.flatMap((c) => {
          const cb = c.getBoundingClientRect();
          return Array.from(c.querySelectorAll('button, select, [role="switch"]')).filter((e) => {
            const r = e.getBoundingClientRect();
            return r.left < cb.left - 0.5 || r.right > cb.right + 0.5;
          }).map((e) => e.textContent?.trim() || e.getAttribute('aria-label') || e.tagName);
        }));
        expect(stray, `${label}: controls outside their card`).toEqual([]);
      }
      await showTab(page, 'Installed');
      const card = page.locator('[data-plugin="grid-plug-1"]');
      const controls = await card.locator('button, select').evaluateAll((els) => els.map((e) => {
        const r = e.getBoundingClientRect();
        return { name: e.getAttribute('aria-label') ?? e.textContent!.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      }));
      for (const name of ['Stop', 'Restart', 'Disable', 'Details of Grid Lib 1']) expect(controls.map((c) => c.name), `@ ${width}px`).toContain(name);
      const overlaps = controls.flatMap((a, i) => controls.slice(i + 1).filter((b) => a.left < b.right - EPS && b.left < a.right - EPS && a.top < b.bottom - EPS && b.top < a.bottom - EPS).map((b) => `${a.name} / ${b.name}`));
      expect(overlaps, `@ ${width}px: controls over one another`).toEqual([]);
      await card.getByRole('button', { name: 'Details of Grid Lib 1' }).click();
      const dialog = page.locator('[data-dialog="plugin-details"]');
      await expect(dialog.getByText('No info page yet')).toBeInViewport({ ratio: 1 });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect(card.getByRole('button', { name: 'Details of Grid Lib 1' })).toBeFocused();
    }
  });
});
