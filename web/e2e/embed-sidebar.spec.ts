// The sidebar page as a host frames it (docs/embedding.md), at the narrowest widths a host panel gives it. A1: the sidebar
// fills the frame's width at 220 / 300 / 560 px with no horizontal overflow and none of the full UI's chrome. A4: at 220 px
// every menu and dialog the page can raise fits — each control inside the viewport, hit at its centre, its label uncut,
// and no dialog wider than the frame; the new topic toast's Switch button fits and works there too. Desktop and phone; the android project does not run it (no android-specific
// behaviour: the page has no drawer, no hamburger and no Open sidebar control).
import type { Frame, Page } from '@playwright/test';
import { api, createProject, installFakePlugin, spawnSession } from './harness/api.ts';
import { startEmbedHost, type EmbedHost } from './harness/embedHost.ts';
import { spawnConductor } from './flows/fleet.ts';
import { expect, test } from './flows/test.ts';

test.use({ ccOptions: { server: 'embed-sidebar' } });

// Long enough to overflow a 220px frame's text column: layouts must truncate or wrap it, never break it mid-word.
const PROJECT = 'embed-geo-long-project-name-0123';
const WORKTREE_SESSION = { worktree: true, persistent: true };
const TOPIC = 'A long topic name for a narrow frame 01';

test.beforeAll(async ({ cc }) => {
  await installFakePlugin(cc, 'embed-fake-plugin');
  await createProject(cc, PROJECT);
  await api(cc, 'POST', `/api/projects/${PROJECT}/git/init`).catch(() => undefined);
  await spawnSession(cc, PROJECT, WORKTREE_SESSION);
  await spawnSession(cc, PROJECT);
  // A topic (its name near the length cap) and a conductor filed under it: the switcher and the Conductor menu have rows.
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const topic = await api(cc, 'POST', '/api/topics', { name: TOPIC, color: 'orange' });
  expect(topic.status, `POST /api/topics: ${JSON.stringify(topic.body)}`).toBe(201);
  const c = await spawnConductor(cc, true);
  await api(cc, 'PUT', `/api/topics/members/${c.sessionId}`, { topic: topic.body.topic.id });
});

const ccFrame = (page: Page, host: EmbedHost): Frame => page.frames().find((f) => f.url().startsWith(host.frameOrigin))!;

/** Opens the host framing the sidebar page `width` px wide and waits for the page's own sidebar. */
async function openSidebar(page: Page, host: EmbedHost, search: string, width: number): Promise<Frame> {
  await host.open(page, search, width);
  await expect(host.frame(page).locator('[data-sidebar]')).toBeVisible();
  return ccFrame(page, host);
}

const PAGES: { name: string; search: string; tablist: boolean; label: 'Conductors' | 'Projects' | null }[] = [
  { name: 'both lenses', search: '?view=sidebar', tablist: true, label: null },
  { name: 'the conductors lens only', search: '?view=sidebar&lenses=conductors', tablist: false, label: 'Conductors' },
  { name: 'the projects lens only', search: '?view=sidebar&lenses=projects', tablist: false, label: 'Projects' },
  { name: 'host views on', search: '?view=sidebar&hostViews=1', tablist: true, label: null },
];

/** A catalog with one plugin whose ⋮ items have long labels, answered for every request of the page's frame. */
async function stubPluginCatalog(page: Page) {
  await page.route('**/api/plugins', (route) => route.fulfill({
    json: { rows: [{
      id: 'fake-plugin', name: 'Fake Plugin', navLabel: 'Fake', enabled: true, hasFrontend: true,
      menuItems: [
        { label: 'A deliberately long project menu item label', scope: 'project', path: '/p' },
        { label: 'A deliberately long worktree menu item label', scope: 'worktree', path: '/w' },
      ],
    }] },
  }));
}

