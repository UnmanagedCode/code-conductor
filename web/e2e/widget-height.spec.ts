// The height of a chat widget that declares none: it follows its page, both ways, in the
// real transcript. The probe's `/widget/auto` page draws the HTML each test gives it.
import type { Locator, Page } from '@playwright/test';
import { WIDGET_HEIGHT, type WidgetFit } from '../../shared/widget.ts';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { createProject } from './harness/api.ts';
import { resumeSeeded, seedTurns, type SeedRecord } from './harness/lineage.ts';
import { askTurn, installWidgetPlugin, widget, widgetPage } from './harness/widgetPlugin.ts';
import { bringTo, offsetFromTop } from './flows/stickyPin.ts';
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
const body = (w: Locator) => w.locator('[data-widget-body]');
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
const frames = (w: Locator, n = 10) => w.evaluate(async (_, k) => { for (let i = 0; i < k; i++) await new Promise(requestAnimationFrame); }, n);

/** The widget's sizes, and how often its content redrew, over a run of frames. */
async function activity(w: Locator, c: ReturnType<typeof content>): Promise<{ sizes: number; redraws: number }> {
  const draws = () => c.locator('html').evaluate(() => (window as any).__draws ?? 0);
  const before = await draws();
  const sizes = await inner(w).evaluate(async (e) => {
    const seen = new Set<string>();
    for (let i = 0; i < 30; i++) {
      await new Promise(requestAnimationFrame);
      const r = e.getBoundingClientRect();
      seen.add(`${r.width}x${r.height}`);
    }
    return seen.size;
  });
  return { sizes, redraws: await draws() - before };
}

/** Puts an image 50px tall after `el`, its file held back until the returned function is called. */
async function addLateImage(page: Page, el: Locator): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/late.svg', async (route) => {
    await held;
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"/>' });
  });
  await el.evaluate((e) => {
    const img = document.createElement('img');
    img.style.display = 'block';
    img.src = 'late.svg';
    e.after(img);
  });
  return release;
}

const SPACER = '<div style="height:120px"></div>';
const MORE = '<div id="more" hidden style="height:300px"></div>';
/** 120px tall, 420px with its `#more` open. */
const PLAIN = `<style>body{margin:0}</style>${SPACER}${MORE}`;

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
  const release = await addLateImage(page, c.locator('details'));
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
        await frames(w, 5);
        expect(await activity(w, c), `${name}: ${px}`).toEqual({ sizes: 1, redraws: 0 });
        await toggle(c);
      }
    }
    // Invariant: a page still learns of a new width.
    const c = content(widget(page, 'toolu_redraw'), nested);
    const draws = () => c.locator('html').evaluate(() => (window as any).__draws as number);
    const before = await draws();
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: Math.min(size.width - 100, 700), height: size.height });
    await expect.poll(draws).toBeGreaterThan(before);
  });
}

test('changes that move no box of a page pinned to its viewport are followed', async ({ page, cc }) => {
  await openRecorded(page, cc, 'pinned', '6b1d0004', autoTurn('toolu_pin', `<style>
    html, body { margin: 0; height: 100%; } #fold { height: 0; overflow: hidden; transition: height 150ms; } #fold.open { height: 200px; }
  </style><div id="top" style="height:120px"></div><div id="fold"></div>`));
  const w = widget(page, 'toolu_pin');
  const c = content(w);
  await expectHeight(w, 120, 'after load');
  // Invariant: an image's own arrival is noticed.
  const release = await addLateImage(page, c.locator('#top'));
  await frames(w);
  await expectHeight(w, 120, 'before the image');
  release();
  await expectHeight(w, 170, 'after the image');
  // Invariant: so is the end of a CSS transition, whichever way it goes.
  for (const px of [370, 170]) {
    await c.locator('#fold').evaluate((e) => { e.classList.toggle('open'); });
    await expectHeight(w, px, `after the transition: ${px}`);
  }
});

test('a child frame is followed through its navigations, and a later one takes its place', async ({ page, cc }) => {
  const sized = (px: number) => `<!doctype html><style>body{margin:0}</style><div style="height:${px}px"></div>${MORE}`;
  await page.route('**/widget/elsewhere', (route) => route.fulfill({ contentType: 'text/html', body: sized(200) }));
  await openRecorded(page, cc, 'frames', '6b1d000c', autoTurn('toolu_w', PLAIN, { nested: true }));
  const w = widget(page, 'toolu_w');
  const c = content(w, true);
  await expectHeight(w, 120, 'after load');
  // Invariant: the frame's next page is measured and followed like its first.
  await c.locator('html').evaluate(() => { location.href = 'elsewhere'; });
  await expectHeight(w, 200, 'after a navigation');
  await toggle(c);
  await expectHeight(w, 500, 'grown after a navigation');
  // Invariant: `followHeightOf` on another frame measures that one from then on.
  await widgetPage(w).locator('body').evaluate((b, html) => {
    const frame = document.createElement('iframe');
    b.replaceChildren(frame);
    const doc = frame.contentDocument!;
    doc.open();
    (window as any).ccBridge.followHeightOf(frame);
    doc.write(html);
    doc.close();
  }, sized(80));
  await expectHeight(w, 80, 'the new frame');
  await toggle(c);
  await expectHeight(w, 380, 'the new frame, grown');
});

