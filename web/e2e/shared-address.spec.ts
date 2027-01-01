// Two ccs on one address: the portal at the root and the other (A) under /servers/<id>/, where the portal forwards to it,
// both framed by one same-origin host page. They share the browser's storage and
// its notification tray; only a real browser has a storage event between frames, a tray, and one service worker per cc
// whose `matchAll` lists every page of the address. docs/components/browser-state.md. Desktop only: nothing here
// depends on the viewport.
import type { BrowserContext, Frame, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { bootCc } from './harness/boot.ts';
import { addServer, api, installFakePlugin, mcpCall, spawnSession } from './harness/api.ts';
import { startPrefixProxy, type PrefixProxy } from './harness/prefixProxy.ts';

// The full Chromium: the headless shell Playwright runs by default denies notifications.
test.use({ ccOptions: { server: 'shared-address' }, channel: 'chromium', permissions: ['notifications'] });
test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name !== 'desktop', 'no viewport dependence'); });

const hostPage = (aPath: string) => `<!doctype html><link rel="icon" href="data:,"><style>body{margin:0}iframe{display:block;width:100%;height:860px;border:0}</style>
<iframe name="portal" src="/"></iframe><iframe name="a" src="${aPath}"></iframe>`;

/** `aPath` is A's page path under the portal, `aScope` the start of every key and tag of A. */
type Both = { a: Cc; aPath: string; aScope: string; proxy: PrefixProxy };
/** Boots A, has the portal forward to it, and undoes both. The proxy only adds the host page to the portal's address. */
async function onOneAddress(cc: Cc, run: (both: Both) => Promise<void>): Promise<void> {
  const a = await bootCc();
  try {
    const { id, mount } = await addServer(cc, a);
    const aPath = `${mount}/`;
    const proxy = await startPrefixProxy({ prefix: '', cc, mode: 'pass' }, { '/embed': hostPage(aPath) });
    try { await run({ a, aPath, aScope: `cc@${aPath}:`, proxy }); } finally {
      await proxy.close();
      await api(cc, 'DELETE', `/api/servers/${id}`);
    }
  } finally { await a.close(); }
}

/** The two ccs' frames, once each app has rendered. */
async function frames(page: Page): Promise<{ portal: Frame; a: Frame }> {
  const portal = page.frame({ name: 'portal' })!;
  const a = page.frame({ name: 'a' })!;
  for (const f of [portal, a]) await expect(f.locator('[data-sidebar-footer]')).toBeVisible();
  return { portal, a };
}
const go = (f: Frame, hash: string) => f.evaluate((h) => { location.hash = h; }, hash);

type Stored = { local: Record<string, string>; tab: Record<string, string> };
const stored = (f: Frame): Promise<Stored> => f.evaluate(() => ({ local: { ...localStorage }, tab: { ...sessionStorage } }));
/** The entries that are not A's. */
const notOfA = (s: Stored, aScope: string): Stored => {
  const keep = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith(aScope)));
  return { local: keep(s.local), tab: keep(s.tab) };
};

const lensTab = (f: Frame, name: 'Projects' | 'Conductors') => f.getByRole('tab', { name });
const widthToggle = (f: Frame) => f.locator('[data-sidebar-footer]').getByRole('button', { name: /^Session width:/ });
const composer = (f: Frame) => f.locator('#composer-input');

/** Leaves a trace of every kind in one cc: a mute, a pin, the lens, the column width, a draft and an open commit history. */
async function settle(f: Frame, project: string, sessionId: string, draft: string): Promise<void> {
  await lensTab(f, 'Projects').click();
  await go(f, `#session=${sessionId}`);
  await composer(f).fill(draft);
  await expect.poll(() => f.evaluate((id) => Object.entries(localStorage).filter(([k]) => k.endsWith(`draft:${id}`)).length, sessionId), 'the draft is saved').toBe(1);
  await f.getByRole('button', { name: 'Session actions' }).click();
  await f.getByRole('menuitem', { name: 'Mute notifications' }).click();
  await widthToggle(f).click();
  await f.getByRole('button', { name: 'Switch app' }).click();
  await f.getByRole('button', { name: /^Pin Fake/ }).click();
  await f.page().keyboard.press('Escape');
  await expect(f.getByRole('menu')).toHaveCount(0);
  await f.locator(`[data-project-row="${project}"]`).getByRole('button', { name: 'Commit history' }).click();
  await expect(f.getByRole('heading', { name: project })).toBeVisible();
}