for (const width of [220, 300, 560]) for (const variant of PAGES) {
  // Invariant: the sidebar is exactly as wide as its frame, nothing overflows horizontally and no control is cut or covered,
  // the lens tabs are there only with two lenses (one lens shows its name as a label left of, and level with, the ≡ button), and there is no resize handle, session-width control, drawer button or
  // Navigation sheet.
  test(`the sidebar fills a ${width}px frame with ${variant.name} with no horizontal overflow and none of the full UI's chrome`, async ({ page, cc }) => {
    const host = await startEmbedHost(cc);
    try {
      if (variant.search.includes('hostViews')) await stubPluginCatalog(page);
      const frame = await openSidebar(page, host, variant.search, width);
      const m = await frame.evaluate(() => {
        const aside = document.querySelector('[data-sidebar]') as HTMLElement;
        const wide = [...document.querySelectorAll('[data-sidebar] *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => `${e.tagName.toLowerCase()}[${e.getAttribute('aria-label') ?? e.textContent?.slice(0, 20)}]`);
        return {
          aside: aside.getBoundingClientRect().width, inner: innerWidth, docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth,
          asideScroll: aside.scrollWidth, asideClient: aside.clientWidth, wide,
          overflowing: [...aside.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'visible').map((e) => `${e.tagName.toLowerCase()}.${(e as HTMLElement).className.toString().slice(0, 50)}`).slice(0, 8),
        };
      });
      expect(m.inner).toBe(width);
      expect(m.aside).toBe(width);
      expect(m.docScroll, 'the page does not scroll sideways').toBeLessThanOrEqual(m.docClient);
      expect(m.asideScroll, `the sidebar does not scroll sideways: ${m.overflowing.join(' | ')}`).toBeLessThanOrEqual(m.asideClient);
      expect(m.wide, 'no element sticks out of the frame').toEqual([]);
      const f = host.frame(page);
      await expect(f.getByRole('separator')).toHaveCount(0);
      await expect(f.getByRole('button', { name: /^Session width/ })).toHaveCount(0);
      await expect(f.getByRole('button', { name: 'Open sidebar' })).toHaveCount(0);
      await expect(f.locator('[data-resize-handle]')).toHaveCount(0);
      await expect(f.locator('[data-session-header]')).toHaveCount(0);
      await expect(f.getByRole('tablist')).toHaveCount(variant.tablist ? 1 : 0);
      if (variant.label === null) await expect(f.locator('[data-lens-label]')).toHaveCount(0);
      else {
        const label = f.locator('[data-lens-label]');
        await expect(label).toHaveText(variant.label);
        const lb = (await label.boundingBox())!;
        const mb = (await f.getByRole('button', { name: 'Project actions' }).boundingBox())!;
        expect(lb.x, 'the label starts inside the frame').toBeGreaterThanOrEqual(0);
        expect(lb.x + lb.width, 'the label ends before the menu button').toBeLessThanOrEqual(mb.x);
        expect(Math.abs(lb.y + lb.height / 2 - (mb.y + mb.height / 2)), 'the label is level with the menu button').toBeLessThanOrEqual(1);
      }
      if (variant.search.includes('hostViews')) {
        await expect(f.getByRole('button', { name: 'Switch app', exact: true }), 'exactly one Switch app button').toHaveCount(1);
        const h1 = f.getByRole('heading', { level: 1 });
        await expect(h1, 'the title is static').toHaveText('Code Conductor');
        await expect(h1.locator('button'), 'the title holds no button').toHaveCount(0);
        const hb = (await h1.boundingBox())!;
        const mark = (await h1.locator('svg').first().boundingBox())!;
        expect(mark.x >= hb.x - 0.5 && mark.x + mark.width <= hb.x + hb.width + 0.5, 'the wordmark lies inside the title box (scaled, not cut)').toBe(true);
      }
      if (width === 220) {
        const bad = await violations(frame, true, '[data-sidebar]');
        expect(bad, bad.join('\n')).toEqual([]);
      }
    } finally {
      await host.close();
    }
  });
}

// ── A4: every surface at 220px ────────────────────────────────────────────────

type Rect = { left: number; top: number; right: number; bottom: number };

/** Every geometry violation of the open menus, selects and dialogs in `frame` (or of the elements `scope` selects), as text. */
async function violations(frame: Frame, allowEllipsis: boolean, scope = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]'): Promise<string[]> {
  // Measured at rest: an opening surface is scaled and a closing one is still in the page.
  await frame.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
  return frame.evaluate(({ scopeSelector, allowEllipsis }) => {
    const vis = (el: Element) => el.getClientRects().length > 0 && !el.closest('.sr-only, [data-state="closed"]');
    const rect = (el: Element): Rect => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
    const bad: string[] = [];
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const surfaces = [...document.querySelectorAll(scopeSelector)].filter(vis);
    if (surfaces.length === 0) return ['no open surface to measure'];
    const name = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40) || el.tagName.toLowerCase();
    for (const s of surfaces) {
      const sr = rect(s);
      const label = `${s.getAttribute('role')}[${name(s)}]`;
      if (sr.left < -0.5 || sr.right > innerWidth + 0.5) bad.push(`${label} runs off the sides: ${JSON.stringify(sr)}`);
      if (s.scrollWidth > s.clientWidth + 1) {
        const wide = [...s.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > sr.right + 1 && vis(e)).slice(0, 4).map((e) => `${e.tagName.toLowerCase()}.${(e as HTMLElement).className.toString().slice(0, 50)}`);
        bad.push(`${label} overflows horizontally: ${s.scrollWidth} > ${s.clientWidth} (${wide.join(' | ')})`);
      }
      // No word is split across lines (see below).
      const walker = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement || n.parentElement.closest('.sr-only') || !vis(n.parentElement)) continue;
        // A word is split when its own characters sit on different lines. Words come from the script-aware segmenter, so a
        // line ending after a hyphen or slash is no split, and CJK (which wraps between any two characters) is not judged.
        // Text set to break anywhere (`break-all`) is exempt only for its path-like tokens: its other words are judged too.
        const text = n.textContent ?? '';
        const breakAll = getComputedStyle(n.parentElement).wordBreak === 'break-all';
        for (const { segment, index, isWordLike } of segmenter.segment(text)) {
          if (!isWordLike || cjk.test(segment)) continue;
          if (breakAll) {
            const start = text.lastIndexOf(' ', index) + 1;
            const end = text.indexOf(' ', index);
            if (/[/\\]/.test(text.slice(start, end < 0 ? text.length : end))) continue;
          }
          const lines = new Set<number>();
          for (let i = index; i < index + segment.length; i++) {
            const range = document.createRange();
            range.setStart(n, i);
            range.setEnd(n, i + 1);
            const box = [...range.getClientRects()].find((r) => r.width > 0);
            if (box) lines.add(Math.round(box.top));
          }
          if (lines.size > 1) bad.push(`${label}: "${segment}" is split inside a word`);
        }
      }
      const controls = [...s.querySelectorAll('button, a[href], input, select, textarea, [role^="menuitem"], [role="option"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"]')].filter(vis);
      for (const c of controls) {
        c.scrollIntoView({ block: 'nearest' });
        const r = rect(c);
        const cn = `${label} › ${name(c)}`;
        if (r.right - r.left <= 1 || r.bottom - r.top <= 1) continue; // a native control a styled one stands in for
        const disabled = (c as HTMLButtonElement).disabled === true || c.getAttribute('aria-disabled') === 'true';
        if (r.left < -0.5 || r.right > innerWidth + 0.5) bad.push(`${cn}: outside the frame ${JSON.stringify(r)}`);
        // A native checkbox or radio is drawn by its label's own control; the label is what a pointer reaches.
        const native = c instanceof HTMLInputElement && (c.type === 'checkbox' || c.type === 'radio');
        const hit = native || disabled ? c : document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        if (!hit || !(hit === c || c.contains(hit) || (hit as Element).closest('label')?.contains(c))) bad.push(`${cn}: not hit at its centre (${JSON.stringify(r)}, hit ${hit ? `${hit.tagName.toLowerCase()}.${(hit as HTMLElement).className.toString().slice(0, 60)}` : 'nothing'})`);
        for (const t of [c, ...c.querySelectorAll('span, p')]) {
          if (t.closest('.sr-only')) continue;
          const ellipsis = allowEllipsis && getComputedStyle(t).textOverflow === 'ellipsis'; // a row label cut with an ellipsis is the sidebar's design
          if (t.scrollWidth > t.clientWidth + 1 && getComputedStyle(t).overflowX !== 'visible' && !ellipsis) bad.push(`${cn}: label cut (${t.scrollWidth} > ${t.clientWidth})`);
        }
      }
    }
    return bad;
  }, { scopeSelector: scope, allowEllipsis });
}

