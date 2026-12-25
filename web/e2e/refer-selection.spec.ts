// Refer to selection in a real browser: the button sits beside the selection (above it by mouse, below it by
// touch), covers no selected line, stays inside the transcript pane and the viewport, goes with a selection
// scrolled out of view and is opaque in every state; a press delivers the chip and, off touch, puts the focus
// in the prompt box without sending or losing the draft.
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { FIXTURES } from './harness/boot.ts';
import { spawnSession } from './harness/api.ts';
import { next } from './flows/ui.ts';
import { REFER_EDGE_MARGIN_PX, REFER_GAP_PX, REFER_TOUCH_GAP_PX } from '../src/features/referSelection/placement.ts';

test.use({ ccOptions: { server: 'refer-selection', scenario: path.join(FIXTURES, 'scenario-refer-selection.json') } });

type Box = { x: number; y: number; width: number; height: number };

const referButton = (page: Page) => page.getByRole('button', { name: 'Refer to selection' });
const pane = (page: Page) => page.locator('[data-conversation]');

async function openReply(page: Page, cc: Cc, prompt = 'say something long', ends = 'without covering the words'): Promise<void> {
  const { sessionId } = await spawnSession(cc, `e2e-refer-${test.info().project.name}`);
  await page.goto(`/#session=${sessionId}`);
  await next.sendPrompt(page, prompt);
  await expect(next.lastAssistantMessage(page)).toContainText(ends);
  await expect(next.turnEnded(page)).toBeVisible();
}

/** Selects the words [from, to) of the reply's first paragraph (a real Range, so `selectionchange` fires as for a user). */
async function selectWords(page: Page, from: number, to: number): Promise<void> {
  await page.evaluate(({ from, to }) => {
    const p = document.querySelector('[data-item=assistant] [data-text-block] p')!;
    const node = p.firstChild as Text;
    const text = node.data;
    const starts = [...text.matchAll(/\S+/g)].map((m) => [m.index!, m.index! + m[0].length] as const);
    const r = document.createRange();
    r.setStart(node, starts[from][0]);
    r.setEnd(node, starts[to - 1][1]);
    const s = document.getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
  }, { from, to });
}

/** A real mouse drag from the start of word `from` to the end of word `to - 1` of the reply's first paragraph. */
async function dragWords(page: Page, from: number, to: number): Promise<void> {
  const { start, end } = await page.evaluate(({ from, to }) => {
    const node = document.querySelector('[data-item=assistant] [data-text-block] p')!.firstChild as Text;
    const words = [...node.data.matchAll(/\S+/g)];
    const r = document.createRange();
    r.setStart(node, words[from].index!);
    r.setEnd(node, words[to - 1].index! + words[to - 1][0].length);
    const rects = [...r.getClientRects()];
    const [a, b] = [rects[0], rects[rects.length - 1]];
    return { start: { x: a.left + 1, y: a.top + a.height / 2 }, end: { x: b.right - 1, y: b.top + b.height / 2 } };
  }, { from, to });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
}

/** A screenshot kept in the test's output dir, to be looked at. */
async function shot(page: Page, name: string): Promise<void> {
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path });
  await test.info().attach(name, { path, contentType: 'image/png' });
}

const selectedText = (page: Page) => page.evaluate(() => document.getSelection()!.toString());
const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

/** The selection's line rects, in viewport coordinates. */
const lineRects = (page: Page) => page.evaluate(() =>
  [...document.getSelection()!.getRangeAt(0).getClientRects()].map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })));

const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const within = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;

