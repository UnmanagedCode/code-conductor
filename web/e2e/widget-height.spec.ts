// The height of a chat widget that declares none: it follows its page, both ways, in the
// real transcript. The probe's `/widget/auto` page draws the HTML each test gives it.
import type { Locator, Page } from '@playwright/test';
import type { WidgetFit } from '../../shared/widget.ts';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { createProject } from './harness/api.ts';
import { resumeSeeded, type SeedRecord } from './harness/lineage.ts';
import { askTurn, installWidgetPlugin, widget, widgetPage } from './harness/widgetPlugin.ts';
import { next } from './flows/ui.ts';

// Headless Chromium hides scrollbars; whether one narrows a page needs classic ones.
test.use({ ccOptions: { server: 'widget-height' }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test.beforeAll(async ({ cc }) => { await installWidgetPlugin(cc); });

type Box = { fit?: WidgetFit; width?: number; height?: number; nested?: boolean };
/** A turn whose widget shows `html`; its height follows the page unless `height` declares one. */
const autoTurn = (id: string, html: string, { nested, fit = 'stretch', ...size }: Box = {}): SeedRecord[] =>
  askTurn(id, id, { fit, ...size }, undefined, { path: '/widget/auto', args: { html, nested } });

/** Resumes a session whose file holds `records`, and opens it. */
async function openRecorded(page: Page, cc: Cc, what: string, publicId: string, records: SeedRecord[]): Promise<{ project: string; sessionId: string }> {
  const project = `widget-height-${what}-${test.info().project.name}`;
  await createProject(cc, project);
  const inst = await resumeSeeded(cc, project, publicId, [{ id: `${publicId}-0000-4000-8000-000000000001`, reason: 'initial', records }]);
  await next.open(page);
  await (await next.sessionRow(page, project, inst.sessionId)).click();
  await expect(next.userMessages(page).first()).toBeVisible();
  return { project, sessionId: inst.sessionId };
}

const box = (l: Locator) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { width: r.width, height: r.height }; });
const inner = (w: Locator) => w.locator('[data-widget-inner]');
/** The document the widget's content is in: its page, or the child frame that page writes into. */
const content = (w: Locator, nested = false) => (nested ? widgetPage(w).frameLocator('iframe') : widgetPage(w));
const expectHeight = (w: Locator, px: number, what: string) =>
  expect.poll(async () => (await box(inner(w))).height, { message: what }).toBe(px);

/** Opens or closes the content's `#more`. */
const toggle = (c: ReturnType<typeof content>) => c.locator('#more').evaluate((e) => { (e as HTMLElement).hidden = !(e as HTMLElement).hidden; });

/** Every height the browser lays the widget's frame out at while `act` runs, up to the height `px`. */
async function heightsDuring(w: Locator, px: number, act: () => Promise<void>): Promise<number[]> {
  const frame = w.locator('iframe');
  await frame.evaluate((e) => {
    const seen: number[] = [];
    (window as any).__heights = seen;
    new ResizeObserver(() => { seen.push(e.getBoundingClientRect().height); }).observe(e);
  });
  await act();
  await expectHeight(w, px, 'after the change');
  await frames(w);
  return w.evaluate(() => [...new Set((window as any).__heights as number[])]);
}
/** Lets the transcript paint `n` frames. */
const frames = (w: Locator, n = 30) => w.evaluate(async (_, k) => { for (let i = 0; i < k; i++) await new Promise(requestAnimationFrame); }, n);

/** The widget's sizes, and how often its content redrew, over a run of frames. */
async function activity(w: Locator, c: ReturnType<typeof content>): Promise<{ sizes: number; redraws: number }> {
  const draws = () => c.locator('html').evaluate(() => (window as any).__draws ?? 0);
  const before = await draws();
  const sizes = await inner(w).evaluate(async (e) => {
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      await new Promise(requestAnimationFrame);
      const r = e.getBoundingClientRect();
      seen.add(`${r.width}x${r.height}`);
    }
    return seen.size;
  });
  return { sizes, redraws: await draws() - before };
}

const SPACER = '<div style="height:120px"></div>';
const MORE = '<div id="more" hidden style="height:300px"></div>';

