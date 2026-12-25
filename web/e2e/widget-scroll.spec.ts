// Chat widgets and the reader's place in the transcript: a widget holds its space
// before its page loads, a far one loads nothing, and older history arriving above
// leaves a loaded one alone.
import type { Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { createProject } from './harness/api.ts';
import { resumeSeeded, seedTurns, type SeedSegment } from './harness/lineage.ts';
import { askTurn, installWidgetPlugin, widget, widgetNonce, widgetPage } from './harness/widgetPlugin.ts';
import { bringTo, offsetFromTop } from './flows/stickyPin.ts';
import { next } from './flows/ui.ts';

// A two-event snapshot tail, so older history pages in through lineage-events.
test.use({ ccOptions: { server: 'widget-scroll', env: { ORCH_SNAPSHOT_TAIL: '2' } } });
test.beforeAll(async ({ cc }) => { await installWidgetPlugin(cc); });

const BOX = { fit: 'stretch', height: 200 } as const;

async function openSeeded(page: Page, cc: Cc, what: string, publicId: string, segments: Omit<SeedSegment, 'id'>[]): Promise<void> {
  const project = `widget-scroll-${what}-${test.info().project.name}`;
  await createProject(cc, project);
  const inst = await resumeSeeded(cc, project, publicId, segments.map((s, i) => ({ ...s, id: `${publicId}-0000-4000-8000-00000000000${i + 1}` })));
  await next.open(page);
  await (await next.sessionRow(page, project, inst.sessionId)).click();
  await expect(next.userMessages(page).first()).toBeVisible();
}

test('loading a widget moves nothing on screen', async ({ page, cc }) => {
  // Invariant: the text being read below a widget stays where it is while the widget's page loads and appears.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/plugins/widget-plugin/widget/**', async (route) => { await held; await route.continue(); });
  await openSeeded(page, cc, 'load', '7a5c0001', [{ reason: 'initial', records: [...seedTurns('before', 10), ...askTurn('toolu_w', 'Ready?', BOX), ...seedTurns('after', 10)] }]);
  const transcript = next.transcript(page);
  const anchor = next.userMessages(page).filter({ hasText: /^after prompt 0$/ });
  await bringTo(transcript, anchor, 300);
  const w = widget(page, 'toolu_w');
  await expect(w.locator('iframe'), 'fixture check: its frame is loading').toHaveCount(1);
  const before = await offsetFromTop(transcript, anchor);
  release();
  await expect(widgetPage(w).getByRole('button', { name: 'yes' })).toBeVisible();
  expect(Math.abs(await offsetFromTop(transcript, anchor) - before)).toBeLessThanOrEqual(1);
});

test('a widget far from the reader has no frame until they scroll near it', async ({ page, cc }) => {
  // Invariant: a widget out of reach costs no page load, and loads by itself once the reader comes near.
  await openSeeded(page, cc, 'far', '7a5c0002', [{ reason: 'initial', records: [...askTurn('toolu_w', 'Ready?', BOX), ...seedTurns('after', 40)] }]);
  const w = widget(page, 'toolu_w');
  await expect(w).toBeAttached();
  const transcript = next.transcript(page);
  expect(await offsetFromTop(transcript, w), 'fixture check: the widget is far above the reader').toBeLessThan(-1500);
  // The last prompt is painted and measured; the observer has had its first say by the frames after that.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect(w.locator('iframe')).toHaveCount(0);
  await bringTo(transcript, w, 50);
  await expect(widgetPage(w).getByRole('button', { name: 'yes' })).toBeVisible();
});

test('older history arriving above does not reload a loaded widget', async ({ page, cc }) => {
  // Invariant: the same page load goes on through a prepended history page.
  await openSeeded(page, cc, 'older', '7a5c0003', [
    { reason: 'initial', records: seedTurns('older', 25) },
    { reason: 'renew', records: [...askTurn('toolu_w', 'Ready?', BOX), ...seedTurns('after', 15)] },
  ]);
  const transcript = next.transcript(page);
  const w = widget(page, 'toolu_w');
  const older = next.userMessages(page).filter({ hasText: /^older prompt/ });
  let release: (() => void) | null = null;
  await page.route('**/lineage-events*', async (route) => {
    await new Promise<void>((r) => { release = r; });
    await route.continue();
  });
  await bringTo(transcript, w, 0);
  const nonce = await widgetNonce(w);
  await expect(older, 'fixture check: the older page is not in yet').toHaveCount(0);
  await transcript.evaluate((s) => { s.scrollTop = 0; });
  await expect.poll(() => release !== null, { message: 'scrolling up asked for the older page' }).toBe(true);
  release!();
  await expect(older.first()).toBeAttached();
  expect(await widgetNonce(w)).toBe(nonce);
});
