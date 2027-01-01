import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { bootCc, type Cc } from './harness/boot.ts';
import { OWN_NAME } from './harness/env.ts';
import { addServer, api, mcpCall, spawnSession } from './harness/api.ts';
import { bar, composer, frameEl, serverUi } from './server-bar.shared.ts';

// Notifications of two ccs in one page: a session is seen only in the cc that is shown, each notification names its
// cc, and a click brings that cc into view. The full Chromium: the headless shell Playwright runs by default denies
// notifications. Desktop only: nothing here depends on the viewport.
test.use({ ccOptions: { server: 'server-attention' }, channel: 'chromium', permissions: ['notifications'] });
test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name !== 'desktop', 'no viewport dependence'); });

type Listed = { sessionId: string; status: string; turnEndSeq?: number; viewedSeq?: number };
const row = async (cc: Cc, sid: string) => ((await api<Listed[]>(cc, 'GET', '/api/instances')).body).find((i) => i.sessionId === sid)!;
/** Finishes one turn and returns once it ended. */
async function finish(cc: Cc, sessionId: string): Promise<void> {
  const was = (await row(cc, sessionId)).turnEndSeq ?? 0;
  await mcpCall(cc, 'send_prompt', { sessionId, text: 'go on' });
  await expect.poll(async () => { const r = await row(cc, sessionId); return r.status === 'idle' && (r.turnEndSeq ?? 0) > was; }).toBe(true);
}
const unread = async (cc: Cc, sid: string) => { const r = await row(cc, sid); return (r.turnEndSeq ?? 0) > (r.viewedSeq ?? 0); };
/** The titles in the tray that the worker of the cc at `scope` showed. */
const titles = (page: Page, scope: string): Promise<string[]> => page.evaluate(async (s) => {
  const reg = (await navigator.serviceWorker.getRegistrations()).find((r) => new URL(r.scope).pathname === s);
  return ((await reg?.getNotifications()) ?? []).map((n) => n.title);
}, scope);
/** Clicks the one notification of the worker at `scope`. A click may focus a window only when a user made it, so focus() is stood in for. */
async function clickIn(context: BrowserContext, origin: string, scope: string): Promise<void> {
  const worker = context.serviceWorkers().find((w) => w.url() === `${origin}${scope}sw.js`);
  expect(worker, `the worker of ${scope}`).toBeDefined();
  await worker!.evaluate(async () => {
    const sw = globalThis as any;
    const [notification] = await sw.registration.getNotifications();
    sw.WindowClient.prototype.focus = async function focus() { return this; };
    const event = new sw.NotificationEvent('notificationclick', { notification });
    let work: Promise<unknown> | undefined;
    Object.defineProperty(event, 'waitUntil', { value: (p: Promise<unknown>) => { work = p; } });
    sw.dispatchEvent(event);
    await work;
  });
}

test('seen, named and clicked: a turn that ends in the open session of a hidden cc notifies under that cc\'s name and stays unread until a click brings it into view, even when its page was not loaded', async ({ page, cc, context }) => {
  const other = await bootCc();
  try {
    const mine = await spawnSession(cc, 'api');
    const theirs = await spawnSession(other, 'web');
    await finish(cc, mine.sessionId);
    await finish(other, theirs.sessionId);
    const { id, mount } = await addServer(cc, other, { name: 'Workstation', letters: 'WS' });
    const scope = `${mount}/`;
    const ui = serverUi(page, id);

    await page.goto(`/#session=${mine.sessionId}`);
    await expect(composer(page)).toBeVisible();
    await bar(page).getByRole('button', { name: /^Workstation/ }).click();
    await page.evaluate((h) => { location.hash = h; }, `#server/${id}/session=${theirs.sessionId}`);
    await expect(composer(ui)).toBeVisible();
    await expect.poll(() => unread(other, theirs.sessionId), 'shown, so seen').toBe(false);
    await ui.locator('html').evaluate(() => navigator.serviceWorker.ready.then(() => {}));

    // The portal is hidden, on its own open session.
    await finish(cc, mine.sessionId);
    await expect.poll(() => titles(page, '/')).toEqual([`✓ ${OWN_NAME}: api — finished`]);
    expect(await unread(cc, mine.sessionId)).toBe(true);
    await clickIn(context, cc.url, '/');
    await expect(page.locator('[data-own-page]')).not.toHaveAttribute('inert', '');
    await expect.poll(() => unread(cc, mine.sessionId)).toBe(false);

    // Now the server is.
    await expect(frameEl(page, id)).toHaveAttribute('inert', '');
    await finish(other, theirs.sessionId);
    await expect.poll(() => titles(page, scope)).toEqual(['✓ Workstation: web — finished']);
    expect(await unread(other, theirs.sessionId)).toBe(true);
    await clickIn(context, cc.url, scope);
    await expect(frameEl(page, id)).not.toHaveAttribute('inert', '');
    await expect.poll(() => unread(other, theirs.sessionId)).toBe(false);

    // Its page not loaded: the portal's page takes the click and shows the server at that session.
    await page.evaluate(() => { location.hash = ''; });
    await finish(other, theirs.sessionId);
    await expect.poll(() => titles(page, scope)).toHaveLength(1);
    await page.reload();
    await expect(frameEl(page, id)).toHaveCount(0);
    await clickIn(context, cc.url, scope);
    await expect(composer(ui)).toBeVisible();
    expect(new URL(page.url()).hash).toBe(`#server/${id}/session=${theirs.sessionId}`);
  } finally { await other.close(); }
});
