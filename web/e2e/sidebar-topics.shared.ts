// Conductor topics in a real browser, what happy-dom can't measure: the header switcher's popover (desktop) and bottom
// sheet (phone) and the Conductor menu with its Move to topic submenu all inside the viewport; focus after New topic…
// from that submenu; and a tap on the new topic's toast over the phone drawer. The bodies are shared by the
// per-project spec files; this module declares no tests.
import type { Locator, Page } from '@playwright/test';
import { api } from './harness/api.ts';
import { expect, test, type Cc } from './harness/fixtures.ts';
import { insts, spawnConductor, type FleetInst } from './flows/fleet.ts';
import type { TopicsDoc } from '../../shared/wireRows.ts';
import { next, nextSidebar } from './flows/ui.ts';

type Ctx = { page: Page; cc: Cc };
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Seeded = { alpha: string; beta: string; inAlpha: FleetInst; inBeta: FleetInst; inOther: FleetInst };

const ALPHA = 'Alpha topic';
const BETA = 'Beta topic';

/**
 * Two topics and three live conductors: one filed under each topic, one left in Other. A spec file's tests share one
 * server, so what an earlier test seeded is reused.
 */
async function seed(cc: Cc): Promise<Seeded> {
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const doc = async () => (await api<TopicsDoc>(cc, 'GET', '/api/topics')).body;
  const topic = async (name: string, color: string) => {
    const have = (await doc()).topics.find((t) => t.name === name);
    if (have) return have.id;
    const r = await api(cc, 'POST', '/api/topics', { name, color });
    expect(r.status, `POST /api/topics ${name}: ${JSON.stringify(r.body)}`).toBe(201);
    return r.body.topic.id as string;
  };
  const alpha = await topic(ALPHA, 'orange');
  const beta = await topic(BETA, 'teal');
  const filed = async (t: string | null): Promise<FleetInst> => {
    const { members } = await doc();
    const live = (await insts(cc)).find((i) => (i as FleetInst & { project?: string }).project === '.conduct' && i.status === 'idle'
      && (members[i.sessionId]?.topic ?? null) === t);
    if (live) return live;
    const c = await spawnConductor(cc, true);
    if (t) {
      const r = await api(cc, 'PUT', `/api/topics/members/${c.sessionId}`, { topic: t });
      expect(r.status, `PUT member ${c.sessionId}: ${JSON.stringify(r.body)}`).toBe(200);
    }
    return c;
  };
  return { alpha, beta, inAlpha: await filed(alpha), inBeta: await filed(beta), inOther: await filed(null) };
}

/** Deletes the topic named `name`, if there is one: a spec file's tests share one server. */
async function dropTopic(cc: Cc, name: string): Promise<void> {
  const topic = (await api<TopicsDoc>(cc, 'GET', '/api/topics')).body.topics.find((t) => t.name === name);
  if (topic) await api(cc, 'DELETE', `/api/topics/${topic.id}`);
}

/** Resolves once `l`'s box has held still for a few frames (a toast slides in by CSS transition). */
const atRest = (l: Locator) => l.evaluate((e) => new Promise<void>((done) => {
  let last = '';
  let same = 0;
  const tick = () => {
    const now = JSON.stringify(e.getBoundingClientRect());
    same = now === last ? same + 1 : 0;
    last = now;
    if (same >= 5) done(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));

/** Waits out the open animations (zoom, slide) under `l`, so a rect is the resting one. */
const settled = (l: Locator) => l.evaluate((e) => Promise.all(e.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined)))).then(() => undefined);

const rectOf = (l: Locator): Promise<Rect> => l.evaluate((e) => {
  const r = e.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
});

/** Every row of `container` (menu rows of any kind) that has no size, leaves the viewport or its own menu, or is not hit at its centre. */
async function rowViolations(container: Locator): Promise<string[]> {
  await settled(container);
  return container.evaluate((box) => {
    const bad: string[] = [];
    const br = box.getBoundingClientRect();
    if (br.left < -0.5 || br.top < -0.5 || br.right > innerWidth + 0.5 || br.bottom > innerHeight + 0.5) bad.push(`container outside the viewport ${JSON.stringify(br)}`);
    for (const item of box.querySelectorAll<HTMLElement>('[role^="menuitem"]')) {
      if (!item.getClientRects().length) continue;
      const name = item.textContent!.trim();
      item.scrollIntoView({ block: 'nearest' });
      const r = item.getBoundingClientRect();
      // A submenu may render inside its parent menu's DOM: a row is measured against the menu that holds it.
      const b = (item.closest('[role="menu"]') ?? box).getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) { bad.push(`${name}: no size`); continue; }
      if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) bad.push(`${name}: outside the viewport ${JSON.stringify(r)}`);
      if (r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5) bad.push(`${name}: outside its container ${JSON.stringify({ r, b })}`);
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      if (!hit || !(hit === item || item.contains(hit))) bad.push(`${name}: not hit at its centre`);
    }
    return bad;
  });
}

