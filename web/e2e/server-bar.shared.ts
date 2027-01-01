// The bar of ccs on a page with two real servers behind it: switching keeps every cc as it was, one Back undoes one
// switch, a reload returns to the same place, and on a phone the bar sits in the open menu of whichever cc shows. The
// bodies are shared by the per-project spec files; this module declares no tests.
import type { FrameLocator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { addServer, api, listServers, mcpCall, spawnSession } from './harness/api.ts';
import { bootCc, FIXTURES } from './harness/boot.ts';
import { OWN_NAME } from './harness/env.ts';
import { startServerFront } from './harness/serverFront.ts';
import path from 'node:path';
import { SERVER_NAME_MAX } from '../../shared/servers.ts';

type Args = { page: Page; cc: Cc };
type Ui = Page | FrameLocator;
/** The portal's icon, by the name the harness gives it. */
const HOUSE = new RegExp(`^${OWN_NAME}`);
export const narrow = () => test.info().project.name !== 'desktop';

export const bar = (ui: Ui) => ui.getByRole('navigation', { name: 'Servers' });
export const frameEl = (page: Page, id: string) => page.locator(`iframe[data-server-frame="${id}"]`);
export const serverUi = (page: Page, id: string): FrameLocator => frameEl(page, id).contentFrame();
const portalUi = (page: Page) => page.locator('[data-own-page]');
export const composer = (ui: Ui) => ui.locator('#composer-input');
const menuButton = (ui: Ui) => ui.getByRole('button', { name: /^Open sidebar/ }).filter({ visible: true });
/** The bar as the user finds it: beside the page, or in the menu of the cc `ui`, which it opens. */
export async function openBar(page: Page, ui: Ui) {
  if (!narrow()) return bar(page);
  const inMenu = bar(ui).filter({ visible: true });
  if (!(await inMenu.count())) await menuButton(ui).first().click();
  await expect(inMenu).toBeVisible();
  return inMenu;
}
/** Switches from the cc `from` with the bar's icon `name`; on a phone it then closes the menu the switch leaves open. */
export async function switchTo(page: Page, from: Ui, name: RegExp, to: Ui): Promise<void> {
  await (await openBar(page, from)).getByRole('button', { name }).click();
  if (!narrow()) return;
  await expect(bar(to).filter({ visible: true }), 'the menu of the cc switched to is open').toBeVisible();
  await to.getByRole('button', { name: 'Close' }).filter({ visible: true }).click();
  await expect(bar(to).filter({ visible: true })).toHaveCount(0);
}

export type Two = { other: Cc; lab: { id: string; mount: string }; pi: { id: string; mount: string } };
/** A second cc on the list twice, as "Lab" (directly) and "Pi" (through a front): two servers, one process. */
export async function withTwo(cc: Cc, run: (two: Two) => Promise<void>): Promise<void> {
  const other = await bootCc({ scenario: path.join(FIXTURES, 'scenario-conversation-stream-scroll.json') });
  const front = await startServerFront(other);
  try {
    const lab = await addServer(cc, other, { name: 'Lab', letters: 'La', color: 'teal' });
    const pi = await addServer(cc, front, { name: 'Pi', letters: 'Pi', color: 'pink' });
    await run({ other, lab, pi });
  } finally {
    for (const s of await listServers(cc)) await api(cc, 'DELETE', `/api/servers/${s.id}`);
    await front.close();
    await other.close();
  }
}

const label = (what: string) => `${what}-${test.info().project.name}`;
const hashOf = (page: Page) => new URL(page.url()).hash;
/** The place inside a server's own page. */
const frameHash = (page: Page, id: string) => serverUi(page, id).locator('html').evaluate(() => location.hash);
/** The user edits the address: a new entry at `hash`. */
const goTo = (page: Page, hash: string) => page.evaluate((h) => { location.hash = h; }, hash);
const mark = (ui: Ui) => ui.locator('html').evaluate(() => { (window as any).__mark = true; });
const marked = (ui: Ui) => ui.locator('html').evaluate(() => (window as any).__mark === true);
const setMode = (cc: Cc, sessionId: string, mode: string) => mcpCall(cc, 'set_mode', { sessionId, mode });

export async function keepsEverythingFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async ({ other, lab }) => {
    const mine = await spawnSession(cc, label('keep-portal'));
    const theirs = await spawnSession(other, label('keep-lab'));
    await page.goto(`/#session=${mine.sessionId}`);
    await composer(page).fill('unsent in the portal');
    await mark(page);
    const ui = serverUi(page, lab.id);
    await switchTo(page, page, /^Lab/, ui);
    await goTo(page, `#server/${lab.id}/session=${theirs.sessionId}`);
    await expect(composer(ui)).toBeVisible();
    // Sent with the session open: a page that opens later gets a reply's text once its block ends.
    await mcpCall(other, 'send_prompt', { sessionId: theirs.sessionId, text: 'SCROLL-STREAM' });
    await expect(ui.getByText('stream line 59')).toBeAttached();
    await composer(ui).fill('unsent in Lab');
    const transcript = ui.locator('[data-conversation]');
    await transcript.hover();
    await page.mouse.wheel(0, -600);
    const top = () => transcript.evaluate((s) => Math.round(s.scrollTop));
    let before = -1;
    await expect.poll(async () => { const now = await top(); const still = now === before; before = now; return still; }).toBe(true);
    expect(before, 'fixture check: scrolled up, not at an end').toBeGreaterThan(50);
    expect(await transcript.evaluate((s) => s.scrollHeight - s.clientHeight - s.scrollTop)).toBeGreaterThan(100);
    await mark(ui);

    await switchTo(page, ui, HOUSE, page);
    await expect(composer(page), 'the portal\'s unsent text').toHaveValue('unsent in the portal');
    await expect(frameEl(page, lab.id), 'the server is out of reach').toHaveAttribute('inert', '');
    // Its turn goes on while it is hidden.
    await setMode(other, theirs.sessionId, 'plan');
    await expect(ui.getByText(/STREAM-FRAME-1/)).toBeAttached();
    await setMode(other, theirs.sessionId, 'bypassPermissions');

    await switchTo(page, page, /^Lab/, ui);
    await expect(composer(ui)).toHaveValue('unsent in Lab');
    expect(Math.abs(await top() - before), 'the place read is unchanged').toBeLessThanOrEqual(2);
    await expect(ui.getByText(/STREAM-FRAME-2/)).toBeAttached();
    expect([await marked(ui), await marked(page)], 'neither page reloaded').toEqual([true, true]);
  });
}