test('a widget with no height follows its page, growing and shrinking', async ({ page, cc }) => {
  // Its own margins collapse through the body: 16 + 104 + 16, and a line that is a quarter of the width.
  await openRecorded(page, cc, 'follow', '6b1d0001', [
    ...autoTurn('toolu_own', `<style>summary{height:20px;overflow:hidden}</style><div style="margin:16px 0"><div style="height:84px"></div><details><summary>More</summary><div style="height:200px"></div></details></div>`),
    ...autoTurn('toolu_wide', '<style>body{margin:0}</style><div style="aspect-ratio:4/1"></div>'),
  ]);
  const w = widget(page, 'toolu_own');
  await w.scrollIntoViewIfNeeded();
  const c = content(w);
  const nothingToScroll = () => c.locator('html').evaluate((e) => e.scrollHeight <= innerHeight && innerHeight > 0);

  // Invariant: the box is as tall as the content, margins included, once the page is in; the page has nothing to scroll.
  await expectHeight(w, 136, 'after load');
  expect(await nothingToScroll()).toBe(true);
  // Invariant: a section that opens or closes takes the box with it, and the frame is never laid out at another height on the way.
  expect((await heightsDuring(w, 336, () => c.locator('summary').click())).filter((h) => h !== 136 && h !== 336)).toEqual([]);
  expect(await nothingToScroll()).toBe(true);
  expect((await heightsDuring(w, 136, () => c.locator('summary').click())).filter((h) => h !== 136 && h !== 336)).toEqual([]);
  expect(await nothingToScroll()).toBe(true);

  // Invariant: an image that arrives late is counted.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/late.svg', async (route) => {
    await held;
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"/>' });
  });
  await c.locator('details').evaluate((e) => {
    const img = document.createElement('img');
    img.style.display = 'block';
    img.src = 'late.svg';
    e.after(img);
  });
  await frames(w);
  await expectHeight(w, 136, 'before the image');
  release();
  await expectHeight(w, 186, 'after the image');

  // Invariant: content that wraps to the page's width is followed when the viewport's width changes.
  const wide = widget(page, 'toolu_wide');
  await wide.scrollIntoViewIfNeeded();
  const ratio = async () => { const b = await box(inner(wide)); return Math.abs(b.height - b.width / 4); };
  await expect.poll(ratio).toBeLessThanOrEqual(1);
  const before = (await box(inner(wide))).width;
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: Math.min(size.width - 100, 700), height: size.height });
  await expect.poll(async () => (await box(inner(wide))).width, { message: 'fixture check: the widget narrowed' }).toBeLessThan(before);
  await expect.poll(ratio).toBeLessThanOrEqual(1);
});

/** Redraws on every `resize`, as a chart does: new content each time, counted in `__draws`. */
const REDRAWS = `<style>body{margin:0}</style><div id="chart"></div>${SPACER}${MORE}<script>
  window.__draws = 0;
  const draw = () => { __draws++; document.getElementById('chart').innerHTML = '<div style="height:0;overflow:hidden">' + __draws + '</div>'; };
  addEventListener('resize', draw);
</script>`;
// Each stands 120px tall, and 420px with its `#more` open.
const PINNED = [
  { name: 'min-height:100vh with padding', id: 'vh', html: `<style>body{margin:0;min-height:100vh;box-sizing:border-box;padding:20px}</style><div style="height:80px"></div>${MORE}` },
  { name: 'height:100%', id: 'pct', html: `<style>html,body{margin:0;height:100%}</style>${SPACER}${MORE}` },
  { name: 'a page that redraws on resize', id: 'redraw', html: REDRAWS },
];

for (const nested of [false, true]) {
  test(`a page tied to its viewport settles at its content's height${nested ? ', in a child frame' : ''}`, async ({ page, cc }) => {
    await openRecorded(page, cc, nested ? 'settle-nested' : 'settle', nested ? '6b1d0003' : '6b1d0002',
      PINNED.flatMap(({ id, html }) => autoTurn(`toolu_${id}`, html, { nested })));
    for (const { name, id } of PINNED) {
      const w = widget(page, `toolu_${id}`);
      await w.scrollIntoViewIfNeeded();
      const c = content(w, nested);
      // Invariant: the height is the content's, both ways, whatever part of the page follows the viewport; then neither
      // the box nor the page changes again.
      for (const px of [120, 420, 120]) {
        await expectHeight(w, px, `${name}: ${px}`);
        await frames(w);
        expect(await activity(w, c), `${name}: ${px}`).toEqual({ sizes: 1, redraws: 0 });
        await toggle(c);
      }
    }
  });
}