type Surface = { name: string; search?: string; plugins?: boolean; open: (page: Page, frame: ReturnType<EmbedHost['frame']>) => Promise<void> };

const SEARCH = '?view=sidebar&hostViews=1';
const projectRow = (f: ReturnType<EmbedHost['frame']>) => f.locator(`[data-project-row="${PROJECT}"]`);
const worktreeHead = (f: ReturnType<EmbedHost['frame']>) => f.locator('[data-worktree-row]').first();
async function toProjects(f: ReturnType<EmbedHost['frame']>) { await f.getByRole('tab', { name: 'Projects' }).click(); await expect(projectRow(f)).toBeVisible(); }
/** The Projects tab, where an open project row lists its worktree rows. */
async function openWorktrees(f: ReturnType<EmbedHost['frame']>) {
  await toProjects(f);
  await expect(worktreeHead(f)).toBeVisible();
}
const pick = (f: ReturnType<EmbedHost['frame']>, name: string | RegExp) => f.getByRole('menuitem', { name }).click();
const projectMenu = async (f: ReturnType<EmbedHost['frame']>) => { await toProjects(f); await projectRow(f).getByRole('button', { name: 'Project menu' }).press('ArrowDown'); };
const worktreeMenu = async (f: ReturnType<EmbedHost['frame']>) => { await openWorktrees(f); await worktreeHead(f).getByRole('button', { name: 'Worktree menu' }).press('ArrowDown'); };
const actionsMenu = (f: ReturnType<EmbedHost['frame']>) => f.getByRole('button', { name: 'Project actions' }).click();
const topicSwitcher = async (f: ReturnType<EmbedHost['frame']>) => {
  await f.getByRole('button', { name: 'Switch topic' }).click();
  await expect(f.getByRole('menu', { name: 'Topics' })).toBeVisible();
};
const conductorMenu = async (f: ReturnType<EmbedHost['frame']>) => {
  const tab = f.getByRole('tab', { name: 'Conductors' });
  if (await tab.count()) await tab.click();
  await f.locator('[data-conductor] > [data-row]').first().getByRole('button', { name: 'Conductor menu' }).press('ArrowDown');
  await expect(f.getByRole('menuitem', { name: 'Move to topic' })).toBeVisible();
};