export async function backFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async ({ other, lab, pi }) => {
    const mine = await spawnSession(cc, label('back-portal'));
    const theirs = await spawnSession(other, label('back-lab'));
    const inLab = `#server/${lab.id}/session=${theirs.sessionId}`;
    await page.goto(`/#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();
    const a = serverUi(page, lab.id);
    await goTo(page, inLab);
    await expect(composer(a)).toBeVisible();
    await switchTo(page, a, /^Pi/, serverUi(page, pi.id));
    await expect.poll(() => hashOf(page)).toBe(`#server/${pi.id}`);

    await page.goBack();
    await expect(frameEl(page, lab.id), 'one Back undoes the switch').not.toHaveAttribute('inert', '');
    await expect(frameEl(page, pi.id)).toHaveAttribute('inert', '');
    expect(hashOf(page)).toBe(inLab);
    const piHash = await frameHash(page, pi.id);
    await expect(composer(a)).toBeVisible();

    // A view inside the server: Back closes it there, and the next one leaves the server.
    const menu = narrow() ? menuButton(a).first() : null;
    if (menu) await menu.click();
    await a.getByRole('button', { name: 'Settings' }).filter({ visible: true }).first().click();
    await expect(a.locator('main[data-settings-view]')).toBeVisible();
    await expect.poll(() => hashOf(page)).toMatch(new RegExp(`^#server/${lab.id}/settings`));
    await page.goBack();
    await expect(a.locator('main[data-settings-view]')).toHaveCount(0);
    await expect.poll(() => hashOf(page)).toBe(inLab);
    expect(await frameHash(page, pi.id), 'the hidden server did not move').toBe(piHash);
    await page.goBack();
    expect(hashOf(page)).toBe(`#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();
    await expect(frameEl(page, lab.id)).toHaveAttribute('inert', '');
    expect(await frameHash(page, lab.id), 'the server left behind did not move').toBe(`#session=${theirs.sessionId}`);
  });
}