async function insideViewportAndPane(page: Page, button: Locator): Promise<Box> {
  const box = (await button.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(within(box, { x: 0, y: 0, width: vp.width, height: vp.height }), 'inside the viewport').toBe(true);
  expect(within(box, (await pane(page).boundingBox())!), 'inside the transcript pane').toBe(true);
  return box;
}

/**
 * Tall spacers before and after the transcript, so the reply can be scrolled to any height in the pane. The transcript follows its
 * tail: the spacer's growth makes it write `scrollTop` to the bottom from a resize callback, so wait until that write has
 * landed (the pane is at its bottom, and stays there over two frames) before the test positions anything.
 */
async function makeScrollable(page: Page): Promise<void> {
  await page.evaluate(() => {
    const list = document.querySelector('[data-conversation] > div')!;
    const spacer = () => { const d = document.createElement('div'); d.style.height = '3000px'; return d; };
    // Room on both sides: a short reply otherwise sits at the content's end and cannot be scrolled up into the pane.
    list.prepend(spacer());
    list.append(spacer());
  });
  await page.waitForFunction(() => new Promise<boolean>((resolve) => {
    const el = document.querySelector('[data-conversation]')!;
    const atBottom = () => el.scrollHeight - el.clientHeight - el.scrollTop < 2 && el.scrollTop > 1000;
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(atBottom())));
  }));
}

/**
 * Scrolls the pane so the selection's last line ends `fromBottom` px above the pane's bottom edge (a negative one puts it
 * below), then waits two frames and asserts that position is the one in effect, so a late follow-to-bottom write fails here
 * rather than as a misplaced button.
 */
async function scrollSelectionTo(page: Page, fromBottom: number): Promise<void> {
  const lastLineGap = () => page.evaluate(() => {
    const el = document.querySelector('[data-conversation]')!;
    const rects = [...document.getSelection()!.getRangeAt(0).getClientRects()];
    return el.getBoundingClientRect().bottom - Math.max(...rects.map((r) => r.bottom));
  });
  await page.evaluate((fromBottom) => {
    const el = document.querySelector('[data-conversation]')!;
    const rects = [...document.getSelection()!.getRangeAt(0).getClientRects()];
    const lastBottom = Math.max(...rects.map((r) => r.bottom));
    el.scrollTop += lastBottom - (el.getBoundingClientRect().bottom - fromBottom);
  }, fromBottom);
  await twoFrames(page);
  expect(Math.abs((await lastLineGap()) - fromBottom), 'the scroll position set is the one in effect').toBeLessThan(2);
}

/**
 * Scrolls the pane so the selection's first line starts just under the pane's top, or under the pinned prompt when that is
 * shown, so nothing fits above. The pin follows the scroll, so it is read afterwards and the position corrected.
 */
async function scrollSelectionToTop(page: Page): Promise<void> {
  const excess = () => page.evaluate(() => {
    const el = document.querySelector('[data-conversation]')!;
    const pin = document.querySelector<HTMLElement>('[data-pinned-prompt]');
    const top = Math.max(el.getBoundingClientRect().top, pin && !pin.hidden ? pin.getBoundingClientRect().bottom : 0);
    return Math.min(...[...document.getSelection()!.getRangeAt(0).getClientRects()].map((r) => r.top)) - top - 2;
  });
  for (let i = 0; i < 3; i++) {
    const by = await excess();
    await pane(page).evaluate((el, by) => { el.scrollTop += by; }, by);
    await twoFrames(page);
  }
  expect(Math.abs(await excess()), 'the scroll position set is the one in effect').toBeLessThan(2);
}

/** A selection wrapping over several lines. */
async function selectLines(page: Page): Promise<void> {
  await selectWords(page, 4, 30);
  expect(new Set((await lineRects(page)).map((l) => Math.round(l.y))).size, 'the selection wraps').toBeGreaterThan(1);
}

const midPane = async (page: Page) => scrollSelectionTo(page, (await pane(page).boundingBox())!.height / 2);

