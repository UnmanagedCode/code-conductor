// Settings → Plugins' geometry: the list beside the details where there is room and one of them at a time where there is
// not, with unbreakable names and every notice on. Rows, entries and info pages are served page-locally; nothing on the
// shared cc is written.
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { SESSION_WIDTH_DEFAULT, SESSION_WIDTH_MIN } from '../src/app/sessionWidthScale.ts';

// Underscores and dots, not hyphens: CSS breaks a word at a hyphen, so only this form is unbreakable.
const LONG = 'Extremely_Long_Unbreakable_Token_For_Layout_Testing.v2';
const EPS = 0.5;
// The storage keys the sidebar width and the session column are persisted under (e2e cannot import them).
const SIDEBAR_KEY = 'code-conductor:sidebar-width';
const COLUMN_KEY = 'code-conductor:session-column';
const FULL = { width: SESSION_WIDTH_MIN, full: true };
const AT = new Date(0).toISOString();

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `pane-plug-${n}`, name: `Pane Plug ${n}`, project: `pane-proj-${n}`, state: 'stopped', enabled: true, hasBackend: true, localOnly: [], ...over,
});
const entry = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `pane-lib-${n}`, name: `Pane Lib ${n}`, description: 'A page-local library entry.', repo: `https://example.test/pane-lib-${n}`,
  installed: false, installedAs: null, updateAvailable: false, ...over,
});
// Everything a plugin can have to say at once.
const LONG_ROW = row(0, {
  id: 'pane-plug-long', name: LONG, project: LONG, state: 'ready', stale: true, version: LONG, gitHead: 'abcdef012345', port: 65535, system: LONG, localOnly: ['PLUGIN_DIR_LOCAL_ONLY'],
  manifestSource: { type: 'worktree', name: LONG }, errors: [`${LONG} ${LONG}`], warnings: [LONG], crashTail: `${LONG}${LONG}`, roles: [{}], conventions: [{ name: LONG, description: LONG, hasScaffold: true }],
  exits: [{ pid: 1, startedAt: AT, at: AT, how: 'exit', code: 1, signal: null, stopRequested: false, lastAliveAt: null }],
  setup: { entryId: 'pane-lib-long', hook: 'postPull', command: LONG, state: 'failed', startedAt: AT, finishedAt: AT, code: 1, tail: `${LONG} ${LONG}` },
});
const LONG_ENTRY = entry(0, {
  id: 'pane-lib-long', name: LONG, description: `${LONG} ${'A description that goes on. '.repeat(6)}`, repo: `https://example.test/${LONG}/${LONG}/${LONG}`,
  installed: true, installedAs: LONG, updateAvailable: true, postPull: LONG, infoBranch: 'info',
});
const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i + 1));

const svg = (w: number, h: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="teal"/></svg>`;
const IMAGES: Record<string, string> = { wide: svg(1600, 900), tall: svg(780, 1688), other: svg(1200, 600) };
const PAGE = [
  `# ${LONG}${LONG}`, LONG.repeat(4), '![wide](images/wide.png)',
  '## Beside', 'Text that stands beside its screenshot.', '![tall](images/tall.png)',
  '## Two', 'First words.', '![wide](images/wide.png)', 'Middle words.', '![other](images/other.png)', 'Last words.',
  '## Plain', ...many(25, (i) => `Paragraph ${i}`), 'The last line',
].join('\n\n');

type Setup = { viewport: { width: number; height: number }; sidebar?: number; column?: { width: number; full: boolean }; rows?: unknown[]; entries?: unknown[]; info?: string };

async function openPlugins(page: Page, { viewport, sidebar = 220, column = FULL, rows = [LONG_ROW, ...many(30, (n) => row(n))], entries = [LONG_ENTRY, ...many(4, (n) => entry(n))], info = PAGE }: Setup): Promise<void> {
  await page.route('**/api/plugins', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { rows, notices: [] } }) : r.fallback()));
  await page.route('**/api/plugins/library', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { entries, skipped: [], notices: [] } }) : r.fallback()));
  await page.route('**/api/plugins/library/*/info', (r) => r.fulfill({ json: { commit: 'c1', markdown: info, images: Object.keys(IMAGES).map((n) => `${n}.png`) } }));
  await page.route('**/api/plugins/library/*/info/images/*', (r) => r.fulfill({ contentType: 'image/svg+xml', body: IMAGES[/images\/(\w+)\.png/.exec(r.request().url())![1]] }));
  await page.setViewportSize(viewport);
  await page.goto('/#settings/plugins');
  await page.evaluate(([sk, w, ck, c]) => { localStorage.setItem(sk, w); localStorage.setItem(ck, c); }, [SIDEBAR_KEY, String(sidebar), COLUMN_KEY, JSON.stringify(column)] as const);
  await page.reload();
  await expect(listOf(page).getByRole('heading', { level: 3 }).first()).toBeVisible();
}