export async function reloadFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async ({ other, lab }) => {
    const mine = await spawnSession(cc, label('reload-portal'));
    const theirs = await spawnSession(other, label('reload-lab'));
    await page.goto(`/#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();
    const ui = serverUi(page, lab.id);
    await page.goto(`/#server/${lab.id}/session=${theirs.sessionId}`);
    await expect(composer(ui)).toBeVisible();
    await composer(ui).fill('unsent before the reload');
    await expect.poll(() => page.evaluate((m) => Object.keys(localStorage).some((k) => k.startsWith(`cc@${m}/:`) && k.includes('draft')), lab.mount), 'the draft is saved').toBe(true);
    await page.reload();
    await expect(composer(ui), 'the server, its session and its unsent text').toHaveValue('unsent before the reload');
    expect(hashOf(page)).toBe(`#server/${lab.id}/session=${theirs.sessionId}`);

    if (narrow()) await menuButton(ui).first().click();
    await ui.getByRole('button', { name: 'Settings' }).filter({ visible: true }).first().click();
    await expect(ui.locator('main[data-settings-view]')).toBeVisible();
    await page.reload();
    await expect(ui.locator('main[data-settings-view]'), 'the server and its Settings').toBeVisible();

    // The portal is where it was before the reloads.
    await switchTo(page, ui, HOUSE, page);
    await expect.poll(() => hashOf(page)).toBe(`#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();

    if (!narrow()) return;
    // The server's page is new after this reload and opens its session by itself, under the menu the switch left open.
    await goTo(page, `#server/${lab.id}/session=${theirs.sessionId}`);
    await expect(composer(ui)).toBeVisible();
    await switchTo(page, ui, HOUSE, page);
    await page.reload();
    await expect(composer(page)).toBeVisible();
    await (await openBar(page, page)).getByRole('button', { name: /^Lab/ }).click();
    await expect(ui.locator('[data-session-header]')).toBeVisible();
    await expect(composer(ui)).toBeAttached();
    expect(await ui.getByRole('dialog').getAttribute('data-state'), 'the menu stays open, and is not closing').toBe('open');
  });
}

/** Every control of the bar in `ui` is hit at its centre and inside the viewport; nothing scrolls sideways. */
async function reachable(page: Page, ui: Ui, scope: ReturnType<typeof bar>): Promise<void> {
  const missed = () => scope.getByRole('button').evaluateAll((els) => els.filter((e) => {
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return !(hit && e.contains(hit)) || r.left < 0 || r.right > innerWidth || r.width < 32 || r.height < 32;
  }).map((e) => e.getAttribute('aria-label')));
  await expect(scope.getByRole('button', { name: HOUSE }), 'the bar has icons').toBeVisible();
  // The menu slides in.
  await expect.poll(missed, 'icons that cannot be tapped').toEqual([]);
  for (const at of [page, ui]) expect(await at.locator('html').evaluate((h) => h.scrollWidth - h.clientWidth), 'no sideways scroll').toBeLessThanOrEqual(0);
}

