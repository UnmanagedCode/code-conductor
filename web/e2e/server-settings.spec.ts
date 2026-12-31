import type { Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { bootCc, type Cc } from './harness/boot.ts';
import { addServer, api, listServers, spawnSession } from './harness/api.ts';
import { startServerFront } from './harness/serverFront.ts';
import { bar, composer, frameEl, openBar, serverUi } from './server-bar.shared.ts';

// Settings → Servers on a real cc: what it changes shows in every open browser at once, and a confirmed removal
// deletes what this browser stored for that server and nothing else.
test.use({ ccOptions: { server: 'server-settings' } });

async function withOther(cc: Cc, run: (other: Cc) => Promise<void>): Promise<void> {
  const other = await bootCc();
  try { await run(other); } finally {
    for (const s of await listServers(cc)) await api(cc, 'DELETE', `/api/servers/${s.id}`);
    await other.close();
  }
}
const rows = (page: Page) => page.getByTestId('server-list').getByRole('listitem');
/** The icons in the order the bar draws them. */
const icons = async (page: Page) => (await (await openBar(page, page)).getByRole('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')!.split(',')[0]))).slice(1, -1);
const closeBar = async (page: Page) => { if (test.info().project.name !== 'desktop') await page.keyboard.press('Escape'); };

test('add, edit, reorder and remove show at once in a second browser, and the last removal takes the bar away', async ({ page, cc, browser }) => {
  await withOther(cc, async (other) => {
    const front = await startServerFront(other);
    const context = await browser.newContext({ baseURL: cc.url, viewport: { width: 1280, height: 800 } });
    try {
      const second = await context.newPage();
      const seen = () => bar(second).getByRole('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')!.split(',')[0]));
      await second.goto('/');
      await page.goto('/#settings/servers');
      const form = page.getByRole('form', { name: 'Add server' });
      const add = async (name: string, url: string) => {
        await form.getByLabel('Name').fill(name);
        await form.getByLabel('Address').fill(url);
        await form.getByRole('button', { name: 'Test and add' }).click();
        await expect(rows(page).filter({ hasText: name })).toBeVisible();
      };
      await add('Lab', other.url);
      await expect(bar(second)).toBeVisible();
      await add('Pi', front.url);
      await expect.poll(seen).toEqual(['Main', 'Lab', 'Pi', 'Manage servers']);

      await page.getByRole('button', { name: 'Move Pi up' }).click();
      await expect.poll(seen).toEqual(['Main', 'Pi', 'Lab', 'Manage servers']);
      await page.getByRole('button', { name: 'Edit Lab' }).click();
      const edit = page.getByRole('form', { name: 'Edit server' });
      await expect(edit, 'the form came into view').toBeInViewport();
      await edit.getByLabel('Name').fill('Workshop');
      await edit.getByRole('button', { name: 'Test and save' }).click();
      await expect.poll(seen).toEqual(['Main', 'Pi', 'Workshop', 'Manage servers']);
      expect(await icons(page)).toEqual(['Pi', 'Workshop']);
      await closeBar(page);

      for (const name of ['Pi', 'Workshop']) {
        await page.getByRole('button', { name: `Remove ${name}` }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
        await expect(rows(page).filter({ hasText: name })).toHaveCount(0);
      }
      await expect(bar(second)).toHaveCount(0);
      await expect(bar(page)).toHaveCount(0);
    } finally { await context.close(); await front.close(); }
  });
});

test('an address nothing answers at is saved only when asked to', async ({ page, cc }) => {
  await withOther(cc, async (other) => {
    const front = await startServerFront(other, 'down');
    try {
      await page.goto('/#settings/servers');
      const form = page.getByRole('form', { name: 'Add server' });
      await form.getByLabel('Name').fill('Asleep');
      await form.getByLabel('Address').fill(front.url);
      await form.getByRole('button', { name: 'Test and add' }).click();
      await expect(page.getByText(/^Nothing answers at that address/)).toBeVisible();
      expect(await listServers(cc)).toEqual([]);
      await form.getByRole('button', { name: 'Add anyway' }).click();
      await expect(rows(page).filter({ hasText: 'Asleep' })).toContainText('Offline');
    } finally { await front.close(); }
  });
});

type Stored = Record<string, string>;
const stored = (page: Page): Promise<Stored> => page.evaluate(() => ({
  ...Object.fromEntries(Object.entries(localStorage).map(([k, v]) => [`local ${k}`, v])),
  ...Object.fromEntries(Object.entries(sessionStorage).map(([k, v]) => [`tab ${k}`, v])),
}));

test('a confirmed removal deletes exactly that server\'s entries in this browser, unsent text included; another browser closes the page and keeps its own', async ({ page, cc, browser }) => {
  await withOther(cc, async (other) => {
    const front = await startServerFront(other);
    const context = await browser.newContext({ baseURL: cc.url });
    try {
      const { sessionId } = await spawnSession(other, `remove-${test.info().project.name}`);
      const mine = await spawnSession(cc, `remove-main-${test.info().project.name}`);
      const lab = await addServer(cc, other, { name: 'Lab' });
      const pi = await addServer(cc, front, { name: 'Pi', color: 'pink' });
      const second = await context.newPage();
      const ofLab = (s: Stored) => Object.keys(s).filter((k) => k.includes(`cc@${lab.mount}/`));
      const rest = (s: Stored) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.includes(`cc@${lab.mount}/`) && !k.endsWith('server-places')));
      const draftsSaved = async (p: Page, mount: string) => expect.poll(async () => Object.keys(await stored(p)).some((k) => k.startsWith(`local cc@${mount}/`) && k.includes('draft')), `the draft under ${mount}`).toBe(true);
      for (const p of [page, second]) {
        await p.goto(`/#session=${mine.sessionId}`);
        await composer(p).fill('unsent in Main');
        for (const s of [pi, lab]) {
          await p.goto(`/#server/${s.id}/session=${sessionId}`);
          await composer(serverUi(p, s.id)).fill('unsent there');
          await draftsSaved(p, s.mount);
        }
      }
      await page.goto('/#settings/servers');
      await expect(rows(page).filter({ hasText: 'Lab' })).toBeVisible();
      const before = await stored(page);
      const secondBefore = await stored(second);
      expect(ofLab(before).length, 'fixture check').toBeGreaterThan(0);

      await page.getByRole('button', { name: 'Remove Lab' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
      await expect(rows(page).filter({ hasText: 'Lab' })).toHaveCount(0);
      const after = await stored(page);
      expect(ofLab(after)).toEqual([]);
      expect(rest(after), 'every other entry is untouched').toEqual(rest(before));

      await expect(frameEl(second, lab.id), 'the other browser closed the page').toHaveCount(0);
      await expect(second.locator('[data-own-page]'), 'and shows Main').not.toHaveAttribute('inert', '');
      const secondAfter = await stored(second);
      expect(ofLab(secondAfter)).toEqual(ofLab(secondBefore));
    } finally { await context.close(); await front.close(); }
  });
});