const SURFACES: Surface[] = [
  { name: 'the Project actions menu', open: async (_p, f) => { await actionsMenu(f); } },
  { name: 'the project ⋮ menu', open: async (_p, f) => { await projectMenu(f); } },
  { name: 'the worktree ⋮ menu', open: async (_p, f) => { await worktreeMenu(f); } },
  { name: 'the Project actions menu with host views (Costs)', search: SEARCH, open: async (_p, f) => { await actionsMenu(f); } },
  { name: 'the project ⋮ menu with plugin items', search: SEARCH, plugins: true, open: async (_p, f) => { await projectMenu(f); } },
  { name: 'the worktree ⋮ menu with plugin items', search: SEARCH, plugins: true, open: async (_p, f) => { await worktreeMenu(f); } },
  { name: 'the Power menu', open: async (_p, f) => { await f.getByRole('button', { name: 'Power' }).click(); } },
  { name: 'the filter scope select', open: async (_p, f) => { await toProjects(f); await f.getByRole('combobox', { name: 'Filter by conductor' }).click(); } },
  { name: 'the app switcher', search: SEARCH, open: async (_p, f) => { await f.locator('[data-app-switcher]').click(); } },
  { name: 'the topic switcher', open: async (_p, f) => { await topicSwitcher(f); } },
  { name: 'the Conductor menu', open: async (_p, f) => { await conductorMenu(f); } },
  { name: "the Conductor menu's Move to topic submenu", open: async (_p, f) => {
    await conductorMenu(f);
    await pick(f, 'Move to topic');
    await expect(f.getByRole('menuitemradio', { name: new RegExp(TOPIC) })).toBeVisible();
  } },
  { name: 'the New topic dialog', open: async (_p, f) => {
    await topicSwitcher(f);
    await f.getByRole('menuitem', { name: 'New topic' }).click();
    await expect(f.getByRole('dialog', { name: 'New topic' })).toBeVisible();
  } },
  { name: 'the New project dialog', open: async (_p, f) => { await actionsMenu(f); await pick(f, /New project/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the Add existing directory dialog', open: async (_p, f) => { await actionsMenu(f); await pick(f, /Add existing directory/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the New workspace dialog', open: async (_p, f) => { await actionsMenu(f); await pick(f, /New workspace/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the New session dialog', open: async (_p, f) => { await projectMenu(f); await pick(f, /New session/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the New session in worktree dialog', open: async (_p, f) => { await worktreeMenu(f); await pick(f, /New session in this worktree/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the Edit conventions dialog', open: async (_p, f) => { await projectMenu(f); await pick(f, /Edit conventions/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the Delete project dialog', open: async (_p, f) => { await projectMenu(f); await pick(f, /Delete…/); await expect(f.getByRole('dialog')).toBeVisible(); } },
  { name: 'the Remove worktree dialog', open: async (_p, f) => { await worktreeMenu(f); await pick(f, /Remove worktree/); await expect(f.getByRole('alertdialog').or(f.getByRole('dialog'))).toBeVisible(); } },
  { name: 'the archive confirmation', open: async (_p, f) => {
    await toProjects(f);
    await f.locator(`[data-session-row][data-place="${PROJECT}"]`).first().getByRole('button', { name: 'Session menu' }).press('ArrowDown');
    await pick(f, /Archive session/);
    await expect(f.getByRole('alertdialog').or(f.getByRole('dialog'))).toBeVisible();
  } },
];

for (const s of SURFACES) {
  // Invariant: at 220px the surface fits the frame — every control inside it, hit at its centre, its label uncut, no sideways overflow.
  test(`at 220px ${s.name} fits the frame`, async ({ page, cc }) => {
    const host = await startEmbedHost(cc);
    try {
      if (s.plugins) await stubPluginCatalog(page);
      await openSidebar(page, host, s.search ?? '?view=sidebar', 220);
      await s.open(page, host.frame(page));
      const bad = await violations(ccFrame(page, host), false);
      expect(bad, bad.join('\n')).toEqual([]);
    } finally {
      await host.close();
    }
  });
}

// Invariant: at 220px the toast a created topic raises shows its Switch button inside the frame, hit at its centre and
// uncut, and a click on it makes the topic the scope.
test("at 220px the new topic toast's Switch button fits the frame and works", async ({ page, cc }) => {
  const host = await startEmbedHost(cc);
  const name = `${test.info().project.name} topic toast with a long name `.padEnd(40, '0').slice(0, 40);
  try {
    await openSidebar(page, host, '?view=sidebar', 220);
    const f = host.frame(page);
    await topicSwitcher(f);
    await f.getByRole('menuitem', { name: 'New topic' }).click();
    const dialog = f.getByRole('dialog', { name: 'New topic' });
    await dialog.getByLabel('Topic name').fill(name);
    await dialog.getByRole('button', { name: 'Create' }).click();
    const button = f.locator('[data-sonner-toast]').getByRole('button', { name: 'Switch' });
    await expect(button).toBeVisible();
    // Polled: the toast slides in by CSS transition.
    await expect.poll(() => button.evaluate((b) => {
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return {
        inside: r.width > 0 && r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
        hit: !!hit && (hit === b || b.contains(hit)),
        uncut: b.scrollWidth <= b.clientWidth + 1,
      };
    })).toEqual({ inside: true, hit: true, uncut: true });
    await button.click();
    await expect(f.getByRole('heading', { level: 1 })).toHaveText(name);
  } finally {
    const doc = await api(cc, 'GET', '/api/topics');
    const made = (doc.body.topics as { id: string; name: string }[]).find((t) => t.name === name);
    if (made) await api(cc, 'DELETE', `/api/topics/${made.id}`);
    await host.close();
  }
});

// Invariant: the New session dialog of a long-named project at a wider frame (560px) is as sound as at 220: the name is
// ellipsized, no control is clipped or covered, nothing overflows the dialog.
test('at 560px the New session dialog of a long-named project fits the frame and ellipsizes the name', async ({ page, cc }) => {
  const host = await startEmbedHost(cc);
  try {
    const longName = 'long-project-name-that-cannot-fit-in-the-dialogs-column-'.repeat(2) + '0123456789';
    await api(cc, 'POST', '/api/projects', { name: longName });
    await openSidebar(page, host, '?view=sidebar', 560);
    const f = host.frame(page);
    await f.getByRole('tab', { name: 'Projects' }).click();
    await f.locator(`[data-project-row="${longName}"]`).getByRole('button', { name: 'Project menu' }).press('ArrowDown');
    await pick(f, /New session/);
    await expect(f.getByRole('dialog')).toBeVisible();
    const frame = ccFrame(page, host);
    const bad = await violations(frame, false);
    expect(bad, bad.join('\n')).toEqual([]);
    const name = await frame.evaluate(() => {
      const n = document.querySelector('[role="dialog"] p span[title]') as HTMLElement;
      return { cut: n.scrollWidth > n.clientWidth, ellipsis: getComputedStyle(n).textOverflow };
    });
    expect(name.ellipsis).toBe('ellipsis');
    expect(name.cut, 'the name is longer than its room').toBe(true);
  } finally {
    await host.close();
  }
});
