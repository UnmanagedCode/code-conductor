import type { Locator, Page } from '@playwright/test';
import { test, expect } from './harness/fixtures.ts';
import { bootCc, type Cc } from './harness/boot.ts';
import { OWN_NAME } from './harness/env.ts';
import { addServer, api, listServers, spawnSession } from './harness/api.ts';
import { FRONT_LOGIN, startServerFront } from './harness/serverFront.ts';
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
      await expect.poll(seen).toEqual([OWN_NAME, 'Lab', 'Pi', 'Manage servers']);

      await page.getByRole('button', { name: 'Move Pi up' }).click();
      await expect.poll(seen).toEqual([OWN_NAME, 'Pi', 'Lab', 'Manage servers']);
      await page.getByRole('button', { name: 'Edit Lab' }).click();
      const edit = page.getByRole('form', { name: 'Edit server' });
      await expect(edit, 'the form came into view').toBeInViewport();
      await edit.getByLabel('Name').fill('Workshop');
      await edit.getByRole('button', { name: 'Test and save' }).click();
      await expect.poll(seen).toEqual([OWN_NAME, 'Pi', 'Workshop', 'Manage servers']);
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

test('this cc\'s own name, saved in one browser, is on the house icon of another without a reload; emptied, the one it started with is back', async ({ page, cc, browser }) => {
  await withOther(cc, async (other) => {
    const context = await browser.newContext({ baseURL: cc.url, viewport: { width: 1280, height: 800 } });
    try {
      await addServer(cc, other, { name: 'Lab' });
      const second = await context.newPage();
      await second.goto('/');
      const house = bar(second).getByRole('button').first();
      await expect(house).toHaveAccessibleName(OWN_NAME);
      await second.locator('html').evaluate(() => { (window as any).__mark = true; });
      await page.goto('/#settings/servers');
      const form = page.getByRole('form', { name: 'Own name' });
      const field = form.getByRole('textbox');
      await expect(field).toHaveValue(OWN_NAME);
      for (const [typed, name] of [['Desk', 'Desk'], ['', OWN_NAME]] as const) {
        await field.fill(typed);
        await form.getByRole('button', { name: 'Save' }).click();
        await expect(house).toHaveAccessibleName(name);
        await expect(field).toHaveValue(name);
      }
      expect(await second.locator('html').evaluate(() => (window as any).__mark), 'the page never reloaded').toBe(true);
    } finally {
      await api(cc, 'PUT', '/api/servers/name', { name: '' });
      await context.close();
    }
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

/** How far each target sticks out of the pane that scrolls it, for those that do. */
const cutOff = (targets: Record<string, Locator>) => Promise.all(Object.entries(targets).map(async ([name, target]) => target.evaluate((el, label) => {
  let pane = el.parentElement!;
  while (!/auto|scroll/.test(getComputedStyle(pane).overflowY)) pane = pane.parentElement!;
  const [at, view] = [el.getBoundingClientRect(), pane.getBoundingClientRect()];
  const out = Math.max(view.top - at.top, at.bottom - Math.min(view.bottom, innerHeight));
  return out > 1 ? [`${label}: ${Math.round(out)}px`] : [];
}, name))).then((all) => all.flat());

const NOTHING_ANSWERS = /^Nothing answers at that address/;
type ResultCase = { title: string; edit?: string; replaceLogin?: boolean; name?: string; address?: string; pressed: 'Address' | 'Password (optional)' | 'button' | 'anyway'; result: RegExp; anyway: boolean };
const RESULT_CASES: ResultCase[] = [
  { title: 'adding, tested with Enter', pressed: 'Address', result: NOTHING_ANSWERS, anyway: true },
  { title: 'adding, tested with the button', pressed: 'button', result: NOTHING_ANSWERS, anyway: true },
  { title: 'editing, tested with the button', edit: 'Extra 1', pressed: 'button', result: NOTHING_ANSWERS, anyway: true },
  { title: 'editing, with "Replace it" making the form taller', edit: 'With login', replaceLogin: true, pressed: 'Password (optional)', result: NOTHING_ANSWERS, anyway: true },
  { title: 'editing, refused', edit: 'Extra 1', address: 'no address', pressed: 'Address', result: /^Enter the full address/, anyway: false },
  { title: 'editing, "Save anyway" refused', edit: 'Extra 1', name: '', pressed: 'anyway', result: /^Enter a name/, anyway: true },
];

test.describe('below a long list, a result comes into view with the form\'s buttons, in one step; focus stays, and a result already in view moves nothing', () => {
  for (const c of RESULT_CASES) {
    test(c.title, async ({ page, cc }) => {
      await withOther(cc, async (other) => {
        const front = await startServerFront(other, 'down');
        try {
          for (let i = 1; i <= 5; i++) await addServer(cc, { url: `http://127.0.0.1:9/${i}` }, { name: `Extra ${i}`, state: 'unreachable' });
          const added = await api(cc, 'POST', '/api/servers', { name: 'With login', letters: 'WL', color: 'pink', url: 'http://127.0.0.1:9/login', login: FRONT_LOGIN });
          expect(added.status, 'fixture check').toBe(201);
          await page.emulateMedia({ reducedMotion: 'reduce' });
          await page.goto('/#settings/servers');
          await expect(rows(page)).toHaveCount(6);
          if (c.edit) await page.getByRole('button', { name: `Edit ${c.edit}` }).click();
          const form = page.getByRole('form', { name: c.edit ? 'Edit server' : 'Add server' });
          const [button, anyway] = c.edit ? ['Test and save', 'Save anyway'] : ['Test and add', 'Add anyway'];
          const submit = form.getByRole('button', { name: button });
          if (!c.edit || c.name !== undefined) await form.getByLabel('Name').fill(c.name ?? 'Asleep');
          await form.getByLabel('Address').fill(c.address ?? front.url);
          if (c.replaceLogin) {
            await form.getByRole('radio', { name: 'Replace it' }).click();
            await form.getByLabel('User (optional)').fill('someone');
            await form.getByLabel('Password (optional)').fill('else');
          }

          // The control used is the last thing in view, so whatever is drawn below it is not.
          const used = c.pressed === 'button' ? submit : c.pressed === 'anyway' ? form.getByRole('button', { name: anyway }) : form.getByLabel(c.pressed);
          if (c.pressed === 'anyway') { await submit.click(); await expect(used).toBeVisible(); }
          await used.evaluate((el: HTMLElement) => { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'end' }); });
          const pane = page.locator('[data-settings-view] > div').last();
          await pane.evaluate((el) => { el.addEventListener('scroll', () => { el.dataset.scrolls = String(Number(el.dataset.scrolls ?? 0) + 1); }); });
          const place = () => pane.evaluate((el) => ({ top: el.scrollTop, scrolls: Number(el.dataset.scrolls ?? 0) }));
          const settled = () => page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
          await settled();
          const before = await place();
          const text = page.getByText(c.result);
          const run = async () => {
            const answered = page.waitForResponse((r) => r.request().method() !== 'GET' && r.url().includes('/api/servers/'));
            if (c.pressed === 'button') await submit.click(); else await page.keyboard.press('Enter');
            await answered;
            await expect(text).toBeVisible();
            await expect(submit).toBeEnabled();
            await settled();
          };
          const targets = { result: text, [button]: submit, ...(c.anyway ? { [anyway]: form.getByRole('button', { name: anyway }) } : {}), ...(c.edit ? { Cancel: form.getByRole('button', { name: 'Cancel' }) } : {}) };

          await run();
          expect(await cutOff(targets), 'out of view after the result').toEqual([]);
          await expect(used, 'focus stays').toBeFocused();
          const after = await place();
          expect(after.top, 'fixture check: the result was below the visible part').toBeGreaterThan(before.top);
          expect(after.scrolls - before.scrolls, 'one step, no animation').toBe(1);

          await run();
          expect(await place(), 'the same result again moves nothing').toEqual(after);
          await expect(used, 'focus stays').toBeFocused();
        } finally { await front.close(); }
      });
    });
  }
});

test('below a long list, Add and get a key brings the new server\'s key into view, focused, with the button that puts it away', async ({ page, cc }) => {
  await withOther(cc, async () => {
    // Low enough that the form covers it: what is below the form is too little to scroll the list out of a tall window.
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 500 });
    for (let i = 1; i <= 6; i++) await addServer(cc, { url: `http://127.0.0.1:9/${i}` }, { name: `Extra ${i}`, state: 'unreachable' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/#settings/servers');
    await expect(rows(page)).toHaveCount(6);
    const form = page.getByRole('form', { name: 'Add server' });
    await form.getByLabel('Name').fill('Laptop');
    await form.getByRole('radio', { name: 'Laptop' }).click();
    const add = form.getByRole('button', { name: 'Add and get a key' });
    // The form's button at the top edge: the list is above what is in view.
    await add.evaluate((el: HTMLElement) => { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'start' }); });
    const list = page.getByTestId('server-list');
    await expect(list, 'fixture check: the list is out of view').not.toBeInViewport();
    await page.keyboard.press('Enter');
    const panel = list.getByRole('group', { name: 'Connect Laptop' });
    await expect(panel).toBeFocused();
    await expect(panel.getByRole('textbox', { name: 'Key for Laptop' })).toHaveValue(/^cck_/);
    await expect(form.getByLabel('Name'), 'the form is empty again').toHaveValue('');
    expect(await cutOff({ panel, Done: panel.getByRole('button', { name: 'Done' }) }), 'out of view').toEqual([]);
  });
});

