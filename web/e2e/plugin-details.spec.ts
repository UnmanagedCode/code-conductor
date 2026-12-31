// Settings → Plugins → Library → Details: a wide image and unbreakable text never make the dialog scroll sideways, and
// the actions stay in view under a long page. The entry and its page are served page-locally; nothing on the shared cc
// is written.
import type { Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';

// Underscores and dots, not hyphens: CSS breaks a word at a hyphen, so only this form is unbreakable.
const LONG = 'Extremely_Long_Unbreakable_Token_For_Layout_Testing.v2';
const ENTRY = {
  id: 'details-long', name: LONG, description: `${LONG} ${LONG}`, repo: `https://example.test/${LONG}/${LONG}/${LONG}`,
  installed: false, installedAs: null, updateAvailable: false, infoBranch: 'info',
};
const MARKDOWN = [
  `# ${LONG}${LONG}`, '![wide](images/wide.png)', LONG.repeat(4),
  ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i}`), 'The last line',
].join('\n\n');
const WIDE_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400"><rect width="1600" height="400" fill="teal"/></svg>';

async function openDetails(page: Page): Promise<void> {
  await page.route('**/api/plugins', (r) => r.fulfill({ json: { rows: [], notices: [] } }));
  await page.route('**/api/plugins/library', (r) => r.fulfill({ json: { entries: [ENTRY], skipped: [], notices: [] } }));
  await page.route('**/api/plugins/library/details-long/info', (r) => r.fulfill({ json: { commit: 'c1', markdown: MARKDOWN, images: ['wide.png'] } }));
  await page.route('**/api/plugins/library/details-long/info/images/wide.png?v=c1', (r) => r.fulfill({ contentType: 'image/svg+xml', body: WIDE_IMAGE }));
  await page.goto('/#settings/plugins');
  await page.locator('[data-plugins-tabs]').getByRole('tab', { name: /^Library/ }).click();
  await page.locator('[data-entry="details-long"]').getByRole('button', { name: 'Details' }).click();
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
