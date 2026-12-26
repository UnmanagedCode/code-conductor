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

/** Has the content measured once more with nothing about its height changed: whether that took place, and the animations it left running. */
const remeasured = (c: ReturnType<typeof content>, nested: boolean) => c.locator('html').evaluate(async (e, inChild) => {
  const frame = () => new Promise(requestAnimationFrame);
  // A new height of the widget's own may have started transitions; those are the page's.
  for (let i = 0; i < 120 && document.getAnimations().length > 0; i++) await frame();
  // A measurement writes the height of the widget's frame, and puts it back.
  let measured = false;
  const writes = new MutationObserver(() => { measured = true; });
  writes.observe((inChild ? parent : window).frameElement!, { attributes: true, attributeFilter: ['style'] });
  e.dataset.changed = '';
  await null; // the bridge learns of the change, and asks for its frame ahead of the next one here
  await frame();
  writes.disconnect();
  delete e.dataset.changed;
  return { measured, running: document.getAnimations().length };
}, nested);

/** Counts the frames the widget's page asks for from now on, in its `__asked`: the bridge asks for one per measurement. */
const countFrames = (w: Locator) => widgetPage(w).locator('html').evaluate(() => {
  const ask = window.requestAnimationFrame;
  (window as any).__asked = 0;
  window.requestAnimationFrame = (f) => { (window as any).__asked++; return ask.call(window, f); };
  (window as any).__frame = () => new Promise((done) => { ask.call(window, done); });
});

/** Holds back `late.svg`, an image 50px tall, until the returned function is called. */
async function holdLateImage(page: Page): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/late.svg', async (route) => {
    await held;
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"/>' });
  });
  return release;
}
/** Puts the held-back image after `el`; the returned function lets its file go. */
async function addLateImage(page: Page, el: Locator): Promise<() => void> {
  const release = await holdLateImage(page);
  await el.evaluate((e) => {
    const img = document.createElement('img');
    img.style.display = 'block';
    img.src = 'late.svg';
    e.after(img);
  });
  return release;
}

/** A finger drags the transcript down from `at`: the reader scrolls up. */
async function swipeDown(page: Page, { x, y }: { x: number; y: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const point = (dy: number) => [{ x: Math.round(x), y: Math.round(y + dy) }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0) });
  for (let dy = 20; dy <= 300; dy += 20) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(dy) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** Waits until `el` has stopped scrolling. */
const settled = (el: Locator) => el.evaluate(async (e) => {
  for (let still = 0, last = -1; still < 10; last = e.scrollTop) {
    await new Promise(requestAnimationFrame);
    still = e.scrollTop === last ? still + 1 : 0;
  }
});

const SPACER = '<div style="height:120px"></div>';
const MORE = '<div id="more" hidden style="height:300px"></div>';
/** A page exactly `px` tall, whose `#box` a test resizes. */
const sizedPage = (px: number) => `<style>body{margin:0}</style><div id="box" style="height:${px}px"></div>`;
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

/** Redraws on every `resize`, as a chart does: new content each time, counted in `__draws`. In a block: `document.open()` keeps
 *  the top-level names, and a page written again could not declare them twice. */
const REDRAWS = `<style>body{margin:0}</style><div id="chart"></div>${SPACER}${MORE}<script>{
  window.__draws = 0;
  const draw = () => { __draws++; document.getElementById('chart').innerHTML = '<div style="height:0;overflow:hidden">' + __draws + '</div>'; };
  addEventListener('resize', draw);
}</script>`;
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

// Each stands 120px tall, and 420px with its `#more` open, and transitions a size that follows the viewport.
const TRANSITIONS = [
  { name: 'the body', id: 'body', html: `<style>body{margin:0;min-height:100vh;box-sizing:border-box;padding:16px;transition:.3s}</style><div style="height:88px"></div>${MORE}` },
  { name: 'a wrapper', id: 'wrap', html: `<style>body{margin:0} .w{min-height:100vh;transition:all .3s}</style><div class="w">${SPACER}${MORE}</div>` },
  { name: 'everything, importantly', id: 'all', html: `<style>*{transition:all .2s !important} body{margin:0;min-height:100vh}</style>${SPACER}${MORE}` },
];
for (const nested of [false, true]) {
  test(`a page that transitions a viewport-tied size settles at its content's height${nested ? ', in a child frame' : ''}`, async ({ page, cc }) => {
    // Invariant: measuring starts no transition, neither on the way to its reading nor on the way back, so the height is
    // right both ways and stays, and nothing in the page moves.
    await openRecorded(page, cc, nested ? 'transition-nested' : 'transition', nested ? '6b1d000e' : '6b1d000d',
      TRANSITIONS.flatMap(({ id, html }) => autoTurn(`toolu_${id}`, html, { nested })));
    for (const { name, id } of TRANSITIONS) {
      const w = widget(page, `toolu_${id}`);
      await w.scrollIntoViewIfNeeded();
      const c = content(w, nested);
      for (const px of [120, 420, 120]) {
        await expectHeight(w, px, `${name}: ${px}`);
        expect(await activity(w, c), `${name}: ${px}`).toEqual({ sizes: 1, redraws: 0 });
        expect(await remeasured(c, nested), `${name}: ${px}`).toEqual({ measured: true, running: 0 });
        await toggle(c);
      }
    }
  });
}