test('every fit follows its page at the width it gives it', async ({ page, cc }) => {
  await openRecorded(page, cc, 'fits', '6b1d0005', [
    ...autoTurn('toolu_fixed', PLAIN, { fit: 'fixed', width: 1000 }),
    ...autoTurn('toolu_scale', PLAIN, { fit: 'scale', width: 1600 }),
  ]);
  const pageWidth = (w: Locator) => content(w).locator('html').evaluate(() => innerWidth);
  // Invariant: `fixed` keeps its width.
  const fixed = widget(page, 'toolu_fixed');
  for (const px of [120, 420, 120]) {
    await fixed.scrollIntoViewIfNeeded();
    await expect.poll(() => box(inner(fixed))).toEqual({ width: 1000, height: px });
    expect(await pageWidth(fixed)).toBe(1000);
    await toggle(content(fixed));
  }
  // Invariant: `scale` measures the page at its declared width, and shrinks the followed height by the width's ratio.
  const scale = widget(page, 'toolu_scale');
  await scale.scrollIntoViewIfNeeded();
  const chat = (await box(body(scale))).width;
  expect(chat, 'fixture check: narrower than the declared width').toBeLessThan(1600);
  for (const px of [120, 420, 120]) {
    await expect.poll(async () => Math.abs((await box(inner(scale))).height - px * chat / 1600), { message: `scaled ${px}` }).toBeLessThanOrEqual(1);
    expect(await pageWidth(scale)).toBe(1600);
    await toggle(content(scale));
  }
});

test('the cap and its button follow the height', async ({ page, cc }) => {
  await openRecorded(page, cc, 'cap', '6b1d0006', [
    ...autoTurn('toolu_grow', `<style>body{margin:0}</style><div style="height:400px"></div>${MORE}`),
    ...autoTurn('toolu_image', `<style>body{margin:0}</style><div id="image" style="height:100px"></div>`),
    ...autoTurn('toolu_huge', `<style>body{margin:0}</style><div style="height:${WIDGET_HEIGHT.max + 1000}px"></div>`),
  ]);
  const button = (w: Locator) => w.getByRole('button', { name: 'Expand widget' });
  // Invariant: a widget that grows past the cap is cut to it and gets the button; back under the cap it is whole again, without one.
  const grow = widget(page, 'toolu_grow');
  await grow.scrollIntoViewIfNeeded();
  await expectHeight(grow, 400, 'under the cap');
  await expect(button(grow)).toHaveCount(0);
  await toggle(content(grow));
  await expectHeight(grow, 700, 'past the cap');
  await expect(button(grow)).toBeVisible();
  const cap = (await box(body(grow))).height;
  expect(cap).toBeLessThan(700);
  await toggle(content(grow));
  await expectHeight(grow, 400, 'under the cap again');
  await expect(button(grow)).toHaveCount(0);
  expect((await box(body(grow))).height).toBe(400);

  // Invariant: content as wide as the page, just tall enough to be capped, settles there: no scrollbar narrows it back under the cap.
  const image = widget(page, 'toolu_image');
  await image.scrollIntoViewIfNeeded();
  await expectHeight(image, 100, 'before the image');
  const width = await content(image).locator('#image').evaluate((e, px) => {
    e.style.height = 'auto';
    e.style.aspectRatio = `${innerWidth} / ${px}`;
    return innerWidth;
  }, cap + 5);
  expect((cap + 5) * (width - 15) / width, 'fixture check: a classic scrollbar would bring it under the cap').toBeLessThan(cap);
  await expectHeight(image, cap + 5, 'just past the cap');
  await expect(button(image)).toBeVisible();
  expect(await activity(image, content(image))).toEqual({ sizes: 1, redraws: 0 });
  expect(await body(image).evaluate((e) => ({ capped: e.clientHeight < e.scrollHeight, scrollbar: (e as HTMLElement).offsetWidth - e.clientWidth }))).toEqual({ capped: true, scrollbar: 0 });

  // Invariant: a page taller than a widget may be stops at the maximum, and scrolls inside its frame.
  const huge = widget(page, 'toolu_huge');
  await huge.scrollIntoViewIfNeeded();
  await expectHeight(huge, WIDGET_HEIGHT.max, 'at the maximum');
  expect(await activity(huge, content(huge))).toEqual({ sizes: 1, redraws: 0 });
  expect(await content(huge).locator('html').evaluate((e) => { scrollTo(0, 500); return [e.scrollHeight > innerHeight, scrollY]; })).toEqual([true, 500]);
});

