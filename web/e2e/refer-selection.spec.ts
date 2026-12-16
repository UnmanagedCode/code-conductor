// Refer to selection's geometry in a real browser: the button sits beside the selection, covers no selected
// line, stays inside the transcript pane and the viewport, flips above when nothing fits below, goes with a
// selection scrolled out of view, and a real touch tap on it still delivers the chip.
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { FIXTURES } from './harness/boot.ts';
import { spawnSession } from './harness/api.ts';
import { next } from './flows/ui.ts';

test.use({ ccOptions: { server: 'refer-selection', scenario: path.join(FIXTURES, 'scenario-refer-selection.json') } });

type Box = { x: number; y: number; width: number; height: number };

const referButton = (page: Page) => page.getByRole('button', { name: 'Refer to selection' });
const pane = (page: Page) => page.locator('[data-conversation]');

async function openReply(page: Page, cc: Cc): Promise<void> {
  const { sessionId } = await spawnSession(cc, `e2e-refer-${test.info().project.name}`);
  await page.goto(`/#session=${sessionId}`);
  await next.sendPrompt(page, 'say something long');
  await expect(next.lastAssistantMessage(page)).toContainText('without covering the words');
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
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  expect(Math.abs((await lastLineGap()) - fromBottom), 'the scroll position set is the one in effect').toBeLessThan(2);
}

test('the button sits below a mid-paragraph selection, inside the screen and the pane, covering none of its lines', async ({ page, cc }) => {
  await openReply(page, cc);
  // A short transcript is followed to the pane's bottom, where nothing fits below: put the selection mid-pane.
  await makeScrollable(page);
  await selectWords(page, 4, 8);
  await scrollSelectionTo(page, (await pane(page).boundingBox())!.height / 2);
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
    expect(Math.min(...lines.map((l) => l.y)), 'the selection is on screen').toBeGreaterThan(0);
    for (const l of lines) expect(overlaps(box, l), 'covers no selected line').toBe(false);
    expect(box.y, 'below the last line').toBeGreaterThanOrEqual(Math.max(...lines.map((l) => l.y + l.height)));
  }).toPass();
  await test.info().attach('refer-below', { body: await page.screenshot(), contentType: 'image/png' });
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

test('with no room below the selection the button goes above it, covering none of its lines', async ({ page, cc }) => {
  await openReply(page, cc);
  await makeScrollable(page);
  await selectWords(page, 4, 8);
  await scrollSelectionTo(page, 2);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await expect(async () => {
    const box = await insideViewportAndPane(page, button);
    const lines = await lineRects(page);
    expect(box.y + box.height, 'above the first line').toBeLessThanOrEqual(Math.min(...lines.map((l) => l.y)));
    for (const l of lines) expect(overlaps(box, l), 'covers no selected line').toBe(false);
  }).toPass();
  await test.info().attach('refer-above', { body: await page.screenshot(), contentType: 'image/png' });
});

test('the button is gone once the selection is scrolled out of the pane', async ({ page, cc }) => {
  await openReply(page, cc);
  await makeScrollable(page);
  await selectWords(page, 4, 8);
  await scrollSelectionTo(page, (await pane(page).boundingBox())!.height / 2);
  await expect(referButton(page)).toBeVisible();
  await pane(page).evaluate((el) => { el.scrollTop -= 2000; });
  await expect(referButton(page)).toHaveCount(0);
});

test('a real tap on the button puts the selection on the composer chip', async ({ page, cc }) => {
  test.skip(test.info().project.name === 'desktop', 'the tap race exists on touch only');
  await openReply(page, cc);
  await selectWords(page, 4, 8);
  const button = referButton(page);
  await expect(button).toBeVisible();
  await button.tap();
  await expect(page.locator('[data-context-chip]')).toContainText('Selected from this conversation');
});
