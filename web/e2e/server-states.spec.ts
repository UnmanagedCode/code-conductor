import { test, expect } from './harness/fixtures.ts';
import { bootCc } from './harness/boot.ts';
import { addServer, api, listServers, spawnSession } from './harness/api.ts';
import { FRONT_LOGIN, startServerFront, type FrontMode, type ServerFront } from './harness/serverFront.ts';
import { composer, frameEl, serverUi } from './server-bar.shared.ts';
import type { Cc } from './harness/boot.ts';
import type { Page } from '@playwright/test';

// A server that cannot be shown, and one that drops while it is: the front before a second cc goes down, asks for a
// login, answers as something else or as an old cc. The portal finds out by itself, by its own polling.
test.use({ ccOptions: { server: 'server-states' } });

async function withFront(cc: Cc, run: (f: { other: Cc; front: ServerFront }) => Promise<void>): Promise<void> {
  const other = await bootCc();
  const front = await startServerFront(other);
  try { await run({ other, front }); } finally {
    for (const s of await listServers(cc)) await api(cc, 'DELETE', `/api/servers/${s.id}`);
    await front.close();
    await other.close();
  }
}
const pane = (page: Page) => page.locator('[data-server-pane]');
/** The portal polls a server that is up less often than the default wait. */
const POLLED = { timeout: 20_000 };

test('each state has its own message instead of the page, and the page opens by itself once the server is up', async ({ page, cc }) => {
  await withFront(cc, async ({ front }) => {
    await front.set('down');
    const { id } = await addServer(cc, front, { name: 'Lab', letters: 'La', color: 'teal', state: 'unreachable' });
    await page.goto(`/#server/${id}`);
    const title = pane(page).getByRole('heading');
    await expect(title).toHaveText('Lab is offline');
    await expect(pane(page)).toContainText(front.url);
    await expect(frameEl(page, id), 'no page was asked for').toHaveCount(0);
    for (const [mode, text, action] of [
      ['login', 'Lab asks for a login', 'Edit server'],
      ['other', 'Lab is not a cc', 'Retry'],
      ['outdated', 'Lab is too old to show here', 'Retry'],
    ] as const satisfies readonly (readonly [FrontMode, string, string])[]) {
      await front.set(mode);
      await expect(title, mode).toHaveText(text, POLLED);
      await expect(pane(page).getByRole('button', { name: action })).toBeVisible();
    }
    await front.set('up');
    await expect(serverUi(page, id).locator('[data-own-page]')).toBeVisible(POLLED);
    await expect(pane(page)).toHaveCount(0);
  });
});

test('Retry says what it found', async ({ page, cc }) => {
  await withFront(cc, async ({ front }) => {
    await front.set('down');
    const { id } = await addServer(cc, front, { name: 'Lab', state: 'unreachable' });
    await page.goto(`/#server/${id}`);
    await pane(page).getByRole('button', { name: 'Retry' }).click();
    await expect(pane(page).getByRole('status')).toContainText('Still not available');
  });
});

test('a server that drops while it is shown leaves its message, and comes back as it was, unsent text included, without a page load', async ({ page, cc }) => {
  await withFront(cc, async ({ other, front }) => {
    const { sessionId } = await spawnSession(other, `drop-${test.info().project.name}`);
    const { id } = await addServer(cc, front, { name: 'Lab' });
    await page.goto(`/#server/${id}/session=${sessionId}`);
    const ui = serverUi(page, id);
    await composer(ui).fill('unsent before the drop');
    await ui.locator('html').evaluate(() => { (window as any).__mark = true; });
    await front.set('down');
    await expect(pane(page).getByRole('heading')).toHaveText('Lab is offline', POLLED);
    await expect(frameEl(page, id), 'its page is kept, out of reach').toHaveAttribute('inert', '');
    await front.set('up');
    await expect(pane(page)).toHaveCount(0, POLLED);
    await expect(composer(ui)).toHaveValue('unsent before the drop');
    expect(await ui.locator('html').evaluate(() => (window as any).__mark), 'the page never reloaded').toBe(true);
    await expect(composer(ui)).toBeEnabled();
  });
});

