import { test, expect } from './harness/fixtures.ts';
import { bootCc } from './harness/boot.ts';
import { addServer, api, listServers, spawnSession } from './harness/api.ts';
import { FRONT_LOGIN, startServerFront, type FrontMode, type ServerFront } from './harness/serverFront.ts';
import { composer, frameEl, serverUi } from './server-bar.shared.ts';
import type { Cc } from './harness/boot.ts';
import type { Page } from '@playwright/test';

// A server that cannot be shown, and one that drops while it is: the front before a second cc goes down, asks for a
// login, answers as something else or as an old cc. Main finds out by itself, by its own polling.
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
/** Main polls a server that is up less often than the default wait. */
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