const listOf = (page: Page) => page.getByRole('region', { name: 'Plugins', exact: true });
const nameOf = (page: Page, name: string) => listOf(page).getByRole('button', { name, exact: true });
const rowOf = (page: Page, name: string) => listOf(page).getByRole('listitem').filter({ has: page.getByRole('button', { name, exact: true }) });
const detailsOf = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
/** The element that scrolls `inner`. */
const scrollerOf = (inner: Locator) => inner.evaluateHandle((e) => {
  let s: Element | null = e;
  while (s && !/auto|scroll/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
  return s!;
});

async function loadImages(scope: Locator): Promise<void> {
  for (const img of await scope.getByRole('img').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  }
}

/** The contrast of an element's text with what is painted behind it. */
const contrastOf = (text: Locator) => text.evaluate((el) => {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const over = (colors: string[]) => {
    ctx.clearRect(0, 0, 1, 1);
    for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
    const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const behind: string[] = [];
  for (let e: Element | null = el; e; e = e.parentElement) behind.unshift(getComputedStyle(e).backgroundColor);
  const [a, b] = [over(behind), over([...behind, getComputedStyle(el).color])].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
});

/** Nothing on the page scrolls sideways, and no visible part of `scope` leaves the box that scrolls it. */
async function noSidewaysScroll(scope: Locator, label: string): Promise<void> {
  const found = await scope.evaluate((root, eps) => {
    const out: string[] = [];
    const de = document.documentElement;
    if (de.scrollWidth > de.clientWidth) out.push(`the page by ${de.scrollWidth - de.clientWidth}px`);
    for (let e: Element | null = root; e; e = e.parentElement) if (e.scrollWidth - e.clientWidth > eps) out.push(`${e.tagName.toLowerCase()}.${e.className.slice(0, 60)} by ${e.scrollWidth - e.clientWidth}px`);
    const box = root.getBoundingClientRect();
    for (const d of Array.from(root.querySelectorAll('*'))) {
      const b = d.getBoundingClientRect();
      // Screen-reader text is a 1px box; text inside a box that cuts or scrolls it is judged by that box.
      if (b.width <= 1 || b.height <= 1 || d.parentElement!.closest('pre, .truncate, table')) continue;
      if (b.left < box.left - eps || b.right > box.right + eps) out.push(`${d.tagName.toLowerCase()} "${(d.textContent ?? '').trim().slice(0, 30)}" [${Math.round(b.left)}..${Math.round(b.right)}] outside [${Math.round(box.left)}..${Math.round(box.right)}]`);
    }
    return out;
  }, EPS);
  expect(found, `${label}: sideways overflow`).toEqual([]);
}

test.describe('Settings → Plugins on a desktop', () => {
  test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name !== 'desktop', 'desktop-only point'); });

  test('the list and the details stand side by side at 1440 and 1920, and each scrolls alone', async ({ page }) => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
      const at = `at ${viewport.width}px`;
      await openPlugins(page, { viewport });
      await nameOf(page, LONG).click();
      const details = detailsOf(page, LONG);
      await expect(details, at).toBeVisible();
      await expect(details.getByText('The last line')).toBeAttached();
      const [l, d] = [(await listOf(page).boundingBox())!, (await details.boundingBox())!];
      expect(l.x + l.width, `the list is left of the details ${at}`).toBeLessThanOrEqual(d.x + 1);
      await noSidewaysScroll(listOf(page), `list ${at}`);
      await noSidewaysScroll(details, `details ${at}`);

      const list = await scrollerOf(nameOf(page, 'Pane Plug 30'));
      const pane = await scrollerOf(details.getByText('The last line'));
      const settings = page.locator('[data-settings-view] > .overflow-y-auto');
      const tops = async () => [await list.evaluate((e) => e.scrollTop), await pane.evaluate((e) => e.scrollTop), await settings.evaluate((e) => e.scrollTop)];
      expect(await settings.evaluate((e) => e.scrollHeight - e.clientHeight), `the page itself has nothing to scroll ${at}`).toBeLessThanOrEqual(1);
      await nameOf(page, 'Pane Plug 30').scrollIntoViewIfNeeded();
      const [listTop, , pageTop] = await tops();
      expect(listTop, `the list scrolled ${at}`).toBeGreaterThan(0);
      expect(pageTop, `the page did not ${at}`).toBe(0);
      expect((await tops())[1], `nor did the details ${at}`).toBe(0);
      await details.getByText('The last line').scrollIntoViewIfNeeded();
      expect((await tops())[1], `the details scrolled ${at}`).toBeGreaterThan(0);
      expect((await tops())[0], `the list stayed ${at}`).toBe(listTop);
    }
  });

  test("a row's action shows on hover and on focus without changing the row's height", async ({ page }) => {
    await openPlugins(page, { viewport: { width: 1440, height: 900 } });
    // The longest label, which a name has to make room for.
    const long = rowOf(page, LONG);
    const action = long.getByRole('button').nth(1);
    await expect(action).toHaveCSS('opacity', '0');
    const height = (await long.boundingBox())!.height;
    for (const show of [() => long.hover(), async () => { await page.mouse.move(0, 0); await nameOf(page, LONG).focus(); }]) {
      await show();
      await expect(action).toHaveCSS('opacity', '1');
      expect((await long.boundingBox())!.height).toBe(height);
      const [n, a, r] = [(await nameOf(page, LONG).boundingBox())!, (await action.boundingBox())!, (await long.boundingBox())!];
      expect(n.x + n.width, 'the name ends before the action').toBeLessThanOrEqual(a.x + 1);
      expect(a.x + a.width, 'the action is inside the row').toBeLessThanOrEqual(r.x + r.width);
    }
  });

  test("the other rows' actions stay hidden while an action runs", async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    await page.route('**/api/plugins/library/*/install', async (r) => { await held; await r.fulfill({ status: 409, json: { error: 'busy elsewhere' } }); });
    await openPlugins(page, { viewport: { width: 1440, height: 900 } });
    await rowOf(page, 'Pane Lib 1').getByRole('button', { name: 'Install Pane Lib 1' }).click();
    const other = rowOf(page, 'Pane Plug 1').getByRole('button').nth(1);
    await expect(other).toBeDisabled();
    await expect(other).toHaveCSS('opacity', '0');
    release();
    await expect(other).toBeEnabled();
  });

  test('a narrow session column on a wide window shows one pane at a time', async ({ page }) => {
    await openPlugins(page, { viewport: { width: 1920, height: 1080 }, column: { width: SESSION_WIDTH_DEFAULT, full: false } });
    await nameOf(page, 'Pane Plug 1').click();
    await expect(detailsOf(page, 'Pane Plug 1')).toBeVisible();
    await expect(listOf(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'All plugins' }).click();
    await expect(nameOf(page, 'Pane Plug 1')).toBeFocused();
  });

  test('a width that crosses the two-pane limit keeps what is read, what has the focus and the place in the list', async ({ page }) => {
    let reads = 0;
    page.on('request', (r) => { if (r.url().endsWith('/pane-lib-long/info')) reads++; });
    await openPlugins(page, { viewport: { width: 1440, height: 900 } });
    await nameOf(page, LONG).click();
    const details = detailsOf(page, LONG);
    await expect(details.getByText('The last line')).toBeAttached();
    await loadImages(details);
    await nameOf(page, 'Pane Plug 20').scrollIntoViewIfNeeded();
    const top = () => scrollerOf(nameOf(page, LONG)).then((s) => s.evaluate((e) => e.scrollTop));
    const before = await top();
    expect(before, 'fixture check: the list is scrolled').toBeGreaterThan(100);
    const log = details.getByRole('button', { name: 'Log', exact: true });
    await log.focus();
    const read = details.getByText('Paragraph 12', { exact: true });
    await read.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    for (const width of [900, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(listOf(page)).toHaveCount(width === 900 ? 0 : 1);
      await expect(log, `the focus at ${width}px`).toBeFocused();
      await expect(read, `what was read at ${width}px`).toBeInViewport();
    }
    expect(Math.abs((await top()) - before), 'the list is where it was').toBeLessThanOrEqual(1);
    expect(reads, 'the info page was read once').toBe(1);
  });

  test('a pane that gains or loses the facts column keeps the open log, the focus and what is being read', async ({ page }) => {
    let reads = 0;
    page.on('request', (r) => { if (r.url().endsWith('/pane-lib-1/info')) reads++; });
    await page.route('**/api/plugins/pane-plug-1/log', (r) => r.fulfill({ json: { text: 'listening on 41001', exists: true } }));
    await openPlugins(page, {
      viewport: { width: 2200, height: 900 }, rows: [row(1)], entries: [entry(1, { installed: true, installedAs: 'pane-proj-1', infoBranch: 'info' })], info: many(60, (n) => `Paragraph ${n}`).join('\n\n'),
    });
    await nameOf(page, 'Pane Plug 1').click();
    const details = detailsOf(page, 'Pane Plug 1');
    const log = details.getByRole('button', { name: 'Log', exact: true });
    await log.click();
    await expect(details.getByText('listening on 41001')).toBeVisible();
    await log.focus();
    const read = details.getByText('Paragraph 30', { exact: true });
    await read.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    for (const [width, above] of [[1440, true], [2200, false]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => {
        const [f, p] = [(await details.getByRole('complementary').boundingBox())!, (await details.getByText('Paragraph 1', { exact: true }).boundingBox())!];
        return f.y + f.height <= p.y;
      }, `the facts above the info page at ${width}px`).toBe(above);
      await expect(log, `the focus at ${width}px`).toBeFocused();
      await expect(details.getByText('listening on 41001'), `the log at ${width}px`).toBeAttached();
      await expect(read, `what is read at ${width}px`).toBeInViewport();
    }
    expect(reads).toBe(1);
  });

  test('beside the widest sidebar at 768px nothing scrolls sideways, and the row action fits', async ({ page }) => {
    await openPlugins(page, { viewport: { width: 768, height: 900 }, sidebar: 560 });
    await noSidewaysScroll(listOf(page), 'list @ 768');
    // Without room for it beside the name, the action stands under it and shows at once: a hover moves no row.
    const long = rowOf(page, LONG);
    await long.scrollIntoViewIfNeeded();
    const action = long.getByRole('button').nth(1);
    await expect(action).toHaveCSS('opacity', '1');
    await expect(action).toBeInViewport({ ratio: 1 });
    const before = (await long.boundingBox())!;
    await long.hover();
    expect((await long.boundingBox())!.height).toBe(before.height);
    await nameOf(page, LONG).click();
    await expect(detailsOf(page, LONG).getByText('The last line')).toBeAttached();
    await loadImages(detailsOf(page, LONG));
    await noSidewaysScroll(detailsOf(page, LONG), 'details @ 768');
  });

  test('a section has its text beside its screenshot where the pane is wide, and above it where it is not; two images keep their order', async ({ page }) => {
    await openPlugins(page, { viewport: { width: 1920, height: 1080 } });
    await nameOf(page, LONG).click();
    const details = detailsOf(page, LONG);
    await expect(details.getByText('The last line')).toBeAttached();
    const boxes = async () => {
      await loadImages(details);
      const [text, image] = [(await details.getByText('Text that stands beside').boundingBox())!, (await details.getByRole('img', { name: 'tall' }).boundingBox())!];
      return { text, image };
    };
    const order = async () => details.evaluate((d) => {
      const y = (e: Element) => e.getBoundingClientRect().top;
      const p = (t: string) => Array.from(d.querySelectorAll('p')).find((e) => e.textContent === t)!;
      const images = Array.from(d.querySelectorAll('img'));
      return [p('First words.'), images[2], p('Middle words.'), images[3], p('Last words.')].map(y);
    });
    await page.setViewportSize({ width: 2200, height: 1080 });
    const wide = await boxes();
    expect(wide.text.x + wide.text.width, 'the text is left of the screenshot').toBeLessThanOrEqual(wide.image.x);
    expect(Math.abs(wide.text.y - wide.image.y), 'and starts beside its top').toBeLessThan(120);
    expect(await order()).toEqual([...(await order())].sort((a, b) => a - b));

    await page.setViewportSize({ width: 1300, height: 1080 });
    const narrow = await boxes();
    expect(narrow.text.y + narrow.text.height, 'the text is above the screenshot').toBeLessThanOrEqual(narrow.image.y);
    expect(await order()).toEqual([...(await order())].sort((a, b) => a - b));
  });

  test('a phone screenshot is seen whole, in its own proportions', async ({ page }) => {
    for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
      await openPlugins(page, { viewport });
      await nameOf(page, LONG).click();
      const tall = detailsOf(page, LONG).getByRole('img', { name: 'tall' });
      await loadImages(detailsOf(page, LONG));
      await tall.evaluate((i) => i.scrollIntoView({ block: 'center' }));
      await expect(tall, `at ${viewport.width}px`).toBeInViewport({ ratio: 1 });
      const box = (await tall.boundingBox())!;
      expect(box.width / box.height, `proportions at ${viewport.width}px`).toBeCloseTo(780 / 1688, 2);
    }
  });
});