test('the button sits above a selection wrapping over lines, aligned with its start and covering none of its lines', async ({ page, cc }) => {
  await openReply(page, cc);
  // A short transcript is followed to the pane's bottom: put the selection mid-pane.
  await makeScrollable(page);
  await selectLines(page);
  await midPane(page);
  const button = referButton(page);
  await expect(button).toBeVisible();
  // Position must never animate: a transition on left/top flies the button in and lags it behind a scroll. Asserted on the
  // computed property, not on a no-retry geometry read, which would race the one-frame follow and flake.
  const transitioned = await button.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(transitioned).not.toMatch(/\b(all|left|top)\b/);
  // The button follows the scroll one frame later: assert on a settled pair of reads.
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    const lines = await lineRects(page);
    for (const l of lines) expect(overlaps(box, l), 'covers no selected line').toBe(false);
    expect(box.y + box.height, 'above the first line').toBeLessThanOrEqual(Math.min(...lines.map((l) => l.y)));
    const content = await pane(page).evaluate((el) => {
      const left = el.getBoundingClientRect().left + el.clientLeft;
      return { left, right: left + el.clientWidth };
    });
    const start = Math.max(content.left + REFER_EDGE_MARGIN_PX, Math.min(lines[0].x, content.right - REFER_EDGE_MARGIN_PX - box.width));
    expect(Math.abs(box.x - start), 'starts where the selection starts').toBeLessThanOrEqual(1);
  }).toPass();
  await test.info().attach('refer-above', { body: await page.screenshot(), contentType: 'image/png' });
});

test('a selection ending where a line meets the pane edge keeps the button inside the screen and the pane', async ({ page, cc }) => {
  await openReply(page, cc);
  // The word whose right end is farthest right is the one a line wraps at.
  const last = await page.evaluate(() => {
    const node = document.querySelector('[data-item=assistant] [data-text-block] p')!.firstChild as Text;
    let best = { index: 0, right: -1 };
    [...node.data.matchAll(/\S+/g)].forEach((m, index) => {
      const r = document.createRange();
      r.setStart(node, m.index!);
      r.setEnd(node, m.index! + m[0].length);
      const right = r.getBoundingClientRect().right;
      if (right >= best.right) best = { index, right };
    });
    return best.index;
  });
  await selectWords(page, last, last + 1);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await insideViewportAndPane(page, button);
});

test('with no room above the selection the button goes below it, covering none of its lines', async ({ page, cc }) => {
  await openReply(page, cc);
  await makeScrollable(page);
  await selectLines(page);
  await scrollSelectionToTop(page);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    const lines = await lineRects(page);
    expect(box.y, 'below the last line').toBeGreaterThanOrEqual(Math.max(...lines.map((l) => l.y + l.height)));
    for (const l of lines) expect(overlaps(box, l), 'covers no selected line').toBe(false);
  }).toPass();
  await test.info().attach('refer-below', { body: await page.screenshot(), contentType: 'image/png' });
});

test('after a touch the button sits below the selection by the touch gap, and above it at the pane\'s bottom', async ({ page, cc }) => {
  test.skip(test.info().project.name === 'desktop', 'needs a touch screen');
  await openReply(page, cc);
  await page.locator('[data-item=assistant] [data-text-block] p').first().tap();
  await makeScrollable(page);
  await selectLines(page);
  await midPane(page);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    const lines = await lineRects(page);
    expect(box.y - Math.max(...lines.map((l) => l.y + l.height)), 'below by the touch gap').toBeGreaterThanOrEqual(REFER_TOUCH_GAP_PX - 0.5);
  }).toPass();
  await scrollSelectionTo(page, 2);
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    const lines = await lineRects(page);
    expect(Math.min(...lines.map((l) => l.y)) - (box.y + box.height), 'above by the touch gap').toBeGreaterThanOrEqual(REFER_TOUCH_GAP_PX - 0.5);
  }).toPass();
});

test('the button is gone once the selection is scrolled out of the pane', async ({ page, cc }) => {
  await openReply(page, cc);
  await makeScrollable(page);
  await selectWords(page, 4, 8);
  await midPane(page);
  await expect(referButton(page)).toBeVisible();
  await pane(page).evaluate((el) => { el.scrollTop -= 2000; });
  await expect(referButton(page)).toHaveCount(0);
});