test("a page's own transition runs its course while the widget follows it", async ({ page, cc }) => {
  await openRecorded(page, cc, 'accordion', '6b1d000f', autoTurn('toolu_w', `<style>
    body { margin: 0; min-height: 100vh; } #fold { height: 0; overflow: hidden; transition: height 400ms linear; } #fold.open { height: 200px; }
  </style>${SPACER}<div id="fold"></div>`));
  const w = widget(page, 'toolu_w');
  await expectHeight(w, 120, 'after load');
  for (const px of [320, 120]) {
    // Invariant: measuring neither swallows a transition the page has only just asked for, nor cuts it short, nor restarts
    // it: it passes through heights in between, one way, to its end.
    const { seen, measuredFirst } = await content(w).locator('#fold').evaluate(async (e) => {
      const heights: number[] = [];
      let measured = false;
      new MutationObserver((_, o) => { measured = true; o.disconnect(); }).observe(window.frameElement!, { attributes: true, attributeFilter: ['style'] });
      e.classList.toggle('open');
      // Nothing here may bring the styles up to date before the bridge measures: that would start the transition for it.
      // The bridge learns of the change in this microtask, so its frame comes ahead of the one asked for below.
      await null;
      await new Promise(requestAnimationFrame);
      const first = measured;
      do {
        heights.push(e.getBoundingClientRect().height);
        await new Promise(requestAnimationFrame);
      } while (e.getAnimations().length > 0 && heights.length < 600);
      heights.push(e.getBoundingClientRect().height);
      return { seen: heights, measuredFirst: first };
    });
    expect(measuredFirst, 'fixture check: measured before anything here read the page').toBe(true);
    expect(seen.length).toBeLessThan(600);
    expect(new Set(seen.filter((h) => h > 0 && h < 200)).size, 'heights in between').toBeGreaterThan(0);
    expect(seen).toEqual([...seen].sort((a, b) => (px === 320 ? a - b : b - a)));
    // Invariant: and the widget has the height it ends at.
    await expectHeight(w, px, `after the transition: ${px}`);
  }
});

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
  for (const time of ['once', 'twice']) {
    await widgetPage(w).locator('iframe').evaluate((e, html) => {
      const doc = (e as HTMLIFrameElement).contentDocument!;
      doc.open();
      (window as any).ccBridge.followHeightOf(e);
      doc.write(html);
      doc.close();
    }, `<!doctype html>${REDRAWS}`);
    await expectHeight(w, 120, `written again ${time}`);
    // A redraw leads to a measurement, so one of the page's own starts the loop if there is one.
    const drawn = await c.locator('html').evaluate(() => { dispatchEvent(new Event('resize')); return (window as any).__draws as number; });
    expect(drawn, 'fixture check: the page written again redraws on resize').toBeGreaterThan(0);
    await frames(w, 5);
    // Invariant: a frame written again is spared the resizes of being measured, each time, like the first.
    expect(await activity(w, c), `written again ${time}`).toEqual({ sizes: 1, redraws: 0 });
    await toggle(c);
    await expectHeight(w, 420, `written again ${time}, grown`);
  }
});