test('a reader at the bottom stays there while a widget grows and shrinks', async ({ page, cc }) => {
  // Invariant: the transcript follows a widget's height as it follows any other output.
  await openRecorded(page, cc, 'bottom', '6b1d0007', [...seedTurns('before', 12), ...autoTurn('toolu_w', PLAIN)]);
  const w = widget(page, 'toolu_w');
  const fromBottom = () => next.transcript(page).evaluate((s) => Math.abs(s.scrollHeight - s.clientHeight - s.scrollTop));
  await expectHeight(w, 120, 'after load');
  await expect.poll(fromBottom).toBeLessThanOrEqual(1);
  expect(await next.transcript(page).evaluate((s) => s.scrollTop), 'fixture check: there is something to scroll').toBeGreaterThan(0);
  for (const px of [420, 120]) {
    await toggle(content(w));
    await expectHeight(w, px, `toggled to ${px}`);
    await frames(w);
    expect(await fromBottom(), `at ${px}`).toBeLessThanOrEqual(1);
  }
});

test('the text a reader is at stays put while a widget above the screen changes height', async ({ page, cc }) => {
  // Invariant: what is read below an off-screen widget moves by at most a pixel, both ways.
  await openRecorded(page, cc, 'above', '6b1d0008', [...autoTurn('toolu_w', PLAIN), ...seedTurns('after', 25)]);
  const transcript = next.transcript(page);
  const w = widget(page, 'toolu_w');
  await bringTo(transcript, w, 50);
  await expectHeight(w, 120, 'after load');
  const anchor = next.userMessages(page).filter({ hasText: /^after prompt 5$/ });
  await bringTo(transcript, anchor, 200);
  expect(await offsetFromTop(transcript, w) + (await box(w)).height, 'fixture check: the widget is above the screen').toBeLessThan(0);
  const before = await offsetFromTop(transcript, anchor);
  for (const px of [420, 120]) {
    await toggle(content(w));
    await expectHeight(w, px, `toggled to ${px}`);
    await frames(w);
    expect(Math.abs(await offsetFromTop(transcript, anchor) - before), `at ${px}`).toBeLessThanOrEqual(1);
  }
});

test('a widget come back to has its last height before its page is in', async ({ page, cc }) => {
  // Invariant: leaving the session and returning holds the height the page last had, not the starting one.
  const other = await openRecorded(page, cc, 'other', '6b1d0009', seedTurns('other', 1));
  const { project, sessionId } = await openRecorded(page, cc, 'back', '6b1d000a', autoTurn('toolu_w', PLAIN));
  const w = widget(page, 'toolu_w');
  await expectHeight(w, 120, 'after load');
  await toggle(content(w));
  await expectHeight(w, 420, 'opened');
  await (await next.sessionRow(page, other.project, other.sessionId)).click();
  await expect(next.userMessages(page).filter({ hasText: /^other prompt 0$/ })).toBeVisible();
  await expect(w).toHaveCount(0);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/plugins/widget-plugin/widget/**', async (route) => { await held; await route.continue(); });
  await (await next.sessionRow(page, project, sessionId)).click();
  await expect(w.locator('iframe'), 'fixture check: its frame is loading').toHaveCount(1);
  expect((await box(inner(w))).height).toBe(420);
  release();
  await expectHeight(w, 120, 'the page is in, its section closed');
});

test('a declared height stays when the page grows', async ({ page, cc }) => {
  // Invariant: a page never moves a height its plugin declared; it scrolls inside its frame.
  await openRecorded(page, cc, 'declared', '6b1d000b', [
    ...autoTurn('toolu_w', PLAIN, { height: 150 }),
    ...autoTurn('toolu_nested', PLAIN, { height: 150, nested: true }),
  ]);
  for (const nested of [false, true]) {
    const w = widget(page, nested ? 'toolu_nested' : 'toolu_w');
    const c = content(w, nested);
    await toggle(c);
    await frames(w, 30);
    expect(await box(inner(w))).toMatchObject({ height: 150 });
    expect(await c.locator('html').evaluate((e) => [innerHeight, e.scrollHeight])).toEqual([150, 420]);
  }
});