export async function placementFlow({ page, cc }: Args): Promise<void> {
  const mine = await spawnSession(cc, label('place-portal'));
  await page.goto(`/#session=${mine.sessionId}`);
  await expect(composer(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => fetch('/api/servers').then((r) => r.json()).then((d) => d.servers.length))).toBe(0);
  await expect(bar(page), 'no server, no bar').toHaveCount(0);
  await withTwo(cc, async ({ other, lab }) => {
    const theirs = await spawnSession(other, label('place-lab'));
    const ui = serverUi(page, lab.id);
    if (!narrow()) {
      await expect(bar(page), 'the bar comes without a reload').toBeVisible();
      await reachable(page, page, bar(page));
      const box = (await bar(page).boundingBox())!;
      expect(box.x).toBe(0);
      expect((await portalUi(page).boundingBox())!.x, 'the page starts where the bar ends').toBeCloseTo(box.width, 0);
      await bar(page).getByRole('button', { name: /^Lab/ }).click();
      await expect(ui.locator('[data-sidebar-footer]')).toBeVisible();
      await expect(bar(ui), 'a server draws no bar of its own').toHaveCount(0);
      return;
    }
    await expect.poll(async () => (await listServers(cc)).length).toBe(2);
    await expect(bar(page), 'at rest a phone shows no bar').toHaveCount(0);
    const inPortal = await openBar(page, page);
    await reachable(page, page, inPortal);
    const list = page.getByRole('dialog').locator('[data-sidebar-footer]');
    await expect(list, 'the list is beside it').toBeVisible();
    const x = (await inPortal.boundingBox())!;
    await inPortal.getByRole('button', { name: /^Lab/ }).click();

    const inLab = bar(ui).filter({ visible: true });
    await expect(inLab, 'the server\'s own menu opens with the bar').toBeVisible();
    await expect(inLab.getByRole('button', { name: /^Lab/ })).toHaveAttribute('aria-current', 'true');
    await reachable(page, ui, inLab);
    expect((await inLab.boundingBox())!, 'the bar stays in place through the switch').toEqual(x);
    // A pick in the server's list closes the menu; at rest there is no bar here either.
    await ui.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await expect(inLab).toHaveCount(0);
    await goTo(page, `#server/${lab.id}/session=${theirs.sessionId}`);
    await expect(composer(ui)).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
  });
}

export async function totalFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async () => {
    const asks = await spawnSession(cc, label('total'));
    await mcpCall(cc, 'send_prompt', { sessionId: asks.sessionId, text: 'QA-ASK' });
    await page.goto('/');
    const waiting = async () => Number(/(\d+) waiting/.exec((await (narrow() ? menuButton(page).first() : bar(page).getByRole('button', { name: HOUSE })).getAttribute('aria-label')) ?? '')?.[1] ?? 0);
    await expect.poll(waiting, 'what waits in the portal is counted').toBeGreaterThan(0);
    await api(cc, 'DELETE', `/api/instances/${asks.id}`);
    await expect.poll(waiting, 'and no longer once it is gone').toBe(0);
  });
}

/** Makes the health answer at `path` that of a headless run's cc: held to `sessionId`, read-only. Resolves the answer once `after` has. */
const focusHealth = (page: Page, path: string, sessionId: string, after: Promise<unknown> = Promise.resolve()) =>
  page.route((url) => url.pathname === path, async (route) => {
    const res = await route.fetch();
    await after;
    await route.fulfill({ response: res, json: { ...(await res.json()), uiMode: 'view', focus: { sessionId } } });
  });