const tapCentre = async (page: Page, l: Locator) => {
  const r = await rectOf(l);
  await page.touchscreen.tap(r.left + r.width / 2, r.top + r.height / 2);
};

// Invariant: the popover opens just under the switcher, aligned to its left edge, wholly inside the viewport, with
// every scope row visible, uncut and hit at its centre.
export async function popoverFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  await seed(cc);
  await next.open(page);
  await next.lens(page, 'conductors');
  const trigger = nextSidebar(page).getByRole('button', { name: 'Switch topic' });
  await trigger.click();
  const pop = page.locator('[data-topic-popover]');
  await expect(pop).toBeVisible();
  // Positive control: the list holds All, both topics, Other and New topic.
  await expect(pop.getByRole('menuitemradio')).toHaveCount(4);
  await expect(pop.getByRole('menuitem', { name: 'New topic' })).toHaveCount(1);
  await settled(pop);
  const t = await rectOf(trigger);
  const p = await rectOf(pop);
  const ctx = JSON.stringify({ t, p });
  expect(p.top - t.bottom, `the popover sits just under the switcher: ${ctx}`).toBeGreaterThanOrEqual(0);
  expect(p.top - t.bottom, `the popover sits just under the switcher: ${ctx}`).toBeLessThanOrEqual(10);
  expect(Math.abs(p.left - t.left), `the popover aligns to the switcher's left edge: ${ctx}`).toBeLessThanOrEqual(1);
  expect(await rowViolations(pop)).toEqual([]);
}

// Invariant: with the conductor list scrolled to its end on a short viewport, the last conductor's menu and its Move
// to topic submenu fit the viewport, every item uncut and hit at its centre.
export async function conductorMenuFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  const s = await seed(cc);
  await page.setViewportSize({ width: 1280, height: 520 });
  await next.open(page);
  await next.lens(page, 'conductors');
  const sb = nextSidebar(page);
  for (const c of [s.inAlpha, s.inBeta, s.inOther]) await expect(sb.locator(`[data-conductor="${c.sessionId}"]`)).toHaveCount(1);
  await sb.locator('[data-sidebar-body]').evaluate((b) => { b.scrollTop = b.scrollHeight; });
  const last = sb.locator('[data-conductor-list] [data-conductor]').last();
  const row = last.locator(':scope > [data-row]');
  await row.hover();
  await row.getByRole('button', { name: 'Conductor menu' }).click();
  const menus = page.locator('[role="menu"]:visible');
  await expect(menus).toHaveCount(1);
  await page.getByRole('menuitem', { name: 'Move to topic' }).click();
  await expect(menus).toHaveCount(2);
  await expect(page.getByRole('menuitemradio')).toHaveCount(3);
  await expect(page.getByRole('menuitem', { name: 'New topic…' })).toHaveCount(1);
  for (const m of await menus.all()) expect(await rowViolations(m)).toEqual([]);
}