/** The document in the frame of `id` is the proxy's page for a server that is away. */
const refused = (page: Page, id: string) =>
  expect.poll(() => serverUi(page, id).locator('html').evaluate(() => document.title), POLLED).toBe('Lab is not reachable');

test('a page that became the "not reachable" one opens by itself at its place once the server is back: a cc that reloaded itself during the outage, and a frame opened in it', async ({ page, cc }) => {
  await withFront(cc, async ({ other, front }) => {
    const { sessionId } = await spawnSession(other, `stuck-${test.info().project.name}`);
    const { id } = await addServer(cc, front, { name: 'Lab' });
    const ui = serverUi(page, id);
    const back = async (what: string) => {
      await expect(pane(page).getByRole('heading')).toHaveText('Lab is offline', POLLED);
      await front.set('up');
      await expect(pane(page), what).toHaveCount(0, POLLED);
      await expect(composer(ui)).toBeVisible();
      expect(await ui.locator('html').evaluate(() => location.hash), what).toBe(`#session=${sessionId}`);
    };
    await page.goto(`/#server/${id}/session=${sessionId}`);
    await composer(ui).fill('unsent before the reload');
    await front.set('down');
    await ui.locator('html').evaluate(() => { location.reload(); });
    await refused(page, id);
    await back('reloaded itself');
    await expect(composer(ui)).toHaveValue('unsent before the reload');

    // The portal's list still says the server is up when the frame is made.
    await page.goto('about:blank');
    await expect.poll(async () => (await listServers(cc))[0]?.status.state, POLLED).toBe('ok');
    await front.set('down');
    await page.goto(`/#server/${id}/session=${sessionId}`);
    await refused(page, id);
    await back('opened during the outage');
  });
});

test('the "not reachable" page in a tab of its own opens the cc at its place once the server is back', async ({ page, cc }) => {
  await withFront(cc, async ({ other, front }) => {
    const { sessionId } = await spawnSession(other, `own-tab-${test.info().project.name}`);
    const { mount } = await addServer(cc, front, { name: 'Lab' });
    await front.set('down');
    await page.goto(`${mount}/#session=${sessionId}`);
    await expect(page).toHaveTitle('Lab is not reachable');
    await front.set('up');
    await expect(composer(page)).toBeVisible(POLLED);
    expect(new URL(page.url()).hash).toBe(`#session=${sessionId}`);
  });
});

test('a page that loads but never answers is offered to be opened again, and that opens it', async ({ page, cc }) => {
  await withFront(cc, async ({ other, front }) => {
    const { sessionId } = await spawnSession(other, `again-${test.info().project.name}`);
    const { id, mount } = await addServer(cc, front, { name: 'Lab' });
    const app = (url: URL) => url.pathname.startsWith(`${mount}/assets/`);
    await page.route(app, (route) => route.abort());
    await page.goto(`/#server/${id}/session=${sessionId}`);
    await expect(pane(page).getByRole('heading')).toHaveText('Opening Lab…');
    const again = pane(page).getByRole('button', { name: 'Open again' });
    await expect(again).toBeVisible(POLLED);
    await page.unroute(app);
    await again.click();
    await expect(composer(serverUi(page, id))).toBeVisible();
    await expect(pane(page)).toHaveCount(0);
  });
});

test('a server behind a login opens with the stored one', async ({ page, cc }) => {
  await withFront(cc, async ({ front }) => {
    await front.set('login');
    const { id } = await addServer(cc, front, { name: 'Lab', state: 'login_refused' });
    await page.goto(`/#server/${id}`);
    await pane(page).getByRole('button', { name: 'Edit server' }).click();
    const form = page.getByRole('form', { name: 'Edit server' });
    await expect(form.getByLabel('Name')).toHaveValue('Lab');
    await form.getByLabel(/^User/).fill(FRONT_LOGIN.user);
    await form.getByLabel(/^Password/).fill(FRONT_LOGIN.password);
    await form.getByRole('button', { name: 'Test and save' }).click();
    await expect(page.getByRole('form', { name: 'Add server' }), 'saved').toBeVisible();
    await page.goto(`/#server/${id}`);
    await expect(serverUi(page, id).locator('[data-own-page]')).toBeVisible(POLLED);
  });
});
