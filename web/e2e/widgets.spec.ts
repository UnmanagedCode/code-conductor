// A plugin's chat widget in a real browser, with the page-less probe plugin
// (fixtures/widget-plugin): asked, answered, reloaded and replayed; its box at each
// fit; and what is left when its plugin is disabled.
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { createProject, mcpCall, spawnSession } from './harness/api.ts';
import { FIXTURES } from './harness/boot.ts';
import { resumeSeeded, type SeedRecord } from './harness/lineage.ts';
import { ASK_TOOL, askTurn, installWidgetPlugin, setWidgetPlugin, widget, widgetPage, WIDGET_PLUGIN } from './harness/widgetPlugin.ts';
import { next } from './flows/ui.ts';
import { WIDGET_WIDTH } from '../../shared/widget.ts';

const SCENARIO = path.join(FIXTURES, 'scenario-widgets.json');
/** The id scenario-widgets.json gives its `ask` call. */
const CALL = 'toolu_widget';

// Headless Chromium hides scrollbars; the cap's effect on a widget's width needs classic ones.
test.use({ ccOptions: { server: 'widgets', scenario: SCENARIO }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test.beforeAll(async ({ cc }) => { await installWidgetPlugin(cc); });

const label = (what: string) => `widget-${what}-${test.info().project.name}`;

/** Resumes a session whose file holds `records`, and opens it. */
async function openRecorded(page: Page, cc: Cc, what: string, publicId: string, records: SeedRecord[]): Promise<void> {
  const project = label(what);
  await createProject(cc, project);
  const inst = await resumeSeeded(cc, project, publicId, [{ id: `${publicId}-0000-4000-8000-000000000001`, reason: 'initial', records }]);
  await next.open(page);
  await (await next.sessionRow(page, project, inst.sessionId)).click();
  await expect(next.userMessages(page).first()).toBeVisible();
}

const box = (l: Locator) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { width: r.width, height: r.height }; });
const inner = (w: Locator) => w.locator('[data-widget-inner]');
const body = (w: Locator) => w.locator('[data-widget-body]');
/** The viewport the widget's own page lays out in. */
const pageSize = (w: Locator) => widgetPage(w).locator('html').evaluate(() => ({ width: innerWidth, height: innerHeight }));

test('the scenario\'s tool result is what the real tool returns through cc', async ({ cc }) => {
  // Invariant: the recorded `ask` result the other tests replay is the real bridge's answer to the same call.
  const { sessionId } = await spawnSession(cc, label('real'));
  const frames = (JSON.parse(fs.readFileSync(SCENARIO, 'utf8')).turns as { emit: any[] }[]).flatMap((t) => t.emit);
  const blocks = frames.flatMap((f) => (Array.isArray(f.message?.content) ? f.message.content : []));
  const call = blocks.find((b) => b.type === 'tool_use' && b.id === CALL);
  const recorded = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === CALL);
  expect(call.name).toBe(ASK_TOOL);
  const real = await mcpCall(cc, `${WIDGET_PLUGIN}__ask`, call.input, sessionId);
  expect(real.isError ?? false, JSON.stringify(real)).toBe(false);
  expect(real.content).toEqual(recorded.content);
});

test('a question asked through a widget is answered with a click, and still reads answered after a reload', async ({ page, cc }) => {
  // Invariant: the page of a plugin with no frontend shows in the chat with the tool card closed; a click sends the
  // answer as the user's own message; the page then shows it, and shows it again after a page reload.
  const project = label('ask');
  await createProject(cc, project);
  await next.open(page);
  await next.startSessionIn(page, project);
  await next.sendPrompt(page, 'WIDGET-ASK');
  const w = widget(page, CALL);
  await expect(widgetPage(w).getByRole('button', { name: 'yes' })).toBeVisible();
  await expect(page.getByText('Asked the user:'), 'the tool card stays closed').toBeHidden();
  await expect(next.turnEnds(page)).toHaveCount(1);

  await widgetPage(w).getByRole('button', { name: 'yes' }).click();
  await expect(next.userMessages(page)).toHaveCount(2);
  await expect(next.lastUserMessage(page).locator('[data-user-text]')).toHaveText('yes');
  await expect(widgetPage(w).getByText('Answered: yes')).toBeVisible();

  await page.reload();
  await expect(widgetPage(w).getByText('Answered: yes')).toBeVisible();
  await expect(next.lastUserMessage(page).locator('[data-user-text]')).toHaveText('yes');
});