// Invariant: on a phone the switcher opens a bottom sheet flush with the viewport's bottom and full width, every
// scope row inside it; a row tap switches the scope and leaves the sidebar drawer open.
export async function sheetFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  await seed(cc);
  await next.open(page);
  await next.lens(page, 'conductors');
  const sb = nextSidebar(page);
  await tapCentre(page, sb.getByRole('button', { name: 'Switch topic' }));
  const sheet = page.locator('[data-topic-sheet]');
  await expect(sheet).toBeVisible();
  await expect(page.locator('[data-topic-popover]')).toHaveCount(0);
  await expect(sheet.getByRole('menuitemradio')).toHaveCount(4);
  await settled(sheet);
  const r = await rectOf(sheet);
  const [vw, vh] = await page.evaluate(() => [innerWidth, innerHeight]);
  expect(Math.abs(r.bottom - vh), `the sheet sits on the viewport's bottom: ${JSON.stringify(r)} vs ${vh}`).toBeLessThanOrEqual(1);
  expect(Math.abs(r.width - vw), `the sheet spans the viewport: ${JSON.stringify(r)} vs ${vw}`).toBeLessThanOrEqual(1);
  expect(Math.abs(r.left), 'the sheet starts at the left edge').toBeLessThanOrEqual(1);
  expect(await rowViolations(sheet)).toEqual([]);
  await tapCentre(page, sheet.getByRole('menuitemradio', { name: new RegExp(ALPHA) }));
  await expect(sheet).toHaveCount(0);
  await expect(sb.getByRole('heading', { level: 1 })).toHaveText(ALPHA);
  expect(await next.drawerOpen(page), 'the drawer stays open after a pick').toBe(true);
}

// Invariant: on a phone the Conductor menu's Move to topic drills in place: one menu, its topic rows inside it and
// the viewport, the parent's other items hidden.
export async function drillFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  const s = await seed(cc);
  await next.open(page);
  await next.lens(page, 'conductors');
  const sb = nextSidebar(page);
  const row = sb.locator(`[data-conductor="${s.inOther.sessionId}"] > [data-row]`);
  await tapCentre(page, row.getByRole('button', { name: 'Conductor menu' }));
  const menus = page.locator('[role="menu"]:visible');
  await expect(menus).toHaveCount(1);
  await tapCentre(page, page.getByRole('menuitem', { name: 'Move to topic' }));
  await expect(page.getByRole('menuitemradio')).toHaveCount(3);
  await expect(menus).toHaveCount(1);
  await expect(page.getByRole('menuitem', { name: 'Park' })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'New topic…' })).toHaveCount(1);
  expect(await rowViolations(menus.first())).toEqual([]);
}

// Invariant: New topic… picked in the floating Move to topic submenu opens the dialog with the name field focused;
// Escape returns focus to the conductor's ⋮, and the page takes clicks again.
export async function newTopicFocusFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  const s = await seed(cc);
  await next.open(page);
  await next.lens(page, 'conductors');
  const sb = nextSidebar(page);
  const row = sb.locator(`[data-conductor="${s.inOther.sessionId}"] > [data-row]`);
  const kebab = row.getByRole('button', { name: 'Conductor menu' });
  await row.hover();
  await kebab.click();
  await page.getByRole('menuitem', { name: 'Move to topic' }).click();
  await page.getByRole('menuitem', { name: 'New topic…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New topic' });
  await expect(dialog.getByLabel('Topic name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(kebab).toBeFocused();
  await sb.getByRole('button', { name: 'Switch topic' }).click();
  await expect(page.locator('[data-topic-popover]')).toBeVisible();
}

// Invariant: on a phone, New topic… from the drilled submenu creates the topic over the open drawer, and a real tap on
// the toast's Switch reaches it: the scope becomes the topic and the drawer stays open.
export async function newTopicPhoneFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(90_000);
  const s = await seed(cc);
  const name = `Tapped ${test.info().project.name} topic`;
  try {
    await next.open(page);
    await next.lens(page, 'conductors');
    const sb = nextSidebar(page);
    const row = sb.locator(`[data-conductor="${s.inOther.sessionId}"] > [data-row]`);
    await tapCentre(page, row.getByRole('button', { name: 'Conductor menu' }));
    await tapCentre(page, page.getByRole('menuitem', { name: 'Move to topic' }));
    await tapCentre(page, page.getByRole('menuitem', { name: 'New topic…' }));
    const dialog = page.getByRole('dialog', { name: 'New topic' });
    await dialog.getByLabel('Topic name').fill(name);
    await dialog.getByRole('button', { name: 'Create' }).tap();
    await expect(dialog).toHaveCount(0);
    const button = page.locator('[data-sonner-toast]').getByRole('button', { name: 'Switch' });
    await expect(button).toBeVisible();
    await atRest(button);
    expect(await next.drawerOpen(page), 'fixture: the drawer is open under the toast').toBe(true);
    await tapCentre(page, button);
    await expect(sb.getByRole('heading', { level: 1 })).toHaveText(name);
    expect(await next.drawerOpen(page), 'the drawer stays open after the tap on the toast').toBe(true);
  } finally {
    await dropTopic(cc, name);
  }
}
