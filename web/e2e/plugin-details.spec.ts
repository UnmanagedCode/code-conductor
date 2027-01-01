// Settings → Plugins → Library → Details: a wide image and unbreakable text never make the dialog scroll sideways, the
// actions stay in view under a long page, the page keeps most of the dialog, and the keyboard scrolls it. The entry and its page are served page-locally; nothing on the shared cc
// is written.
import type { Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';

// Underscores and dots, not hyphens: CSS breaks a word at a hyphen, so only this form is unbreakable.
const LONG = 'Extremely_Long_Unbreakable_Token_For_Layout_Testing.v2';
const ENTRY = {
  id: 'details-long', name: LONG, description: `${LONG} ${'A description that goes on for many lines on a phone. '.repeat(12)}The description's end`, repo: `https://example.test/${LONG}/${LONG}/${LONG}`,
  installed: false, installedAs: null, updateAvailable: false, infoBranch: 'info',
};
const MARKDOWN = [
  `# ${LONG}${LONG}`, '![wide](images/wide.png)', '![tall](images/tall.png)', LONG.repeat(4),
  ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i}`), 'The last line',
].join('\n\n');
const svg = (w: number, h: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="teal"/></svg>`;
const IMAGES = { wide: svg(1600, 400), tall: svg(780, 1688) };

async function openDetails(page: Page): Promise<void> {
  await page.route('**/api/plugins', (r) => r.fulfill({ json: { rows: [], notices: [] } }));
  await page.route('**/api/plugins/library', (r) => r.fulfill({ json: { entries: [ENTRY], skipped: [], notices: [] } }));
  await page.route('**/api/plugins/library/details-long/info', (r) => r.fulfill({ json: { commit: 'c1', markdown: MARKDOWN, images: ['wide.png', 'tall.png'] } }));
  for (const [name, body] of Object.entries(IMAGES)) {
    await page.route(`**/api/plugins/library/details-long/info/images/${name}.png?v=c1`, (r) => r.fulfill({ contentType: 'image/svg+xml', body }));
  }
  await page.goto('/#settings/plugins');
  await page.locator('[data-plugins-tabs]').getByRole('tab', { name: /^Library/ }).click();
  await page.locator('[data-entry="details-long"]').getByRole('button', { name: `Details of ${LONG}` }).click();
}

test('a wide image, unbreakable text and a long page: no sideways scroll, and Install stays in view', async ({ page }) => {
  const size = page.viewportSize()!;
  await openDetails(page);
  const dialog = page.locator('[data-dialog="plugin-details"]');
  const body = dialog.locator('[data-details-body]');
  const image = dialog.getByRole('img', { name: 'wide' });
  await expect.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1600);

  for (const width of [size.width, 320]) {
    await page.setViewportSize({ width, height: size.height });
    const over = await dialog.evaluate((d) => {
      const b = d.querySelector('[data-details-body]')!;
      const de = document.documentElement;
      return { page: de.scrollWidth - de.clientWidth, dialog: d.scrollWidth - d.clientWidth, body: b.scrollWidth - b.clientWidth };
    });
    expect(over, `sideways overflow at ${width}px`).toEqual({ page: 0, dialog: 0, body: 0 });

    const install = dialog.getByRole('button', { name: 'Install' });
    await body.evaluate((b) => { b.scrollTop = 0; });
    await expect(install, `at ${width}px, the page's top`).toBeInViewport({ ratio: 1 });
    await body.evaluate((b) => { b.scrollTop = b.scrollHeight; });
    // Not the whole box: the scroll end can fall on a fraction of a pixel.
    await expect(dialog.getByText('The last line')).toBeInViewport({ ratio: 0.9 });
    await expect(install, `at ${width}px, the page's end`).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport({ ratio: 1 });
  }
});

test('a long name and description leave the page most of the dialog, inside 16px side margins', async ({ page }) => {
  const size = page.viewportSize()!;
  await openDetails(page);
  const dialog = page.locator('[data-dialog="plugin-details"]');
  const body = dialog.locator('[data-details-body]');
  await expect(dialog.getByText('The last line')).toBeAttached();

  for (const [width, height] of [[size.width, size.height], [768, 1024], [700, 900], [641, 900], [320, 640]]) {
    const at = `at ${width}x${height}`;
    await page.setViewportSize({ width, height });
    // Polled: the opening animation scales the box.
    await expect.poll(async () => {
      const d = (await dialog.boundingBox())!;
      return Math.min(d.x, width - d.x - d.width);
    }, at).toBeGreaterThanOrEqual(15.5);
    const [d, b] = [(await dialog.boundingBox())!, (await body.boundingBox())!];
    expect(b.height / d.height, `the page's share of the dialog ${at}`).toBeGreaterThan(0.5);
    const end = dialog.getByText("The description's end");
    await end.evaluate((p) => p.scrollIntoView({ block: 'end' }));
    const e = (await end.boundingBox())!;
    expect(e.y + e.height, `the description's end ${at}`).toBeLessThanOrEqual(b.y + b.height + 1);
    expect(e.y + e.height, `the description's end ${at}`).toBeGreaterThan(b.y);
  }
});

test('the keyboard scrolls the page from the top as soon as the dialog is open', async ({ page }) => {
  await openDetails(page);
  const body = page.locator('[data-dialog="plugin-details"] [data-details-body]');
  await expect(body.getByText('The last line')).toBeAttached();
  await expect(body).toBeFocused();
  const top = () => body.evaluate((b) => b.scrollTop);
  expect(await top()).toBe(0);
  for (const key of ['ArrowDown', 'PageDown', 'Space']) {
    const before = await top();
    // A key pressed while the last smooth scroll is still ending can be dropped by the browser.
    const ended = body.evaluate((b) => new Promise<void>((done) => { b.addEventListener('scrollend', () => done(), { once: true }); }));
    await page.keyboard.press(key);
    await ended;
    expect(await top(), key).toBeGreaterThan(before);
  }
});

test('a phone screenshot is seen whole and a wide one keeps the full width', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'the height limit is for wider windows');
  await openDetails(page);
  const dialog = page.locator('[data-dialog="plugin-details"]');
  const body = dialog.locator('[data-details-body]');
  const [wide, tall] = ['wide', 'tall'].map((name) => dialog.getByRole('img', { name }));
  for (const [width, height] of [[1440, 900], [768, 1024]]) {
    const at = `at ${width}x${height}`;
    await page.setViewportSize({ width, height });
    // Both load lazily.
    for (const image of [wide, tall]) {
      await image.scrollIntoViewIfNeeded();
      await expect.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    }
    await tall.evaluate((i) => i.scrollIntoView({ block: 'center' }));
    const [b, t, w] = [(await body.boundingBox())!, (await tall.boundingBox())!, (await wide.boundingBox())!];
    expect(t.y, `the screenshot's top ${at}`).toBeGreaterThanOrEqual(b.y);
    expect(t.y + t.height, `the screenshot's bottom ${at}`).toBeLessThanOrEqual(b.y + b.height);
    expect(t.width / t.height, `the screenshot's proportions ${at}`).toBeCloseTo(780 / 1688, 2);
    expect(w.width / w.height, `the wide image's proportions ${at}`).toBeCloseTo(4, 1);
    const text = await body.locator('.md').evaluate((m) => m.clientWidth);
    expect(w.width, `the wide image's width ${at}`).toBeCloseTo(text, 0);
  }
});