test.describe('Settings → Plugins on a phone', () => {
  test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name !== 'phone', 'phone-only point'); });

  test('the list and the details stay inside the screen at its width and at 320px', async ({ page }) => {
    const size = page.viewportSize()!;
    await openPlugins(page, { viewport: size });
    for (const width of [size.width, 320]) {
      await page.setViewportSize({ width, height: size.height });
      await noSidewaysScroll(listOf(page), `list @ ${width}`);
      await nameOf(page, LONG).tap();
      const details = detailsOf(page, LONG);
      await expect(details.getByText('The last line')).toBeAttached();
      await loadImages(details);
      await noSidewaysScroll(details, `details @ ${width}`);
      await page.getByRole('button', { name: 'All plugins' }).tap();
      await expect(listOf(page)).toBeVisible();
    }
  });

  test('a row shows no action but Install, and its rows and buttons are big enough to tap', async ({ page }) => {
    await openPlugins(page, { viewport: page.viewportSize()! });
    await expect(rowOf(page, 'Pane Plug 1').getByRole('button')).toHaveCount(1);
    const install = rowOf(page, 'Pane Lib 1').getByRole('button', { name: 'Install Pane Lib 1' });
    await install.scrollIntoViewIfNeeded();
    expect((await install.boundingBox())!.height).toBeGreaterThanOrEqual(32);
    for (const name of ['Pane Plug 1', 'Pane Lib 1']) expect((await rowOf(page, name).boundingBox())!.height, name).toBeGreaterThanOrEqual(44);

    // A tap near a row's edge, away from its name, opens that row.
    const r = rowOf(page, 'Pane Plug 2');
    await r.scrollIntoViewIfNeeded();
    const box = (await r.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width - 24, box.y + box.height - 8);
    const details = detailsOf(page, 'Pane Plug 2');
    await expect(details).toBeVisible();
    for (const name of ['Start', 'Disable', 'Log']) expect((await details.getByRole('button', { name, exact: true }).boundingBox())!.height, name).toBeGreaterThanOrEqual(32);
  });

  test('the outputs that open and the repository link are big enough to tap', async ({ page }) => {
    await page.route('**/api/plugins/library/pane-lib-long/setup', (r) => r.fulfill({ status: 409, json: { error: 'busy elsewhere', tail: 'a line' } }));
    await openPlugins(page, { viewport: page.viewportSize()!, entries: [{ ...LONG_ENTRY, repo: 'https://example.test/r' }] });
    await nameOf(page, LONG).tap();
    const details = detailsOf(page, LONG);
    await details.getByRole('button', { name: 'Run setup again' }).tap();
    await expect(details.getByText(/busy elsewhere/)).toBeVisible();
    const short: string[] = [];
    for (const [name, el] of [
      ...['Setup output', 'Crash output', 'Install output'].map((t) => [t, details.locator('summary', { hasText: t })] as const),
      ['Repository', details.getByRole('link', { name: 'https://example.test/r' })] as const,
    ]) {
      const { height } = (await el.boundingBox())!;
      if (height < 32) short.push(`${name}: ${height}px`);
    }
    expect(short).toEqual([]);
  });
});