// Invariant: an answer reaches the form it was asked for, whatever the user did meanwhile, and no other form.
test('a form under test stays as typed through Edit on another server, a server\'s message, + and leaving Settings, and gets its answer; a removed one\'s late answer leaves the next form alone', async ({ page, cc }) => {
  await withOther(cc, async (other) => {
    const front = await startServerFront(other, 'other');
    try {
      await addServer(cc, { url: 'http://127.0.0.1:9/1' }, { name: 'Lab', state: 'unreachable' });
      const pi = await addServer(cc, front, { name: 'Pi', state: 'not_cc' });
      let release!: () => void;
      let answer!: Promise<void>;
      const hold = () => { answer = new Promise((r) => { release = r; }); };
      await page.route('**/api/servers/test', async (route) => { await answer; await route.continue(); });
      const edit = page.getByRole('form', { name: 'Edit server' });
      const typed = edit.getByLabel('Name');
      const underTest = async (when: string) => {
        await expect(typed, when).toHaveValue('Lab two');
        await expect(page.getByText('Checking…'), when).toBeVisible();
      };

      await page.goto('/#settings/servers');
      await page.getByRole('button', { name: 'Edit Lab' }).click();
      await typed.fill('Lab two');
      hold();
      await edit.getByRole('button', { name: 'Test and save' }).click();
      await page.getByRole('button', { name: 'Edit Pi' }).click();
      await expect(page.getByText('A test or save is still running')).toBeVisible();
      await underTest('after Edit on another server');
      await page.evaluate((id) => { location.hash = `#server/${id}`; }, pi.id);
      await page.locator('[data-server-pane]').getByRole('button', { name: 'Edit server' }).click();
      await underTest('after Edit server from a message');
      await page.evaluate(() => { location.hash = '#settings/about'; });
      await expect(edit).toHaveCount(0);
      await (await openBar(page, page)).getByRole('button', { name: 'Manage servers' }).click();
      await underTest('after leaving the section and +');
      release();
      await expect(page.getByText(NOTHING_ANSWERS)).toBeVisible();
      await expect(typed).toHaveValue('Lab two');

      hold();
      await edit.getByRole('button', { name: 'Test and save' }).click();
      await page.getByRole('button', { name: 'Remove Lab' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
      const next = page.getByRole('form', { name: 'Add server' }).getByLabel('Name');
      await next.fill('Next');
      const answered = page.waitForResponse((r) => r.url().endsWith('/api/servers/test'));
      release();
      await (await answered).finished();
      await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
      await expect(next).toHaveValue('Next');
      await expect(page.getByRole('status').filter({ hasText: /./ }), 'the removed server\'s answer is shown nowhere').toHaveCount(0);
      await expect(rows(page)).toHaveCount(1);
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
      const mine = await spawnSession(cc, `remove-portal-${test.info().project.name}`);
      const lab = await addServer(cc, other, { name: 'Lab' });
      const pi = await addServer(cc, front, { name: 'Pi', color: 'pink' });
      const second = await context.newPage();
      const ofLab = (s: Stored) => Object.keys(s).filter((k) => k.includes(`cc@${lab.mount}/`));
      const rest = (s: Stored) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.includes(`cc@${lab.mount}/`) && !k.endsWith('server-places')));
      const draftsSaved = async (p: Page, mount: string) => expect.poll(async () => Object.keys(await stored(p)).some((k) => k.startsWith(`local cc@${mount}/`) && k.includes('draft')), `the draft under ${mount}`).toBe(true);
      for (const p of [page, second]) {
        await p.goto(`/#session=${mine.sessionId}`);
        await composer(p).fill('unsent in the portal');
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
      await expect(second.locator('[data-own-page]'), 'and shows the portal').not.toHaveAttribute('inert', '');
      const secondAfter = await stored(second);
      expect(ofLab(secondAfter)).toEqual(ofLab(secondBefore));
    } finally { await context.close(); await front.close(); }
  });
});