test('a real tap on the button quotes the selection on the chip and leaves the keyboard down', async ({ page, cc }) => {
  test.skip(test.info().project.name === 'desktop', 'the tap race exists on touch only');
  await openReply(page, cc);
  // Sending left the box focused; a finger on the text takes the focus off it.
  await page.locator('[data-item=assistant] [data-text-block] p').first().tap();
  await expect(next.composer(page)).not.toBeFocused();
  await selectWords(page, 4, 8);
  const words = await selectedText(page);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await button.tap();
  const chip = page.locator('[data-context-chip]');
  await expect(chip).toContainText(words);
  await expect(chip).not.toContainText('Selected from this conversation');
  await expect(next.composer(page)).not.toBeFocused();
  expect(await selectedText(page)).toBe(words);
  await expect(button).toHaveCount(0);
});

test('a drag then a click puts the words on the chip and the focus in the draft, where typing keeps it', async ({ page, cc }) => {
  test.skip(test.info().project.name !== 'desktop', 'needs a mouse');
  await openReply(page, cc);
  const composer = next.composer(page);
  await composer.fill('before after');
  for (let i = 0; i < 'after'.length; i++) await composer.press('ArrowLeft');
  await dragWords(page, 4, 8);
  const words = await selectedText(page);
  const button = referButton(page);
  await button.click();
  await expect(composer).toBeFocused();
  await page.keyboard.type('NEW ');
  await expect(composer).toHaveValue('before NEW after');
  await expect(page.locator('[data-context-chip]')).toContainText(words);
  await expect(button).toHaveCount(0);
  await twoFrames(page);
  await expect(button).toHaveCount(0);
  await dragWords(page, 4, 8);
  await expect(button).toBeVisible();
});

test('a held Enter on the button moves to the prompt box without sending', async ({ page, cc }) => {
  test.skip(test.info().project.name !== 'desktop', 'needs a keyboard');
  await openReply(page, cc);
  const composer = next.composer(page);
  await composer.fill('unsent draft');
  const sent = await next.userMessages(page).count();
  await dragWords(page, 4, 8);
  const button = referButton(page);
  await button.focus();
  await page.keyboard.down('Enter');
  await expect(composer).toBeFocused();
  // Down again on a held key is an auto-repeat.
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(page.locator('[data-context-chip]')).toBeVisible();
  await twoFrames(page);
  await expect(composer).toHaveValue('unsent draft');
  await expect(next.userMessages(page)).toHaveCount(sent);
  await expect(page.locator('[data-context-chip]')).toBeVisible();
});

/** The button's fill as painted (RGBA), and its opacity. */
const fill = (button: Locator) => button.evaluate((el) => {
  const style = getComputedStyle(el);
  const ctx = document.createElement('canvas').getContext('2d')!;
  // A colour the canvas cannot parse leaves this in place, and reads as see-through.
  ctx.fillStyle = 'transparent';
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(0, 0, 1, 1);
  return { rgba: [...ctx.getImageData(0, 0, 1, 1).data], opacity: style.opacity };
});