export async function focusedServerFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async ({ other, lab }) => {
    const mine = await spawnSession(cc, label('focus-portal'));
    const theirs = await spawnSession(other, label('focus-lab'));
    await focusHealth(page, `${lab.mount}/api/health`, theirs.sessionId);
    await page.goto(`/#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();
    const ui = serverUi(page, lab.id);
    await (await openBar(page, page)).getByRole('button', { name: /^Lab/ }).click();
    await expect(ui.locator('[data-session-header]'), 'its one session').toBeVisible();
    await expect(frameEl(page, lab.id)).not.toHaveAttribute('inert', '');
    await expect.poll(() => hashOf(page), 'its place reaches the address').toBe(`#server/${lab.id}/session=${theirs.sessionId}`);
    await expect(ui.locator('[data-sidebar]'), 'no list').toHaveCount(0);

    // On a phone the switch leaves its menu open: the bar is there, with the portal's own +, though this cc is read-only.
    if (narrow()) expect(await ui.getByRole('dialog').getAttribute('data-state'), 'the menu stays open, and is not closing').toBe('open');
    const inLab = narrow() ? bar(ui).filter({ visible: true }) : bar(page);
    await reachable(page, ui, inLab);
    await expect(inLab.getByRole('button', { name: 'Manage servers' })).toBeVisible();
    await inLab.getByRole('button', { name: HOUSE }).click();
    await expect(frameEl(page, lab.id)).toHaveAttribute('inert', '');
    expect(hashOf(page)).toBe(`#session=${mine.sessionId}`);
    await page.goBack();
    await expect(frameEl(page, lab.id), 'Back returns to it').not.toHaveAttribute('inert', '');
    await expect(ui.locator('[data-session-header]')).toBeVisible();
  });
}

export async function focusedPortalFlow({ page, cc }: Args): Promise<void> {
  await withTwo(cc, async ({ lab }) => {
    const mine = await spawnSession(cc, label('focus-own'));
    let learn = () => {};
    await focusHealth(page, '/api/health', mine.sessionId, new Promise<void>((r) => { learn = r; }));
    await page.goto(`/#server/${lab.id}`);
    await expect(frameEl(page, lab.id), 'fixture check: a server shows before the focus is known').not.toHaveAttribute('inert', '');
    learn();
    await expect(page.locator('iframe[data-server-frame]')).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await expect(portalUi(page).locator('[data-session-header]'), 'the one session it holds').toBeVisible();
    await expect(menuButton(page)).toHaveCount(0);
    expect(hashOf(page)).not.toContain('#server/');
    await goTo(page, `#server/${lab.id}`);
    await expect.poll(() => hashOf(page), 'an address opens no server').not.toContain('#server/');
    await expect(page.locator('iframe[data-server-frame]')).toHaveCount(0);
  });
}

/** A name can be one unbroken word of the full length. Invariant: it can be read, whole, wherever the bar stands. */
export async function longNameFlow({ page, cc }: Args): Promise<void> {
  const name = 'W'.repeat(SERVER_NAME_MAX);
  await withTwo(cc, async () => {
    try {
      expect((await api(cc, 'PUT', '/api/servers/name', { name })).status, 'fixture check').toBe(200);
      await page.goto('/');
      const house = (await openBar(page, page)).getByRole('button', { name });
      await expect(house).toBeVisible();
      for (let i = 0; i < 60 && !(await house.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab');
      await expect(house, 'reached with the keyboard').toBeFocused();
      const tip = page.locator('[data-slot="tooltip-content"]');
      await expect(tip).toBeVisible();
      await expect(tip).toContainText(name);
      await expect.poll(() => tip.evaluate((e) => e.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length)).toBe(0);
      const cut = await tip.evaluate((e) => {
        const r = e.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(e.firstChild!);
        const t = text.getBoundingClientRect();
        return { left: Math.min(0, r.left), right: Math.max(0, r.right - innerWidth), text: Math.max(0, t.right - r.right, r.left - t.left) };
      });
      expect(cut, 'the tooltip sticks out of the window, or its text out of it').toEqual({ left: 0, right: 0, text: 0 });
      await test.info().attach('long-name-tooltip', { body: await page.screenshot(), contentType: 'image/png' });
    } finally { await api(cc, 'PUT', '/api/servers/name', { name: '' }); }
  });
}