test('a widget and its answer come back from the session file', async ({ page, cc }) => {
  // Invariant: a session replayed from disk shows the widget with the reply its file records.
  await openRecorded(page, cc, 'replay', '3d6e0001', askTurn('toolu_rec', 'Ship it?', { fit: 'stretch', height: 90 }, 'no'));
  await expect(widgetPage(widget(page, 'toolu_rec')).getByText('Answered: no')).toBeVisible();
});

test('each fit gives the box it names, and the cap holds until the reader expands the widget', async ({ page, cc }) => {
  await openRecorded(page, cc, 'fits', '3d6e0002', [
    ...askTurn('toolu_stretch', 'Stretch', { fit: 'stretch', height: 120 }),
    ...askTurn('toolu_fixed', 'Fixed', { fit: 'fixed', width: 1000, height: 100 }),
    ...askTurn('toolu_scale', 'Scale', { fit: 'scale', width: 1600, height: 400 }),
    ...askTurn('toolu_small', 'Small', { fit: 'scale', width: 200, height: 100 }),
    ...askTurn('toolu_tall', 'Tall', { fit: 'stretch', height: 900 }),
  ]);
  const at = async (id: string) => {
    const w = widget(page, id);
    await w.scrollIntoViewIfNeeded();
    await expect(widgetPage(w).getByRole('button', { name: 'yes' })).toBeAttached();
    return w;
  };
  // Invariant: `stretch` is as wide as the chat gives it, at its own height.
  const stretch = await at('toolu_stretch');
  const chat = (await box(body(stretch))).width;
  expect(await box(inner(stretch))).toEqual({ width: chat, height: 120 });
  expect(Math.abs((await pageSize(stretch)).width - chat)).toBeLessThanOrEqual(1);
  // Invariant: `fixed` keeps its size; where the chat is narrower it scrolls inside its own box, never the page.
  const fixed = await at('toolu_fixed');
  expect(await box(inner(fixed))).toEqual({ width: 1000, height: 100 });
  expect((await box(body(fixed))).width).toBeLessThanOrEqual(chat);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Invariant: `scale` shrinks the whole page to the chat's width at its own ratio, and the page still lays out at its size.
  const scale = await at('toolu_scale');
  expect(chat, 'fixture check: narrower than the declared width').toBeLessThan(1600);
  const scaled = await box(inner(scale));
  expect(scaled.width).toBeCloseTo(chat, 0);
  expect(scaled.height).toBeCloseTo(chat / 4, 0);
  await expect.poll(async () => Math.abs((await box(scale.locator('iframe'))).width - scaled.width)).toBeLessThanOrEqual(1);
  expect(await pageSize(scale)).toEqual({ width: 1600, height: 400 });
  // Invariant: `scale` never enlarges.
  expect(await box(inner(await at('toolu_small')))).toEqual({ width: 200, height: 100 });
  // Invariant: a widget taller than the cap is cut to it, in a box that scrolls, until the reader expands it, and can be cut again.
  const tall = await at('toolu_tall');
  expect((await box(inner(tall))).height).toBe(900);
  const capped = (await box(body(tall))).height;
  expect(capped).toBeLessThan(900);
  await tall.getByRole('button', { name: 'Expand widget' }).click();
  await expect.poll(async () => (await box(body(tall))).height).toBe(900);
  await tall.getByRole('button', { name: 'Collapse widget' }).click();
  await expect.poll(async () => (await box(body(tall))).height).toBe(capped);
});