test('the button is opaque in every state, light and dark', async ({ page, cc }) => {
  const desktop = test.info().project.name === 'desktop';
  await openReply(page, cc);
  await selectWords(page, 40, 60);
  const button = referButton(page);
  await expect(button).toBeVisible();
  const opaque = async (state: string) => {
    const painted = await fill(button);
    expect(painted.rgba[3], `${state}: alpha`).toBe(255);
    expect(painted.opacity, `${state}: opacity`).toBe('1');
    return painted.rgba;
  };
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // The theme follows the media query a moment later: read no colour before it has.
    const dark = /(^|\s)dark(\s|$)/;
    const html = page.locator('html');
    if (scheme === 'dark') await expect(html).toHaveClass(dark); else await expect(html).not.toHaveClass(dark);
    await button.blur();
    const rest = await opaque(`${scheme} rest`);
    await shot(page, `refer-${scheme}`);
    await button.focus();
    await opaque(`${scheme} focus`);
    if (!desktop) continue;
    await button.blur();
    await button.hover();
    expect(await opaque(`${scheme} hover`), 'hover is a different fill').not.toEqual(rest);
    await shot(page, `refer-${scheme}-hover`);
    await page.mouse.down();
    expect(await button.evaluate((el) => el.matches(':active')), 'the button is held').toBe(true);
    await opaque(`${scheme} active`);
    // Released off the button, so no press.
    await page.mouse.move(0, 0);
    await page.mouse.up();
    await expect(button).toBeVisible();
  }
});

type Spot = { selector: string; word: string };

/** The viewport rect of `word` in the last reply's `selector` element. */
const wordRect = (page: Page, { selector, word }: Spot) => page.evaluate(({ selector, word }) => {
  const reply = [...document.querySelectorAll('[data-item=assistant]')].at(-1)!;
  const node = reply.querySelector(selector)!.firstChild as Text;
  const r = document.createRange();
  r.setStart(node, node.data.indexOf(word));
  r.setEnd(node, node.data.indexOf(word) + word.length);
  const { x, y, width, height } = r.getBoundingClientRect();
  return { x, y, width, height };
}, { selector, word });

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

/** The button starts at `first`'s left edge, the mouse gap above it. */
async function sitsAbove(page: Page, first: Box): Promise<void> {
  const button = referButton(page);
  await expect(button).toBeVisible();
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    expect(Math.abs(box.x - first.x), 'starts where the selected words start').toBeLessThanOrEqual(1);
    expect(Math.abs(first.y - (box.y + box.height) - REFER_GAP_PX), 'the gap above the first selected line').toBeLessThanOrEqual(1);
  }).toPass();
}

async function openListAndTable(page: Page, cc: Cc): Promise<void> {
  await page.setViewportSize({ width: 1200, height: 900 });
  await openReply(page, cc, 'say a list', 'last row');
}

test('a drag from the space right of a paragraph into a list places the button by the words, not the empty end of the paragraph', async ({ page, cc }) => {
  test.skip(test.info().project.name !== 'desktop', 'needs a mouse');
  await openListAndTable(page, cc);
  const end = await wordRect(page, { selector: 'p', word: 'below.' });
  const item = await wordRect(page, { selector: 'li', word: 'Alpha' });
  const to = await wordRect(page, { selector: 'li', word: 'words' });
  await drag(page, { x: end.x + end.width + 400, y: end.y + end.height / 2 }, { x: to.x + to.width - 1, y: to.y + to.height / 2 });
  const rects = await lineRects(page);
  expect(rects.some((r) => r.width === 0 && r.y < item.y - 1), 'fixture check: an empty rect above the words').toBe(true);
  await sitsAbove(page, item);
  await shot(page, 'refer-paragraph-gap');
});

test('a drag from a wrapped table cell into the next row anchors to the first selected line of text', async ({ page, cc }) => {
  test.skip(test.info().project.name !== 'desktop', 'needs a mouse');
  await openListAndTable(page, cc);
  const start = await wordRect(page, { selector: 'tbody tr:first-child td:nth-child(2)', word: 'middle' });
  const to = await wordRect(page, { selector: 'tbody tr:nth-child(2) td:first-child', word: 'Beta' });
  await drag(page, { x: start.x + 1, y: start.y + start.height / 2 }, { x: to.x + to.width - 1, y: to.y + to.height / 2 });
  const rects = await lineRects(page);
  expect(rects.some((r) => r.height > start.height * 2 && r.y < start.y - 1), 'fixture check: an enclosed cell contributes its whole box, above the text').toBe(true);
  await sitsAbove(page, start);
  await shot(page, 'refer-table');
});