for (const queued of [true, false]) {
  test(`a child frame drawn while its page is followed is measured before its images are in, ${queued ? 'with' : 'without'} a measurement queued`, async ({ page, cc }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const release = await holdLateImage(page);
    await openRecorded(page, cc, `late-frame-${queued}`, queued ? '6b1d0016' : '6b1d0017', autoTurn('toolu_w', sizedPage(200)));
    const w = widget(page, 'toolu_w');
    await expectHeight(w, 200, 'its page is followed');
    await countFrames(w);
    // The frame goes in first: its blank document's `load`, which the page's own setup hears, queues a measurement too.
    await widgetPage(w).locator('body').evaluate((b) => {
      document.documentElement.className = 'nested';
      b.replaceChildren(document.createElement('iframe'));
    });
    await expectHeight(w, WIDGET_HEIGHT.min, 'its page holds an empty frame');
    const asked = await widgetPage(w).locator('body').evaluate(async (b, [html, first]) => {
      const at = window as any;
      // A whole frame in which none was asked for: no measurement is waiting any more.
      for (let before = -1; before !== at.__asked;) { before = at.__asked; await at.__frame(); }
      at.__asked = 0;
      // A change of the page's own leaves one waiting for the next frame.
      if (first) { b.dataset.changed = ''; await null; }
      const frame = b.querySelector('iframe')!;
      const doc = frame.contentDocument!;
      doc.open();
      at.ccBridge.followHeightOf(frame);
      doc.write(html);
      doc.close();
      return at.__asked as number;
    }, [`<!doctype html>${PLAIN}<img src="late.svg" style="display:block">`, queued] as const);
    expect(asked, 'fixture check: measurements waiting as the frame is drawn').toBe(queued ? 1 : 0);
    // Invariant: a document with no body yet is watched until it has one: its content is measured and followed as soon as
    // it is there, not only once all of it has loaded.
    await expectHeight(w, 120, 'before the image');
    await toggle(content(w, true));
    await expectHeight(w, 420, 'grown before the image');
    release();
    await expectHeight(w, 470, 'after the image');
    // Invariant: and nothing the bridge does raises an error in the page.
    expect(errors).toEqual([]);
  });
}