test('separation: everything a user changes in one cc is stored as its own, comes back on reload, and leaves the other cc\'s entries byte-identical', async ({ page, cc }) => {
  await onOneAddress(cc, async ({ a, aScope, proxy }) => {
    await installFakePlugin(cc, 'fake-portal');
    await installFakePlugin(a, 'fake-a');
    const portalSession = await spawnSession(cc, 'proj-portal');
    const aSession = await spawnSession(a, 'proj-a');
    await page.goto(`${proxy.url}/embed`);
    let f = await frames(page);
    await settle(f.portal, 'proj-portal', portalSession.sessionId, 'draft for the portal');
    const before = await stored(f.portal);
    expect(Object.keys(before.local).length, 'fixture check: the portal stored its settings').toBeGreaterThan(4);
    expect(Object.keys(before.tab), 'fixture check: and its open view').not.toEqual([]);
    expect(notOfA(before, aScope), 'fixture check: A stored nothing yet').toEqual(before);

    // A starts from its own defaults, not from what the portal just stored.
    await page.reload();
    f = await frames(page);
    await expect(lensTab(f.portal, 'Projects')).toHaveAttribute('aria-selected', 'true');
    await expect(lensTab(f.a, 'Conductors')).toHaveAttribute('aria-selected', 'true');
    await expect(widthToggle(f.a)).toHaveAccessibleName('Session width: Full');
    await expect(widthToggle(f.portal)).not.toHaveAccessibleName('Session width: Full');

    const baseline = await stored(f.portal);
    await settle(f.a, 'proj-a', aSession.sessionId, 'draft for A');
    const after = await stored(f.portal);
    expect(notOfA(after, aScope)).toEqual(baseline);
    expect(Object.keys(after.local).filter((k) => k.startsWith(aScope)).length).toBeGreaterThan(4);
    expect(Object.keys(after.tab).filter((k) => k.startsWith(aScope))).not.toEqual([]);

    await page.reload();
    f = await frames(page);
    for (const [frame, project, sessionId, draft] of [
      [f.portal, 'proj-portal', portalSession.sessionId, 'draft for the portal'],
      [f.a, 'proj-a', aSession.sessionId, 'draft for A'],
    ] as const) {
      await expect(lensTab(frame, 'Projects')).toHaveAttribute('aria-selected', 'true');
      await expect(widthToggle(frame)).not.toHaveAccessibleName('Session width: Full');
      await go(frame, '#commits');
      await expect(frame.getByRole('heading', { name: project }), 'the commit view it had open').toBeVisible();
      await go(frame, `#session=${sessionId}`);
      await expect(composer(frame)).toHaveValue(draft);
      await frame.getByRole('button', { name: 'Session actions' }).click();
      await expect(frame.getByRole('menuitem', { name: 'Unmute notifications' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(frame.getByRole('menu')).toHaveCount(0);
      await frame.getByRole('button', { name: 'Switch app' }).click();
      await expect(frame.getByRole('button', { name: /^Unpin Fake/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(frame.getByRole('menu')).toHaveCount(0);
    }
  });
});

test('shared theme: a change in one cc reaches the other without a reload, both ways', async ({ page, cc }) => {
  await onOneAddress(cc, async ({ proxy }) => {
    await page.goto(`${proxy.url}/embed`);
    const { portal, a } = await frames(page);
    const dark = (f: Frame) => f.evaluate(() => document.documentElement.classList.contains('dark'));
    for (const f of [portal, a]) await f.evaluate(() => { (window as unknown as { __loaded: boolean }).__loaded = true; });
    expect([await dark(portal), await dark(a)]).toEqual([false, false]);
    await a.getByRole('button', { name: 'Dark theme' }).click();
    await expect.poll(() => dark(portal)).toBe(true);
    await portal.getByRole('button', { name: 'Light theme' }).click();
    await expect.poll(() => dark(a)).toBe(false);
    for (const f of [portal, a]) expect(await f.evaluate(() => (window as unknown as { __loaded?: boolean }).__loaded), 'the page never reloaded').toBe(true);
  });
});

const finishedTurns = async (cc: Cc, id: string): Promise<number> =>
  ((await api(cc, 'GET', '/api/instances')).body as { id: string; status: string; turnEndSeq?: number }[]).find((i) => i.id === id && i.status === 'idle')?.turnEndSeq ?? 0;

/** Two sessions of `cc` with one finished turn each, so a page opened now sees them at rest and announces only the next end. */
async function twoAtRest(cc: Cc, project: string): Promise<string[]> {
  const sessions = [await spawnSession(cc, project), await spawnSession(cc, project)];
  for (const s of sessions) {
    await mcpCall(cc, 'send_prompt', { sessionId: s.sessionId, text: 'first' });
    await expect.poll(() => finishedTurns(cc, s.id)).toBe(1);
  }
  return sessions.map((s) => s.sessionId);
}

/** Every notification of the frame's own cc still in the tray, by tag. */
const tray = (f: Frame): Promise<string[]> => f.evaluate(async () => {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg!.getNotifications()).map((n) => n.tag).sort();
});

/** Opens both ccs with two sessions each and finishes a turn in all four, none of them on screen. */
async function allFinish(page: Page, cc: Cc, { a, aScope, proxy }: Both, project: string) {
  const sids = { portal: await twoAtRest(cc, project), a: await twoAtRest(a, project) };
  await page.goto(`${proxy.url}/embed`);
  const f = await frames(page);
  for (const [frame, ids] of [[f.portal, sids.portal], [f.a, sids.a]] as const) {
    for (const id of ids) await expect(frame.locator(`[data-strip-entry="${id}"]`), 'the page has seen the session at rest').toBeVisible();
    await frame.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  }
  for (const id of sids.portal) await mcpCall(cc, 'send_prompt', { sessionId: id, text: 'second' });
  for (const id of sids.a) await mcpCall(a, 'send_prompt', { sessionId: id, text: 'second' });
  await expect.poll(() => tray(f.portal), 'the portal\'s pings and summary').toEqual(['cc-summary', ...sids.portal.map((id) => `session:${id}`)].sort());
  await expect.poll(() => tray(f.a), 'A\'s pings and summary').toEqual(['cc-summary', ...sids.a.map((id) => `session:${id}`)].map((t) => aScope + t).sort());
  return { f, sids };
}

test('notifications: the pings and the summaries of both ccs are in the tray at once', async ({ page, cc }) => {
  await onOneAddress(cc, async (both) => {
    const { f, sids } = await allFinish(page, cc, both, 'tray');
    // Read again once both ccs have shown everything: the later summary did not replace the earlier one.
    expect(await tray(f.portal)).toContain('cc-summary');
    expect(await tray(f.a)).toContain(`${both.aScope}cc-summary`);
    expect((await tray(f.portal)).length + (await tray(f.a)).length).toBe(2 * (sids.portal.length + 1));
  });
});

/** Clicks the notification `tag` inside the worker at `scriptURL`; returns the paths of the pages that worker could see. */
async function clickNotification(context: BrowserContext, scriptURL: string, tag: string): Promise<string[]> {
  const worker = context.serviceWorkers().find((w) => w.url() === scriptURL);
  expect(worker, `the worker ${scriptURL}`).toBeDefined();
  return worker!.evaluate(async (t) => {
    // The page's lib has no worker globals.
    const sw = globalThis as any;
    const [notification] = await sw.registration.getNotifications({ tag: t });
    if (!notification) throw new Error(`no notification ${t}`);
    // Only a user's click may focus a window, and only a trusted event may be extended; both are stood in for.
    sw.WindowClient.prototype.focus = async function focus() { return this; };
    const event = new sw.NotificationEvent('notificationclick', { notification });
    let work: Promise<unknown> | undefined;
    Object.defineProperty(event, 'waitUntil', { value: (p: Promise<unknown>) => { work = p; } });
    const seen = (await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })).map((c: { url: string }) => new URL(c.url).pathname);
    sw.dispatchEvent(event);
    await work;
    return seen;
  }, tag);
}

test('notifications: a click in one cc reaches that cc\'s own page and no other page of the address', async ({ page, cc, context }) => {
  await onOneAddress(cc, async (both) => {
    await installFakePlugin(both.a, 'fake-a');
    const { f, sids } = await allFinish(page, cc, both, 'click');
    // A shows a plugin page of its own; the portal is the page the user touched last.
    await go(f.a, '#plugin/fake-plugin/');
    const pluginPath = `${both.aPath}plugins/fake-plugin/`;
    const pluginPage = () => page.frames().find((x) => URL.canParse(x.url()) && new URL(x.url()).pathname === pluginPath);
    await expect.poll(() => !!pluginPage()).toBe(true);
    await pluginPage()!.waitForLoadState();
    await lensTab(f.portal, 'Projects').click();

    const pages = { portal: f.portal, a: f.a, host: page.mainFrame(), plugin: pluginPage()! };
    for (const frame of Object.values(pages)) {
      await frame.evaluate(() => {
        const got: unknown[] = [];
        (window as unknown as { __clicks: unknown[] }).__clicks = got;
        navigator.serviceWorker.addEventListener('message', (e) => { got.push(e.data); });
      });
    }
    const clicks = (frame: Frame) => frame.evaluate(() => (window as unknown as { __clicks: { sessionId?: string }[] }).__clicks.map((m) => m.sessionId));
    const portalUrl = f.portal.url();
    const sid = sids.a[0]!;
    const seen = await clickNotification(context, `${both.proxy.url}${both.aPath}sw.js`, `${both.aScope}session:${sid}`);
    expect(seen.sort(), 'fixture check: A\'s worker sees every page of the address').toEqual(['/', '/embed', both.aPath, pluginPath].sort());

    await expect.poll(() => clicks(pages.a)).toEqual([sid]);
    await expect.poll(() => new URL(f.a.url()).hash, 'A shows the session').toBe(`#session=${sid}`);
    for (const other of ['portal', 'host', 'plugin'] as const) expect(await clicks(pages[other]), other).toEqual([]);
    expect(f.portal.url()).toBe(portalUrl);
  });
});