test.describe('Settings → Plugins on either', () => {
  test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name === 'android', 'desktop and phone are enough'); });

  test('an action started at the bottom of the details shows its progress without scrolling', async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    await page.route('**/api/plugins/library/pane-lib-long/setup', async (r) => {
      await held;
      await r.fulfill({ status: 409, json: { error: 'busy elsewhere', tail: many(60, (n) => `line ${n}`).join('\n') } });
    });
    const healthy = { ...LONG_ROW, setup: null };
    await openPlugins(page, { viewport: page.viewportSize()!, rows: [healthy, ...many(3, (n) => row(n))] });
    await nameOf(page, LONG).click();
    const details = detailsOf(page, LONG);
    await expect(details.getByText('The last line')).toBeAttached();
    await loadImages(details);
    const again = details.getByRole('button', { name: 'Run setup again' });
    await again.scrollIntoViewIfNeeded();
    await again.click();
    await expect(details.getByText(`Running setup for ${LONG}…`)).toBeInViewport({ ratio: 1 });
    release();
    await expect(details.getByText(/busy elsewhere/)).toBeInViewport({ ratio: 1 });
  });

  test('stacked, the facts of an installed plugin are above its info page and those of another below it, and Tab goes the same way', async ({ page }, testInfo) => {
    const info = '# Links\n\nA [guide](https://example.test/guide) to read.';
    const repo = (n: number) => `https://example.test/r${n}`;
    const entries = [
      entry(1, { name: 'Pane Plug 1', repo: repo(1), installed: true, installedAs: 'pane-proj-1', infoBranch: 'info' }),
      entry(2, { name: 'Pane Plug 2', repo: repo(2), installed: true, installedAs: 'pane-proj-2' }),
      entry(3, { repo: repo(3), infoBranch: 'info' }),
    ];
    const size = page.viewportSize()!;
    const points = testInfo.project.name === 'phone' ? [{ width: 390, height: size.height }, { width: 320, height: size.height }] : [{ width: 1440, height: 900 }, { width: 2200, height: 1080 }];
    const wrong: string[] = [];
    for (const viewport of points) {
      const column = viewport.width === 2200;
      await openPlugins(page, { viewport, rows: [row(1), row(2)], entries, info });
      for (const [name, n, factsFirst] of [['Pane Plug 1', 1, true], ['Pane Plug 2', 2, true], ['Pane Lib 3', 3, false]] as const) {
        const at = `${name} at ${viewport.width}px`;
        await nameOf(page, name).click();
        const details = detailsOf(page, name);
        const read = n === 2 ? details.getByText('No info page yet') : details.getByRole('link', { name: 'guide' });
        const facts = details.getByRole('complementary');
        await expect(read, at).toBeVisible();
        const [f, i] = [(await facts.boundingBox())!, (await read.boundingBox())!];
        const shown = f.x > i.x + i.width ? 'beside' : f.y + f.height <= i.y ? 'facts first' : i.y + i.height <= f.y ? 'info first' : 'over each other';
        const want = column ? 'beside' : factsFirst ? 'facts first' : 'info first';
        if (shown !== want) wrong.push(`${at}: ${shown}`);
        if (n !== 2) {
          const order: string[] = [];
          await details.getByRole('heading', { name }).focus();
          for (let k = 0; k < 20 && order.length < 2; k++) {
            await page.keyboard.press('Tab');
            const href = await page.evaluate(() => document.activeElement?.getAttribute('href') ?? '');
            if (/guide|\/r\d/.test(href)) order.push(/guide/.test(href) ? 'info' : 'facts');
          }
          const tab = want === 'facts first' ? 'facts,info' : 'info,facts';
          if (order.join() !== tab) wrong.push(`${at}: Tab goes ${order.join()}`);
        }
        const all = page.getByRole('button', { name: 'All plugins' });
        if (await all.isVisible()) await all.click();
      }
    }
    expect(wrong).toEqual([]);
  });

  test('stacked, short facts share a line down to 320px, and in their own column each has one', async ({ page }, testInfo) => {
    const points = testInfo.project.name === 'phone' ? [[390, true], [320, true]] as const : [[1440, true], [2200, false]] as const;
    const found: string[] = [];
    await openPlugins(page, { viewport: { width: points[0][0], height: 900 }, rows: [row(1, { version: '1.2.3' })], entries: [entry(1, { installed: true, installedAs: 'pane-proj-1', postPull: 'npm ci' })] });
    await nameOf(page, 'Pane Plug 1').click();
    const button = (name: string) => detailsOf(page, 'Pane Plug 1').getByRole('button', { name, exact: true });
    const fact = (name: string) => detailsOf(page, 'Pane Plug 1').locator('dt', { hasText: name });
    for (const [width, share] of points) {
      await page.setViewportSize({ width, height: 900 });
      await expect(fact('Version')).toBeVisible();
      const top = async (name: string) => (await fact(name).boundingBox())!.y;
      // Beside the version stands what has the room: Runs from in three columns, the project in two.
      if ([await top('Runs from'), await top('Project')].includes(await top('Version')) !== share) found.push(`${width}px`);
      const [setup, log] = [(await button('Run setup again').boundingBox())!, (await button('Log').boundingBox())!];
      if (setup.height > 33) found.push(`${width}px: the setup button is broken over lines`);
      if (width === 1440 && setup.y !== log.y) found.push(`${width}px: Log is not beside the setup button`);
    }
    expect(found, 'wrong at').toEqual([]);
  });

  test('stacked, Runs from shows the whole name of a worktree, with no gap beside it', async ({ page }, testInfo) => {
    const widths = testInfo.project.name === 'phone' ? [390, 320] : [1440];
    const wrong: string[] = [];
    await page.route('**/api/projects', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const real = await r.fetch();
      const projects = await real.json() as Record<string, unknown>[];
      return r.fulfill({ response: real, json: [...projects, { ...projects[0], name: 'pane-proj-1', worktrees: [{ worktreeName: 'add-previews' }] }] });
    });
    await openPlugins(page, {
      viewport: { width: widths[0], height: 900 }, entries: [entry(1, { installed: true, installedAs: 'pane-proj-1', postPull: 'npm ci' })],
      rows: [row(1, { state: 'ready', port: 41001, version: '1.2.3', activeVersion: { type: 'worktree', name: 'add-previews' } })],
    });
    await nameOf(page, 'Pane Plug 1').click();
    const select = detailsOf(page, 'Pane Plug 1').getByRole('combobox', { name: 'Active version of Pane Plug 1' });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await expect(select.locator('option:checked')).toHaveText('worktree add-previews');
      const { text, room, gap } = await select.evaluate((e: HTMLSelectElement) => {
        const style = getComputedStyle(e);
        const canvas = document.createElement('canvas').getContext('2d')!;
        // `style.font` is empty here, and the canvas would then measure in its own font.
        canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const facts = Array.from(e.closest('aside')!.querySelectorAll('dl > div'), (f) => f.getBoundingClientRect());
        const own = e.closest('dl > div')!.getBoundingClientRect();
        const beside = facts.filter((f) => f.top < own.bottom && f.bottom > own.top);
        return {
          text: canvas.measureText(e.selectedOptions[0].text).width,
          room: e.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          gap: e.closest('aside')!.getBoundingClientRect().right - Math.max(...beside.map((f) => f.right)),
        };
      });
      if (room < text - EPS) wrong.push(`${width}px: ${Math.round(text)}px of text in ${Math.round(room)}px`);
      if (gap > EPS) wrong.push(`${width}px: ${Math.round(gap)}px empty beside it`);
    }
    expect(wrong).toEqual([]);
  });

  test('opening the log does not move the button that was pressed', async ({ page }, testInfo) => {
    const widths = testInfo.project.name === 'phone' ? [390, 375, 320] : [2200, 1440];
    const moved: string[] = [];
    await openPlugins(page, { viewport: { width: widths[0], height: 900 }, rows: [row(1, { state: 'ready', port: 41001 })], entries: [entry(1, { installed: true, installedAs: 'pane-proj-1', postPull: 'npm ci' })] });
    await nameOf(page, 'Pane Plug 1').click();
    const button = (name: string) => detailsOf(page, 'Pane Plug 1').getByRole('button', { name, exact: true });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await button('Log').scrollIntoViewIfNeeded();
      const top = (await button('Log').boundingBox())!.y;
      await button('Log').click();
      await expect(button('Previous run')).toBeVisible();
      const by = (await button('Log').boundingBox())!.y - top;
      if (by) moved.push(`${width}px: by ${by}`);
      await button('Log').click();
      await expect(button('Previous run')).toBeHidden();
    }
    expect(moved).toEqual([]);
  });

  test('an install that puts the facts above the info page keeps what is being read in view', async ({ page }) => {
    let reads = 0;
    page.on('request', (r) => { if (r.url().endsWith('/pane-lib-1/info')) reads++; });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    await page.route('**/api/plugins/library/pane-lib-1/install', async (r) => { await held; await r.fulfill({ contentType: 'application/x-ndjson', body: `${JSON.stringify({ type: 'result', ok: true, result: { postClone: null } })}\n` }); });
    const rows: unknown[] = [];
    const entries = [entry(1, { infoBranch: 'info' })];
    await openPlugins(page, { viewport: page.viewportSize()!, rows, entries, info: many(60, (n) => `Paragraph ${n}`).join('\n\n') });
    await nameOf(page, 'Pane Lib 1').click();
    await detailsOf(page, 'Pane Lib 1').getByRole('button', { name: 'Install' }).click();
    const details = page.getByRole('article');
    const read = details.getByText('Paragraph 30', { exact: true });
    await read.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    const before = (await read.boundingBox())!.y;
    rows.push(row(1, { name: 'Pane Lib 1', project: 'pane-lib-1' }));
    entries[0] = { ...entries[0], installed: true, installedAs: 'pane-lib-1' };
    release();
    await expect(details.getByText('Installed Pane Lib 1')).toBeVisible();
    await expect.poll(async () => (await details.getByRole('complementary').boundingBox())!.y, 'the facts are above').toBeLessThan((await read.boundingBox())!.y);
    expect(Math.abs((await read.boundingBox())!.y - before), 'the paragraph stays where it was').toBeLessThanOrEqual(2);
    expect(reads).toBe(1);
  });

  test('what gets the focus by the keyboard is never behind the strip with a result', async ({ page }, testInfo) => {
    const links = ['# Links', ...many(14, (n) => `Paragraph ${n} with [link ${n}](https://example.test/${n}) in it.`)].join('\n\n');
    await page.route('**/api/plugins/library/pane-lib-long/setup', (r) => r.fulfill({ status: 409, json: { error: 'busy elsewhere', tail: many(60, (n) => `line ${n}`).join('\n') } }));
    const plain = { ...row(1), project: 'pane-strip', setup: null };
    const source = { ...LONG_ENTRY, name: 'Pane Plug 1', repo: 'https://example.test/r', description: 'Short.', installedAs: 'pane-strip' };
    const points = testInfo.project.name === 'phone' ? [{ width: 390, height: 844 }] : [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 1000, height: 900 }];
    for (const viewport of points) {
      const at = `at ${viewport.width}px`;
      await openPlugins(page, { viewport, rows: [plain], entries: [source], info: links });
      await nameOf(page, 'Pane Plug 1').click();
      const details = detailsOf(page, 'Pane Plug 1');
      await details.getByRole('button', { name: 'Run setup again' }).click();
      await expect(details.getByText(/busy elsewhere/)).toBeVisible();
      expect((await details.locator('[data-plugin-strip]').boundingBox())!.height, `fixture check: a tall strip ${at}`).toBeGreaterThan(150);
      await details.getByRole('button', { name: 'Disable', exact: true }).focus();
      const passed: string[] = [];
      const behind: string[] = [];
      // Down through the page, then up again from its last link.
      for (const key of ['Tab', 'Shift+Tab']) {
        for (let n = 0; n < 40; n++) {
          await page.keyboard.press(key);
          const found = await details.evaluate((d) => {
            const el = document.activeElement!;
            const strip = d.querySelector('[data-plugin-strip]')!;
            if (!d.contains(el)) return null;
            if (strip.contains(el)) return { name: 'strip', hidden: false, at: '' };
            const [e, s] = [el.getBoundingClientRect(), strip.getBoundingClientRect()];
            return { name: (el.textContent || el.getAttribute('aria-label') || el.tagName).trim(), hidden: (e.top < s.bottom && e.bottom > s.top) || e.bottom > innerHeight + 1 || e.top < -1, at: `${Math.round(e.top)}..${Math.round(e.bottom)}, strip to ${Math.round(s.bottom)}, view to ${innerHeight}` };
          });
          if (!found) break;
          passed.push(found.name);
          if (found.hidden) behind.push(`${key}: ${found.name} (${found.at})`);
        }
        if (key === 'Tab') await details.getByRole('link', { name: 'link 14' }).focus();
      }
      expect(passed.filter((n) => n.startsWith('link ')), `fixture check: every link was passed, and all but the last twice ${at}`).toHaveLength(27);
      expect(behind, `behind the strip or out of view ${at}`).toEqual([]);
    }
  });

  test('the warnings are as readable as other text, in light and dark, and have an icon', async ({ page }) => {
    await openPlugins(page, { viewport: page.viewportSize()! });
    const faint: string[] = [];
    const icons: boolean[] = [];
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => localStorage.setItem('code-conductor:theme', t), theme);
      await page.reload();
      const heading = listOf(page).getByRole('heading', { name: /Needs attention/ });
      await expect(heading).toBeVisible();
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      const ratio = await contrastOf(heading.getByText('Needs attention'));
      const headed = await heading.locator('svg').isVisible();
      if (ratio < 4.5) faint.push(`${theme} heading ${ratio.toFixed(2)}`);
      await nameOf(page, LONG).click();
      const notice = page.locator('[data-local-only]');
      const text = await contrastOf(notice.getByText(/these don't work/));
      if (text < 4.5) faint.push(`${theme} notice ${text.toFixed(2)}`);
      icons.push(headed, await notice.locator('svg').isVisible());
      await page.goto('/#settings/plugins');
    }
    expect(faint).toEqual([]);
    expect(icons, 'an icon in front of each').toEqual([true, true, true, true]);
  });

  test("Back returns to the list where it was", async ({ page }) => {
    // One pane at a time on either project.
    await openPlugins(page, { viewport: page.viewportSize()!, column: { width: SESSION_WIDTH_DEFAULT, full: false } });
    const settings = page.locator('[data-settings-view] > .overflow-y-auto');
    await nameOf(page, 'Pane Plug 30').scrollIntoViewIfNeeded();
    const before = await settings.evaluate((e) => e.scrollTop);
    expect(before, 'fixture check: the list is scrolled').toBeGreaterThan(100);
    for (const back of [() => page.goBack(), () => page.getByRole('button', { name: 'All plugins' }).click()]) {
      await nameOf(page, 'Pane Plug 30').click();
      await expect(detailsOf(page, 'Pane Plug 30')).toBeVisible();
      expect(await settings.evaluate((e) => e.scrollTop), 'the details open at their top').toBe(0);
      await back();
      await expect(nameOf(page, 'Pane Plug 30')).toBeFocused();
      expect(Math.abs((await settings.evaluate((e) => e.scrollTop)) - before)).toBeLessThanOrEqual(1);
    }
  });
});