test('a scale widget is capped by its height at the chat\'s full width, whatever a scrollbar would take', async ({ page, cc }) => {
  const FILL = askTurn('toolu_fill', 'Fill', { fit: 'stretch', height: 900 });
  const at = async (id: string) => {
    const w = widget(page, id);
    await w.scrollIntoViewIfNeeded();
    await expect(widgetPage(w).getByRole('button', { name: 'yes' })).toBeAttached();
    return w;
  };
  const measure = (w: Locator) => body(w).evaluate((e) => ({
    height: e.getBoundingClientRect().height, scrollbar: (e as HTMLElement).offsetWidth - e.clientWidth, hidden: e.scrollHeight - e.clientHeight,
  }));
  /** The inner box's sizes over some frames, each once. */
  const sizes = (w: Locator) => inner(w).evaluate(async (e) => {
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      await new Promise(requestAnimationFrame);
      const r = e.getBoundingClientRect();
      seen.add(`${r.width}x${r.height}`);
    }
    return [...seen];
  });

  // The cap and the chat's width, read off a widget that does not scale.
  await openRecorded(page, cc, 'cap-probe', '3d6e0004', FILL);
  const probe = await at('toolu_fill');
  const cap = (await measure(probe)).height;
  const chat = (await box(body(probe))).width;
  const width = Math.min(WIDGET_WIDTH.max, Math.round(chat * 2));
  if (test.info().project.name === 'desktop') {
    // Invariant: a capped widget that does not scale keeps its scrollbar.
    expect((await measure(probe)).scrollbar).toBeGreaterThan(0);
  }

  const above = Math.round((cap + 3) * width / chat);
  const below = Math.round((cap - 3) * width / chat);
  await openRecorded(page, cc, 'cap', '3d6e0005', [...FILL,
    ...askTurn('toolu_above', 'Above', { fit: 'scale', width, height: above }),
    ...askTurn('toolu_below', 'Below', { fit: 'scale', width, height: below }),
  ]);
  expect((cap + 3) * (chat - 15) / chat, 'fixture check: a classic scrollbar would shrink it under the cap').toBeLessThan(cap);

  // Invariant: over the cap at the full width, it is cut to the cap and scrolls, at the full width's scale, until expanded; its size settles.
  const a = await at('toolu_above');
  await expect(a.getByRole('button', { name: 'Expand widget' })).toBeVisible();
  const cut = await measure(a);
  expect(cut.height).toBe(cap);
  expect(cut.hidden).toBeGreaterThan(0);
  expect(cut.scrollbar, 'none lies over the widget').toBe(0);
  const full = await box(inner(a));
  expect(Math.abs(full.width - chat)).toBeLessThanOrEqual(1);
  expect(Math.abs(full.height - above * chat / width)).toBeLessThanOrEqual(1);
  expect(await sizes(a)).toHaveLength(1);
  await a.getByRole('button', { name: 'Expand widget' }).click();
  await expect.poll(async () => (await measure(a)).hidden).toBe(0);
  expect(await box(inner(a))).toEqual(full);

  // Invariant: under the cap it fills the chat's width whole, with no scrollbar and nothing to expand.
  const b = await at('toolu_below');
  await expect(b.getByRole('button', { name: 'Expand widget' })).toHaveCount(0);
  const whole = await measure(b);
  expect(whole.scrollbar).toBe(0);
  expect(whole.hidden).toBe(0);
  expect(whole.height).toBeLessThan(cap);
  expect(Math.abs((await box(inner(b))).width - chat)).toBeLessThanOrEqual(1);
  expect(await sizes(b)).toHaveLength(1);
});

test('with its plugin disabled only the tool card is left', async ({ page, cc }) => {
  // Invariant: a widget of a disabled plugin takes no space and opens no frame; the call and the rest of the chat still show.
  await setWidgetPlugin(cc, 'disable');
  try {
    await openRecorded(page, cc, 'off', '3d6e0003', askTurn('toolu_off', 'Still there?', { fit: 'stretch', height: 90 }));
    await expect(next.lastAssistantMessage(page)).toContainText('toolu_off asked');
    await expect(widget(page, 'toolu_off')).toHaveCount(0);
    await expect(page.locator('[data-conversation] iframe')).toHaveCount(0);
    await expect(page.locator('[data-conversation]').getByText(/1 action/)).toBeVisible();
  } finally {
    await setWidgetPlugin(cc, 'enable');
  }
});