test('a child frame loaded by its src is measured with a setup of its own, whatever is queued while it loads', async ({ page, cc }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const release = await holdLateImage(page);
  await page.route('**/widget/loaded', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>${PLAIN}<img src="late.svg" style="display:block">` }));
  await openRecorded(page, cc, 'src-frame', '6b1d0018', autoTurn('toolu_w', sizedPage(200)));
  const w = widget(page, 'toolu_w');
  await expectHeight(w, 200, 'its page is followed');
  await countFrames(w);
  const outer = widgetPage(w).locator('body');
  await outer.evaluate((b) => {
    document.documentElement.className = 'nested';
    const frame = document.createElement('iframe');
    b.replaceChildren(frame);
    (window as any).__blank = frame.contentDocument;
    (window as any).ccBridge.followHeightOf(frame);
    frame.src = 'loaded';
  });
  await expect(content(w, true).locator('#more'), 'fixture check: the loaded page is in, its image is not').toBeAttached();
  const state = await outer.evaluate(async () => {
    const at = window as any;
    const now = document.querySelector('iframe')!.contentDocument!;
    for (let before = -1; before !== at.__asked;) { before = at.__asked; await at.__frame(); }
    at.__asked = 0;
    // The bridge still hears the page around the frame, which it followed first: the end of a transition there queues a
    // measurement, which finds the loaded page. Events on the blank document would do nothing: no listener of a document
    // that has been navigated away from runs.
    document.dispatchEvent(new Event('transitionend'));
    const asked = at.__asked;
    await at.__frame();
    return { replaced: now !== at.__blank, loading: now.readyState, asked };
  });
  expect(state, 'fixture check: a measurement was queued while the loaded page waited for its image').toEqual({ replaced: true, loading: 'interactive', asked: 1 });
  release();
  // Invariant: a measurement uses only what was set up for the document it reads, so it raises no error in the page and the height is right.
  await expectHeight(w, 170, 'after the image');
  await toggle(content(w, true));
  await expectHeight(w, 470, 'followed from there');
  expect(errors).toEqual([]);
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
    ...autoTurn('toolu_grow', sizedPage(WIDGET_HEIGHT.min)),
    ...autoTurn('toolu_image', `<style>body{margin:0}</style><div id="image" style="height:100px"></div>`),
    ...autoTurn('toolu_huge', `<style>body{margin:0}</style><div style="height:${WIDGET_HEIGHT.max + 1000}px"></div>`),
  ]);
  const button = (w: Locator) => w.getByRole('button', { name: 'Expand widget' });
  // Invariant: a widget that grows past the cap is cut to it and gets the button; back under the cap it is whole again, without one.
  const grow = widget(page, 'toolu_grow');
  await grow.scrollIntoViewIfNeeded();
  const size = (px: number) => content(grow).locator('#box').evaluate((e, h) => { e.style.height = `${h}px`; }, px);
  await expectHeight(grow, WIDGET_HEIGHT.min, 'under the cap');
  await expect(button(grow)).toHaveCount(0);
  await size(WIDGET_HEIGHT.max);
  await expectHeight(grow, WIDGET_HEIGHT.max, 'past the cap');
  await expect(button(grow)).toBeVisible();
  const cap = (await box(body(grow))).height;
  expect(cap).toBeLessThan(WIDGET_HEIGHT.max);
  await size(cap - 5);
  await expectHeight(grow, cap - 5, 'under the cap again');
  await expect(button(grow)).toHaveCount(0);
  expect((await box(body(grow))).height).toBe(cap - 5);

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

  // Invariant: a page taller than a widget may be stops at the maximum, and scrolls inside its frame, where no scrollbar narrows it.
  const huge = widget(page, 'toolu_huge');
  await huge.scrollIntoViewIfNeeded();
  await expectHeight(huge, WIDGET_HEIGHT.max, 'at the maximum');
  expect(await activity(huge, content(huge))).toEqual({ sizes: 1, redraws: 0 });
  expect(await content(huge).locator('html').evaluate((e) => { scrollTo(0, 500); return { overflows: e.scrollHeight > innerHeight, scrollY, scrollbar: innerWidth - e.clientWidth }; }))
    .toEqual({ overflows: true, scrollY: 500, scrollbar: 0 });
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

const fromBottomOf = (page: Page) => next.transcript(page).evaluate((s) => Math.abs(s.scrollHeight - s.clientHeight - s.scrollTop));

test('a session that opens with several widgets lands at its bottom', async ({ page, cc }) => {
  // Invariant: widgets that shrink and grow from their starting space together do not leave the reader behind.
  const heights = [40, 420, 200];
  await openRecorded(page, cc, 'open-several', '6b1d0010', [...seedTurns('before', 8), ...heights.flatMap((px, i) => autoTurn(`toolu_${i}`, sizedPage(px)))]);
  for (let load = 0; load < 3; load++) {
    for (const [i, px] of heights.entries()) await expectHeight(widget(page, `toolu_${i}`), px, `load ${load}, widget ${i}`);
    await frames(widget(page, 'toolu_0'));
    expect(await fromBottomOf(page), `load ${load}`).toBeLessThanOrEqual(1);
    await page.reload();
  }
});

test('a reader at the bottom stays there while several widgets shrink and grow at once', async ({ page, cc }) => {
  // Invariant: a shrink hidden in a larger growth is not read as the reader scrolling up, whichever widget does which.
  await openRecorded(page, cc, 'several', '6b1d0011', [...seedTurns('before', 8), ...[0, 1, 2].flatMap((i) => autoTurn(`toolu_${i}`, sizedPage(150)))]);
  const ids = ['toolu_0', 'toolu_1', 'toolu_2'];
  for (const id of ids) await expectHeight(widget(page, id), 150, id);
  for (const sizes of [[50, 400, 150], [400, 50, 200], [150, 300, 40], [60, 60, 400], [300, 200, 100]]) {
    await page.evaluate(([wids, px]) => {
      wids.forEach((id, i) => { document.querySelector<HTMLIFrameElement>(`[data-widget="${id}"] iframe`)!.contentDocument!.getElementById('box')!.style.height = `${px[i]}px`; });
    }, [ids, sizes] as const);
    for (const [i, id] of ids.entries()) await expectHeight(widget(page, id), sizes[i], `${sizes}: ${id}`);
    await frames(widget(page, ids[0]));
    expect(await fromBottomOf(page), `${sizes}`).toBeLessThanOrEqual(1);
  }
});

test('a finger resting on the transcript is not moved by widgets, and lifting it lands at the bottom', async ({ page, cc }) => {
  // Invariant: a shrink hidden in a larger growth is not read as the finger's own move, so the lift catches up.
  test.skip(!test.info().project.use.hasTouch, 'needs a touch screen');
  await openRecorded(page, cc, 'finger', '6b1d0015', [...seedTurns('before', 12), ...[0, 1].flatMap((i) => autoTurn(`toolu_${i}`, sizedPage(150)))]);
  for (const id of ['toolu_0', 'toolu_1']) await expectHeight(widget(page, id), 150, id);
  await expect.poll(() => fromBottomOf(page)).toBeLessThanOrEqual(1);
  const area = (await next.transcript(page).getByText('toolu_1 asked').boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height / 2) }] });
  await page.evaluate(() => {
    for (const [id, px] of [['toolu_0', 50], ['toolu_1', 400]]) document.querySelector<HTMLIFrameElement>(`[data-widget="${id}"] iframe`)!.contentDocument!.getElementById('box')!.style.height = `${px}px`;
  });
  await expectHeight(widget(page, 'toolu_0'), 50, 'shrunk');
  await expectHeight(widget(page, 'toolu_1'), 400, 'grown');
  await frames(widget(page, 'toolu_0'));
  expect(await fromBottomOf(page), 'nothing is written under the finger').toBeGreaterThan(50);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => fromBottomOf(page)).toBeLessThanOrEqual(1);
});

test('a reader who scrolls up is left there while widgets shrink and grow', async ({ page, cc }) => {
  // Invariant: a real move up stops following whatever it is made with, and no widget's change resumes it.
  await openRecorded(page, cc, 'scroll-up', '6b1d0012', [...seedTurns('before', 25), ...autoTurn('toolu_w', PLAIN)]);
  const transcript = next.transcript(page);
  const w = widget(page, 'toolu_w');
  await expectHeight(w, 120, 'after load');
  const area = (await transcript.boundingBox())!;
  const at = { x: area.x + area.width / 2, y: area.y + 60 };
  const ways: Record<string, () => Promise<void>> = test.info().project.name === 'desktop' ? {
    wheel: async () => { await page.mouse.move(at.x, at.y); await page.mouse.wheel(0, -300); },
    keyboard: async () => { await transcript.evaluate((s) => { s.tabIndex = -1; s.focus(); }); await page.keyboard.press('PageUp'); },
    scrollbar: async () => {
      const x = area.x + area.width - 5;
      const thumb = area.y + area.height - 60;
      await page.mouse.move(x, thumb);
      await page.mouse.down();
      await page.mouse.move(x, thumb - 80, { steps: 5 });
      await page.mouse.up();
    },
  } : { touch: () => swipeDown(page, at) };
  for (const [how, scrollUp] of Object.entries(ways)) {
    await transcript.evaluate((s) => { s.scrollTop = s.scrollHeight; });
    await expect.poll(() => fromBottomOf(page)).toBeLessThanOrEqual(1);
    await frames(w, 5);
    await scrollUp();
    await expect.poll(() => fromBottomOf(page), { message: how }).toBeGreaterThan(50);
    await settled(transcript);
    const anchor = next.userMessages(page).filter({ hasText: /^before prompt 20$/ });
    const before = await offsetFromTop(transcript, anchor);
    for (const px of [420, 120]) {
      await toggle(content(w));
      await expectHeight(w, px, `${how}: ${px}`);
      await frames(w);
      expect(Math.abs(await offsetFromTop(transcript, anchor) - before), `${how}: ${px}`).toBeLessThanOrEqual(1);
    }
  }
});

for (const nested of [false, true]) {
  test(`dragging a textarea larger at the bottom of the chat grows it by the drag${nested ? ', in a child frame' : ''}`, async ({ page, cc }) => {
    test.skip(test.info().project.name !== 'desktop', 'a touch screen has no resize handle');
    await openRecorded(page, cc, nested ? 'drag-nested' : 'drag', nested ? '6b1d0014' : '6b1d0013',
      [...seedTurns('before', 12), ...autoTurn('toolu_w', '<style>body{margin:0}</style><textarea id="t" style="display:block;box-sizing:border-box;width:300px;height:100px"></textarea>', { nested })]);
    const w = widget(page, 'toolu_w');
    await expectHeight(w, 100, 'after load');
    const area = content(w, nested).locator('#t');
    const height = async () => (await area.boundingBox())!.height;
    const drag = async (dy: number, up: () => Promise<void>) => {
      const b = (await area.boundingBox())!;
      await page.mouse.move(b.x + b.width - 4, b.y + b.height - 4);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width - 4, b.y + b.height - 4 + dy, { steps: 10 });
      await frames(w);
      await up();
    };
    // Invariant: the page does not move under a held pointer, so a drag of 50px adds 50px; the widget follows on release.
    await drag(50, () => page.mouse.up());
    await expectHeight(w, 150, 'after the drag');
    await frames(w);
    expect(await height()).toBe(150);
    // Invariant: a release outside the frame ends it too.
    await drag(40, async () => { await page.mouse.move(5, 5); await page.mouse.up(); });
    await area.evaluate((e) => { e.style.height = '220px'; });
    await expectHeight(w, 220, 'following again after a release outside');
  });
}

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
  // Invariant: a page never moves a height its plugin declared; it scrolls inside its frame, and can still show a scrollbar.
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
    expect(await c.locator('html').evaluate((e) => [innerHeight, e.scrollHeight, getComputedStyle(e).scrollbarWidth !== 'none'])).toEqual([150, 420, true]);
  }
});
