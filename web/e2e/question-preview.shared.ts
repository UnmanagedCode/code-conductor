// AskUserQuestion option previews in a real browser, on fixtures/scenario-question-preview.json (QP-ASK: Apple with a
// long, wide preview, Banana with a short mockup, Cherry with none). Desktop: the pane sits beside the option column,
// bounded and wrapped, and stacks below it on a column narrowed to SESSION_WIDTH_MIN; keyboard focus and the Preview
// button switch it without picking. Phone and android: a real tap on Preview opens the preview inside its tile, and a
// touch scroll inside it picks nothing. The bodies are shared by the per-project spec files; this module declares no tests.
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { createProject } from './harness/api.ts';
import { next } from './flows/ui.ts';
import { scrollOver } from './bubble-scroll.shared.ts';
import { SESSION_WIDTH_MIN } from '../src/app/sessionWidthScale.ts';

type Args = { page: Page; cc: Cc };

const COLUMN_KEY = 'code-conductor:session-column';
const OPTIONS = ['Apple', 'Banana', 'Cherry'];

/** Starts a session in a new project (optionally with the session column seeded first) and raises the QP-ASK card. */
async function previewCard(page: Page, cc: Cc, what: string, column?: { width: number; full: boolean }): Promise<Locator> {
  const project = `qp-${what}-${test.info().project.name}`;
  await createProject(cc, project);
  await next.open(page);
  if (column) {
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [COLUMN_KEY, JSON.stringify(column)] as const);
    await page.reload();
  }
  await next.startSessionIn(page, project);
  await next.sendPrompt(page, 'QP-ASK raise the card');
  const card = next.questionCard(page);
  await expect(card, 'fixture check: the scenario raised one question card').toHaveCount(1);
  await expect(next.turnEnds(page)).toHaveCount(1);
  return card;
}

/** The option column: the grid cell holding the option tiles, the pane's sibling. */
const optionColumn = (card: Locator) => next.cardOption(card, 'Apple').locator('xpath=../..');

async function expectNothingPicked(card: Locator) {
  for (const label of OPTIONS) expect(await next.cardOptionPicked(next.cardOption(card, label)), `${label} stays unpicked`).toBe(false);
  await expect(next.cardStatus(card)).toHaveText('Pick an option or write your own');
}

/** Whether the element at `target`'s box centre is `target` itself (or inside it). */
const hitsItself = (target: Locator) => target.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!hit && el.contains(hit);
});

/** A preview block's box: bounded to half the viewport, scrolling inside, never wider than itself. */
async function expectBounded(pre: Locator) {
  const m = await pre.evaluate((e) => ({ scroll: e.scrollHeight, client: e.clientHeight, scrollW: e.scrollWidth, clientW: e.clientWidth, half: window.innerHeight / 2 }));
  expect(m.scroll, 'fixture check: the long preview overflows its block').toBeGreaterThan(m.client);
  expect(m.client, 'bounded at half the viewport').toBeLessThanOrEqual(m.half + 1);
  expect(m.scrollW, 'the wide line wraps: no horizontal overflow').toBeLessThanOrEqual(m.clientW);
}

export async function besideFlow({ page, cc }: Args): Promise<void> {
  // Invariants: on a desktop column the pane sits right of the option column, tops aligned; the long preview is bounded and wraps; Tab onto an option and Enter on a Preview button switch the pane while every option stays unpicked; the Preview button is what sits at its own centre.
  test.skip(test.info().project.name !== 'desktop', 'the shared pane exists only at the wide breakpoint');
  const card = await previewCard(page, cc, 'beside');
  const pane = next.cardPreviewPane(card);
  await expect(pane).toHaveAttribute('aria-label', 'Preview: Apple');
  const [col, box] = [await optionColumn(card).boundingBox(), await pane.boundingBox()];
  expect(col && box, 'fixture check: both have boxes').toBeTruthy();
  expect(box!.x, 'the pane starts right of the option column').toBeGreaterThanOrEqual(col!.x + col!.width - 0.5);
  expect(Math.abs(box!.y - col!.y), 'tops aligned').toBeLessThanOrEqual(1);
  const pre = pane.locator('[data-preview]');
  await expect(pre).toContainText('QP-LONG-TOP <b>raw</b>');
  await expectBounded(pre);
  await test.info().attach('question-preview-beside', { body: await card.screenshot(), contentType: 'image/png' });

  await next.cardOption(card, 'Apple').focus();
  await page.keyboard.press('Tab');
  await expect(next.cardPreviewToggle(card, 'Apple'), 'Tab order: Apple, then its Preview').toBeFocused();
  await page.keyboard.press('Tab');
  await expect(next.cardOption(card, 'Banana')).toBeFocused();
  await expect(pane, 'Tab onto Banana shows its preview').toHaveAttribute('aria-label', 'Preview: Banana');
  await expect(pane.locator('[data-preview]')).toContainText('QP-MOCK');
  await page.keyboard.press('Shift+Tab');
  await expect(next.cardPreviewToggle(card, 'Apple')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pane).toHaveAttribute('aria-label', 'Preview: Apple');
  await expect(next.cardPreviewToggle(card, 'Apple')).toHaveAttribute('aria-pressed', 'true');
  await expectNothingPicked(card);
  expect(await hitsItself(next.cardPreviewToggle(card, 'Banana')), 'the Preview button sits above the pick layer').toBe(true);
}

export async function narrowFlow({ page, cc }: Args): Promise<void> {
  // Invariant: on a desktop session column narrowed to SESSION_WIDTH_MIN the pane stacks below the option column.
  test.skip(test.info().project.name !== 'desktop', 'the session column is resizable only on desktop');
  const card = await previewCard(page, cc, 'narrow', { width: SESSION_WIDTH_MIN, full: false });
  await expect(page.locator('[data-conversation] [data-session-width]').first(), 'fixture check: the column is at the floor').toHaveAttribute('data-session-width', String(SESSION_WIDTH_MIN));
  const pane = next.cardPreviewPane(card);
  await expect(pane).toBeVisible();
  const [col, box] = [await optionColumn(card).boundingBox(), await pane.boundingBox()];
  expect(box!.y, 'the pane sits below the option column').toBeGreaterThanOrEqual(col!.y + col!.height - 0.5);
  await expectBounded(pane.locator('[data-preview]'));
  await test.info().attach('question-preview-narrow', { body: await card.screenshot(), contentType: 'image/png' });
}

export async function touchFlow({ page, cc }: Args): Promise<void> {
  // Invariants: below the wide breakpoint there is no pane; a real tap on Preview opens that option's preview inside its tile and picks nothing; the Preview button is what sits at its own centre; the inline preview is bounded and wraps; a touch scroll inside it scrolls it and picks nothing.
  test.skip(test.info().project.name === 'desktop', 'the inline preview is the touch layout');
  const card = await previewCard(page, cc, 'touch');
  await expect(next.cardPreviewPane(card)).toHaveCount(0);
  const toggle = next.cardPreviewToggle(card, 'Apple');
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(await hitsItself(toggle), 'the Preview button sits above the pick layer').toBe(true);
  const t = (await toggle.boundingBox())!;
  await page.touchscreen.tap(t.x + t.width / 2, t.y + t.height / 2);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const region = next.cardInlinePreview(card, 'Apple');
  await expect(region).toBeVisible();
  expect(await region.evaluate((r) => !!r.closest('[data-item="question"] div.relative')?.querySelector('[data-option="Apple"]')), 'the preview opened inside Apple\'s tile').toBe(true);
  await expectNothingPicked(card);

  const pre = region.locator('[data-preview]');
  await expectBounded(pre);
  await pre.scrollIntoViewIfNeeded();
  await scrollOver(page, pre, 120);
  await expect.poll(() => pre.evaluate((e) => e.scrollTop), { message: 'the preview scrolled' }).toBeGreaterThan(0);
  await expectNothingPicked(card);
  await test.info().attach('question-preview-touch', { body: await card.screenshot(), contentType: 'image/png' });
}
