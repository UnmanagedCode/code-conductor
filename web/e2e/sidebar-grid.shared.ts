// The sidebar's tree grid in a real browser: what happy-dom cannot measure. One indent grid in both tabs, one right
// gutter for times and roll-ups, a ⋮ that costs no width on a pointer device, hit areas and tooltips that stay clear of
// their neighbours, the sticky open project row, the slot an embedder's host-view setting cannot move, and the room a
// row's label gets against the layout it replaced. The bodies are shared by the per-project spec file.
import type { Frame, Locator, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { api, createProject, mcpCall, spawnSession } from './harness/api.ts';
import { seedTranscript } from './harness/transcript.ts';
import { startEmbedHost } from './harness/embedHost.ts';
import { gone, idleInst, insts, spawnConductor, spawnWorker } from './flows/fleet.ts';
import { next, nextSidebar } from './flows/ui.ts';

type Ctx = { page: Page; cc: Cc };

/** The grid's constants, as `web/src/features/sidebar/tree.tsx` defines them: a depth-d row's slot starts SLOT0 + STEP·d right of its list. */
const SLOT0 = 20;
const STEP = 20;
/** The unread badge's gap to its time cell (the time cell's `ml-1`). */
const BADGE_GAP = 4;
/** The sidebar's width key (SIDEBAR_WIDTH_STORAGE_KEY, web/src/features/sidebar/derive.ts). */
const SIDEBAR_KEY = 'code-conductor:sidebar-width';
/** Unassigned filler projects after the grid project, so the Projects body scrolls past it. */
const FILLERS = 14;

const P = () => test.info().project.name;
const touch = () => P() !== 'desktop';

export type Seed = {
  G: string; W: string; wt: string;
  hD: string; hW1: string; hW2: string;
  a: string; aD: string; aW: string;
  l1: string; l1W: string; l2: string; l2W: string; l3: string; l3W: string; l4: string;
  b: string; d: string;
};
const seeds = new Map<string, Seed>();
export const seedOf = (): Seed => {
  const s = seeds.get(P());
  expect(s, 'fixture check: the grid fleet was seeded').toBeTruthy();
  return s!;
};

const ok = (r: { status: number; body: unknown }, what: string) => expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
const lead = (cc: Cc, caller: string) =>
  spawnWorker(cc, caller, { project: '.conduct', playbook: 'section-lead', stage: 'section-lead', mode: undefined });
const leadWorker = (cc: Cc, caller: string, project: string) =>
  spawnWorker(cc, caller, { project, playbook: 'freeform', stage: 'freeform', mode: undefined });
const handSession = async (cc: Cc, project: string, extra: Record<string, unknown>, title: string) => {
  const { id } = await spawnSession(cc, project, { persistent: true, ...extra });
  const i = await idleInst(cc, (x) => x.id === id, `hand session ${title} idle`);
  ok(await api(cc, 'PUT', `/api/sessions/${i.sessionId}/title`, { title }), 'PUT title');
  return i.sessionId;
};

/**
 * The spec's beforeAll, per Playwright project: workspace `Grid-<p>` holding `grid-<p>` (a direct hand session, and a
 * worktree of three sessions, its conductor worker unread) and `FILLERS` unassigned projects after it; conductor A (in
 * topic `Grid T <p>`) with a direct worker, the worktree worker, lead L1 → L2 → L3 each with a worker, and a collapsed
 * lead L4; conductor B in Other; and an inactive conductor D.
 */
export async function seedGrid({ cc }: { cc: Cc }, info: { project: { name: string } }): Promise<void> {
  const p = info.project.name;
  const G = `grid-${p}`;
  const W = `Grid-${p}`;
  await createProject(cc, G);
  ok(await api(cc, 'PUT', `/api/projects/${G}/workspace`, { workspace: W }), 'PUT workspace');
  for (let n = 0; n < FILLERS; n++) await createProject(cc, `grid-${p}-z${String(n).padStart(2, '0')}`);
  ok(await api(cc, 'POST', '/api/projects/.conduct/ensure'), 'ensure .conduct');

  const a = await spawnConductor(cc, false);
  ok(await api(cc, 'PUT', `/api/sessions/${a.sessionId}/title`, { title: `Grid A ${p}` }), 'PUT A title');
  const aD = await spawnWorker(cc, a.sessionId, { project: G });
  const aW = await spawnWorker(cc, a.sessionId, { project: G, createWorktree: true, name: `gw-${p}` });
  const wt = ((await insts(cc)) as { sessionId: string; worktree?: { worktreeName: string } | null }[])
    .find((i) => i.sessionId === aW.sessionId)?.worktree?.worktreeName;
  expect(wt, 'fixture check: the worktree worker reports its worktree').toBeTruthy();
  const hW1 = await handSession(cc, G, { worktree: wt }, `grid hand wt one ${p}`);
  const hW2 = await handSession(cc, G, { worktree: wt }, `grid hand wt two ${p}`);
  const hD = await handSession(cc, G, {}, `grid hand main ${p}`);
  // A turn the user has not viewed: the worktree worker is unread.
  const sent = await mcpCall(cc, 'send_prompt', { sessionId: aW.sessionId, text: 'grid: an unread turn' }, a.sessionId);
  expect(sent.isError, JSON.stringify(sent.content)).toBeFalsy();
  await idleInst(cc, (i) => i.sessionId === aW.sessionId, 'the unread worker idles again');

  const l1 = await lead(cc, a.sessionId);
  const l1W = await leadWorker(cc, l1.sessionId, G);
  const l2 = await lead(cc, l1.sessionId);
  const l2W = await leadWorker(cc, l2.sessionId, G);
  const l3 = await lead(cc, l2.sessionId);
  const l3W = await leadWorker(cc, l3.sessionId, G);
  const l4 = await lead(cc, a.sessionId);
  await leadWorker(cc, l4.sessionId, G);
  // A live persistent lead: its Conductor menu has nothing to offer, so its row has no ⋮.
  ok(await api(cc, 'POST', `/api/instances/${l4.id}/persist`), 'persist L4');

  const b = await spawnConductor(cc, false);
  ok(await api(cc, 'PUT', `/api/sessions/${b.sessionId}/title`, { title: `Grid B ${p}` }), 'PUT B title');
  // B asks in text, so Other's header rolls up (`1 waiting`) though Other has no ⋮.
  const asked = await mcpCall(cc, 'send_prompt', { sessionId: b.sessionId, text: 'ASK-TEXT' });
  expect(asked.isError, JSON.stringify(asked.content)).toBeFalsy();
  await expect.poll(async () => ((await insts(cc)) as { sessionId: string; awaitingUser?: string | null }[]).find((i) => i.sessionId === b.sessionId)?.awaitingUser ?? null,
    { message: 'fixture check: B waits on the user', timeout: 30_000 }).toBe('question');
  const topic = await api(cc, 'POST', '/api/topics', { name: `Grid T ${p}`, color: 'orange' });
  ok(topic, 'POST /api/topics');
  ok(await api(cc, 'PUT', `/api/topics/members/${a.sessionId}`, { topic: topic.body.topic.id }), 'PUT topic member');

  const d = await spawnConductor(cc, true);
  await seedTranscript(cc, d.id, `grid inactive ${p}`);
  await expect.poll(async () => ((await api<{ sessionId: string }[]>(cc, 'GET', '/api/projects/.conduct/sessions')).body).some((r) => r.sessionId === d.sessionId),
    { message: 'fixture check: D is listed on disk' }).toBe(true);
  await api(cc, 'DELETE', `/api/instances/${d.id}`);
  await gone(cc, d.id);

  seeds.set(p, {
    G, W, wt: wt!, hD, hW1, hW2, a: a.sessionId, aD: aD.sessionId, aW: aW.sessionId,
    l1: l1.sessionId, l1W: l1W.sessionId, l2: l2.sessionId, l2W: l2W.sessionId, l3: l3.sessionId, l3W: l3W.sessionId, l4: l4.sessionId,
    b: b.sessionId, d: d.sessionId,
  });
}

/** Waits out every finite animation and transition; a live dot's endless pulse never finishes. */
const settled = (page: Page | Frame) => page.locator('body').evaluate((el) => Promise.all(el.getAnimations({ subtree: true })
  .filter((x) => x.effect?.getComputedTiming().iterations !== Infinity).map((x) => x.finished.catch(() => undefined))));

/** Opens a conductor block's tree (`Show workers`), idempotently. */
async function expand(sb: Locator, sid: string) {
  const caret = sb.locator(`[data-conductor="${sid}"] > [data-row]`).getByRole('button', { name: 'Show workers', exact: true });
  await expect(caret, `fixture check: ${sid}'s block is listed`).toHaveCount(1);
  if ((await caret.getAttribute('aria-expanded')) !== 'true') await caret.click();
  await expect(caret).toHaveAttribute('aria-expanded', 'true');
}

/** The Conductors tab with A, L1, L2 and L3 expanded (L4 stays collapsed), the Inactive group open. */
async function conductorsOpen(page: Page, s: Seed): Promise<Locator> {
  await next.lens(page, 'conductors');
  const sb = nextSidebar(page);
  for (const sid of [s.a, s.l1, s.l2, s.l3]) await expand(sb, sid);
  await next.openInactive(page);
  await expect(sb.locator(`[data-session-row="${s.l3W}"]`), 'fixture check: the third-level lead lists its worker').toHaveCount(1);
  await settled(page);
  return sb.locator('[data-conductor-list]');
}

/** The Projects tab with the grid workspace and its worktree row open. */
async function projectsOpen(page: Page, s: Seed): Promise<Locator> {
  await next.lens(page, 'projects');
  const sb = nextSidebar(page);
  const band = sb.locator(`section[data-workspace="${s.W}"] > [data-workspace-band] > button[aria-expanded]`);
  if ((await band.getAttribute('aria-expanded')) !== 'true') await band.click();
  await expect(band).toHaveAttribute('aria-expanded', 'true');
  await next.openWorktree(page, s.G, s.wt);
  await expect(sb.locator(`[data-session-row="${s.hW1}"]`), 'fixture check: the worktree lists its sessions').toHaveCount(1);
  await settled(page);
  return sb.locator('[data-project-list]');
}

type RowGeo = {
  key: string; depth: number; kind: string;
  lead: number; text: { x: number; w: number };
  time: { l: number; r: number } | null; badge: { r: number } | null; rollup: { r: number } | null; act: { r: number; mode: string } | null;
};

/** Every laid-out tree row under `list`, x relative to the list's left edge, to 0.01px. */
const geometry = (list: Locator) => list.evaluate((root): RowGeo[] => {
  const x0 = root.getBoundingClientRect().left;
  const rel = (n: number) => Math.round((n - x0) * 100) / 100;
  const out: RowGeo[] = [];
  for (const row of root.querySelectorAll<HTMLElement>('[data-tree-row]')) {
    const r = row.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const line = row.querySelector(':scope > [data-line]')!;
    const box = (sel: string) => line.querySelector<HTMLElement>(sel)?.getBoundingClientRect() ?? null;
    const leadBox = box('[data-lead]')!;
    const text = box('[data-text]')!;
    const time = box('[data-col="time"]');
    const badge = box('[data-col="badge"]');
    const rollup = box('[data-col="rollup"]');
    const act = line.querySelector<HTMLElement>(':scope > [data-col="act"]');
    const key = row.closest('[data-session-row]')?.getAttribute('data-session-row')
      ?? row.parentElement?.getAttribute('data-conductor')
      ?? row.getAttribute('data-project-row') ?? row.getAttribute('data-worktree-row')
      ?? row.getAttribute('data-topic-head') ?? (row.textContent ?? '').trim().slice(0, 24);
    out.push({
      key: `${row.dataset.kind}:${key}`, depth: Number(row.dataset.depth), kind: row.dataset.kind!,
      lead: rel(leadBox.left), text: { x: rel(text.left), w: Math.round(text.width * 100) / 100 },
      time: time && { l: rel(time.left), r: rel(time.right) }, badge: badge && { r: rel(badge.right) },
      rollup: rollup && rollup.width > 0 ? { r: rel(rollup.right) } : null,
      act: act ? { r: rel(act.getBoundingClientRect().right), mode: act.dataset.kebabMode ?? '' } : null,
    });
  }
  return out;
});

const near = (a: number, b: number, tol = 0.5) => Math.abs(a - b) <= tol;

// Invariant: one indent grid in both tabs: every row's slot starts SLOT0 + STEP·depth right of its list, so a child's
// slot sits under its parent's text; a bound worker's stage line shows in both tabs; and one right gutter: every time
// cell and roll-up ends on one x, except where a notice puts the row's ⋮ in its own column on a pointer device, which
// then ends on that x; a badge ends BADGE_GAP left of its time.
export async function gridFlow({ page }: Ctx): Promise<void> {
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  for (const [tab, open] of [['conductors', conductorsOpen], ['projects', projectsOpen]] as const) {
    const list = await open(page, s);
    const rows = await geometry(list);
    const ctx = (r: RowGeo) => `${tab} ${r.key} @${r.depth}: ${JSON.stringify(r)}`;
    // The stage line shows in both tabs: the same bound worker carries it in each.
    await expect(list.locator(`[data-session-row="${s.l1W}"] [data-stage]`), `${tab}: the lead worker's stage line`).toHaveText('freeform');
    expect(rows.length, `fixture check: ${tab} lays out rows`).toBeGreaterThan(8);
    expect(new Set(rows.map((r) => r.depth)).size, `fixture check: ${tab} spans several depths`).toBeGreaterThan(2);
    for (const r of rows) expect.soft(r.lead, `the slot on the grid: ${ctx(r)}`).toBeCloseTo(SLOT0 + STEP * r.depth, 0);
    for (const r of rows) expect.soft(r.text.x, `the text one step right of the slot: ${ctx(r)}`).toBeCloseTo(SLOT0 + STEP * (r.depth + 1), 0);
    // On touch every ⋮ is a column, so the times and roll-ups alone share the gutter; on a pointer device a notice's column ⋮ ends on it.
    const column = (r: RowGeo) => !touch() && r.act?.mode === 'column';
    const ends = rows.filter((r) => !column(r)).flatMap((r) => [r.time?.r, r.rollup?.r].filter((x): x is number => x !== undefined));
    expect(ends.length, `fixture check: ${tab} has times and roll-ups`).toBeGreaterThan(4);
    const gutter = ends[0];
    for (const r of rows) {
      if (column(r)) {
        expect.soft(near(r.act!.r, gutter), `a column ⋮ ends on the gutter (${gutter}): ${ctx(r)}`).toBe(true);
        continue;
      }
      if (r.time) expect.soft(near(r.time.r, gutter), `the time ends on the gutter (${gutter}): ${ctx(r)}`).toBe(true);
      if (r.rollup) expect.soft(near(r.rollup.r, gutter), `the roll-up ends on the gutter (${gutter}): ${ctx(r)}`).toBe(true);
      if (r.badge && r.time) expect.soft(near(r.badge.r, r.time.l - BADGE_GAP), `the badge ends ${BADGE_GAP}px before its time: ${ctx(r)}`).toBe(true);
    }
    if (tab === 'projects') {
      // A project row, open or closed, sticky or not, lies inside its own list item: never drawn over the next one.
      const list = await open(page, s);
      const fold = list.locator(`li[data-project="${s.G}-z00"] > [data-project-row] > [data-chevron]`);
      // A filler project has no worktree and no session, so it starts closed.
      await expect(fold).toHaveAttribute('aria-expanded', 'false');
      const { spills, closed } = await list.evaluate((root) => {
        const items = [...root.querySelectorAll('li[data-project]')];
        const spills = items.flatMap((li) => {
          const row = li.querySelector(':scope > [data-project-row]');
          if (!row) return [];
          const l = li.getBoundingClientRect();
          const r = row.getBoundingClientRect();
          return r.top < l.top - 0.5 || r.bottom > l.bottom + 0.5 ? [`${li.getAttribute('data-project')}: row ${r.top}–${r.bottom} in item ${l.top}–${l.bottom}`] : [];
        });
        const closed = items.filter((li) => li.querySelector(':scope > [data-project-row] > [data-chevron][aria-expanded="false"]')).length;
        return { spills, closed };
      });
      expect(closed, 'fixture check: a closed project row is listed').toBeGreaterThan(0);
      expect(spills, 'every project row lies inside its list item').toEqual([]);
    }
    if (tab === 'conductors') {
      // Rows with no ⋮ keep the ⋮ column on touch, so their roll-up or time still ends on the gutter checked above.
      const other = rows.find((r) => r.key === 'section:other');
      expect(other?.rollup && other.act === null, `fixture check: Other rolls up and has no ⋮: ${JSON.stringify(other)}`).toBe(true);
      const l4 = rows.find((r) => r.key === `conductor:${s.l4}`);
      expect(l4?.time && l4.act === null, `fixture check: the persistent lead L4 shows its time and has no ⋮: ${JSON.stringify(l4)}`).toBe(true);
      expect(rows.some((r) => r.kind === 'section' && r.rollup), 'fixture check: a section header rolls up').toBe(true);
      expect(rows.some((r) => r.badge), 'fixture check: an unread row shows its badge').toBe(true);
    }
  }
}

// Invariant: the ⋮ costs no width on a pointer device: a hover leaves the row's text width as it was, and the ⋮ ends on
// the time column's right edge; on touch every ⋮ shows with no hover and all end on one x.
export async function kebabFlow({ page }: Ctx): Promise<void> {
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  const list = await conductorsOpen(page, s);
  const rows = await geometry(list);
  const withMenu = rows.filter((r) => r.act);
  expect(withMenu.length, 'fixture check: rows carry a ⋮').toBeGreaterThan(4);
  if (touch()) {
    const right = withMenu[0].act!.r;
    for (const r of withMenu) expect.soft(near(r.act!.r, right), `every ⋮ ends on one x: ${JSON.stringify(r)}`).toBe(true);
    const op = await list.locator('[data-col="act"]').evaluateAll((es) => es.filter((e) => e.getBoundingClientRect().width > 0).map((e) => getComputedStyle(e).opacity));
    expect(op.every((o) => o === '1'), `touch: every ⋮ shows unhovered: ${op}`).toBe(true);
    return;
  }
  const worker = list.locator(`[data-session-row="${s.aD}"] > [data-row]`);
  const geoOf = async () => (await geometry(list)).find((r) => r.key === `session:${s.aD}`)!;
  await page.mouse.move(1, 1);
  const before = await geoOf();
  await worker.hover();
  await expect.poll(() => worker.locator(':scope > [data-line] > [data-col="act"]').evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
  const after = await geoOf();
  expect(after.text.w, `a hover leaves the text width: ${JSON.stringify({ before, after })}`).toBe(before.text.w);
  expect(near(after.act!.r, before.time!.r), `the ⋮ ends on the time column: ${JSON.stringify({ before, after })}`).toBe(true);
}

// Invariant: a chevron and its row's commit-history button are each at least 24×24 (32 tall on touch) and never
// overlap; on touch a real tap 3px inside the chevron's left or right edge toggles it and opens no session.
export async function hitAreaFlow({ page }: Ctx): Promise<void> {
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  await projectsOpen(page, s);
  const row = nextSidebar(page).locator(`li[data-project="${s.G}"] > [data-project-row]`);
  const chevron = row.locator(':scope > [data-chevron]');
  const history = row.getByRole('button', { name: 'Commit history', exact: true });
  const c = (await chevron.boundingBox())!;
  const h = (await history.boundingBox())!;
  const minH = touch() ? 32 : 24;
  for (const [name, b] of [['chevron', c], ['commit history', h]] as const) {
    expect.soft(b.width, `${name} width: ${JSON.stringify(b)}`).toBeGreaterThanOrEqual(24);
    expect.soft(b.height, `${name} height: ${JSON.stringify(b)}`).toBeGreaterThanOrEqual(minH);
  }
  const overlap = c.x < h.x + h.width - 0.5 && h.x < c.x + c.width - 0.5 && c.y < h.y + h.height - 0.5 && h.y < c.y + c.height - 0.5;
  expect(overlap, `the chevron and commit history do not overlap: ${JSON.stringify({ c, h })}`).toBe(false);
  if (!touch()) return;
  const hash = () => page.evaluate(() => location.hash);
  const startHash = await hash();
  for (const edge of ['left', 'right'] as const) {
    // Measured before each tap: the first tap folds the row.
    const now = (await chevron.boundingBox())!;
    const x = edge === 'left' ? now.x + 3 : now.x + now.width - 3;
    const was = await chevron.getAttribute('aria-expanded');
    await page.touchscreen.tap(x, now.y + now.height / 2);
    await expect(chevron, `a tap 3px inside the ${edge} edge (x=${x}, ${JSON.stringify(now)}) toggles the project row`).toHaveAttribute('aria-expanded', was === 'true' ? 'false' : 'true');
    expect(await hash(), 'the tap opens no session').toBe(startHash);
  }
}

// Invariant: on a pointer device the commit-history tooltip opens right of its icon within its own row's height, and the
// Topic menu and Strip Archive tooltips stay inside the viewport.
export async function tooltipFlow({ page }: Ctx): Promise<void> {
  test.skip(touch(), 'tooltips open on hover');
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  const tip = page.locator('[data-slot="tooltip-content"]');
  const view = page.viewportSize()!;
  const away = () => page.mouse.move(view.width - 5, Math.round(view.height / 2), { steps: 5 });
  const inside = (b: { x: number; y: number; width: number; height: number }) => b.x >= 0 && b.y >= 0 && b.x + b.width <= view.width && b.y + b.height <= view.height;

  await projectsOpen(page, s);
  const row = nextSidebar(page).locator(`li[data-project="${s.G}"] > [data-project-row]`);
  const history = row.getByRole('button', { name: 'Commit history', exact: true });
  await history.hover();
  await expect(tip).toBeVisible();
  const t = (await tip.boundingBox())!;
  const r = (await row.boundingBox())!;
  const icon = (await history.locator('svg').boundingBox())!;
  expect.soft(t.y >= r.y - 0.5 && t.y + t.height <= r.y + r.height + 0.5, `within the row's height: ${JSON.stringify({ t, r })}`).toBe(true);
  expect.soft(t.x, `right of the icon: ${JSON.stringify({ t, icon })}`).toBeGreaterThanOrEqual(icon.x + icon.width);
  // Off every trigger (the sidebar's top-left corner is the topic switcher's, with a tooltip of its own), in steps: a
  // tooltip closes on a pointer move outside its grace area after the leave, which one jump never sends.
  await away();
  await expect(tip).toHaveCount(0);

  await next.lens(page, 'conductors');
  const head = nextSidebar(page).locator('[data-topic-head]').filter({ hasText: `Grid T ${P()}` });
  await head.hover();
  await head.getByRole('button', { name: 'Topic menu', exact: true }).hover();
  await expect(tip).toBeVisible();
  expect.soft(inside((await tip.boundingBox())!), `the Topic menu tooltip is inside the viewport: ${JSON.stringify(await tip.boundingBox())}`).toBe(true);
  await away();
  await expect(tip).toHaveCount(0);

  // A hand-spawned session: the strip lists hand sessions and conductors, never a conducted worker.
  const entry = nextSidebar(page).locator(`[data-strip-entry="${s.hD}"]`);
  await expect(entry, 'fixture check: the hand session is in the strip').toHaveCount(1);
  await entry.hover();
  await next.sessionClose(entry).hover();
  await expect(tip).toBeVisible();
  expect.soft(inside((await tip.boundingBox())!), `the Strip × tooltip is inside the viewport: ${JSON.stringify(await tip.boundingBox())}`).toBe(true);
}

// Invariant: a hovered row's fill starts right of the rail it hangs on, never over it.
export async function hoverFillFlow({ page }: Ctx): Promise<void> {
  test.skip(touch(), 'hover is a pointer state');
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  await projectsOpen(page, s);
  const wrapper = nextSidebar(page).locator(`[data-session-row="${s.hW1}"]`);
  const row = wrapper.locator(':scope > [data-row]');
  await expect(row).toHaveAttribute('data-depth', '2');
  await row.hover();
  const { bg, rail } = await wrapper.evaluate((e) => {
    const li = e.closest('li')!;
    const rl = li.querySelector(':scope > [data-tree-rail], :scope > [data-tree-bar]')!.getBoundingClientRect();
    return { bg: e.querySelector(':scope > [data-row] > [data-row-bg]')!.getBoundingClientRect().left, rail: rl.right };
  });
  expect(bg, 'the fill starts right of the rail').toBeGreaterThanOrEqual(rail);
}

// Invariant: an open project row sticks under its band while its children scroll beneath it, and paints over them.
export async function stickyProjectFlow({ page }: Ctx): Promise<void> {
  test.setTimeout(120_000);
  const s = seedOf();
  await page.goto('/');
  await projectsOpen(page, s);
  const sb = nextSidebar(page);
  const body = sb.locator('[data-sidebar-body]');
  const li = sb.locator(`li[data-project="${s.G}"]`);
  const row = li.locator(':scope > [data-project-row]');
  const band = sb.locator(`section[data-workspace="${s.W}"] > [data-workspace-band]`);
  // Scroll so the project's own row would sit 20px above the band's bottom.
  await li.evaluate((e, by) => {
    const bodyEl = e.closest('[data-sidebar-body]')!;
    const bandEl = e.closest('section')!.querySelector('[data-workspace-band]')!;
    bodyEl.scrollTop += e.getBoundingClientRect().top - bandEl.getBoundingClientRect().bottom + by;
  }, 20);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  expect(await body.evaluate((e) => e.scrollTop), 'fixture check: the body scrolled').toBeGreaterThan(0);
  const b = (await band.boundingBox())!;
  const r = (await row.boundingBox())!;
  const l = (await li.boundingBox())!;
  expect(l.y, 'fixture check: the project scrolled under the band').toBeLessThan(b.y + b.height);
  expect(Math.abs(r.y - (b.y + b.height)), `the project row sits flush under the band: ${JSON.stringify({ b, r })}`).toBeLessThanOrEqual(1);
  const top = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-tree-row]')?.getAttribute('data-kind') ?? null,
    [r.x + r.width / 2, r.y + r.height - 2]);
  expect(top, 'the project row paints over the child scrolled beneath it').toBe('project');
}

// Invariant: an embedder's host-view setting never moves a row's text: with commit history hidden the slot stays.
export async function embedSlotFlow({ page, cc }: Ctx): Promise<void> {
  test.skip(P() !== 'desktop', 'one embedded frame width is enough');
  test.setTimeout(120_000);
  const s = seedOf();
  const host = await startEmbedHost(cc);
  try {
    const xs: Record<string, number[]> = {};
    for (const hv of ['0', '1']) {
      await host.open(page, `?view=sidebar&hostViews=${hv}`, 288);
      const f = host.frame(page);
      await expect(f.locator('[data-sidebar]')).toBeVisible();
      await f.getByRole('tab', { name: 'Projects' }).click();
      const band = f.locator(`section[data-workspace="${s.W}"] > [data-workspace-band] > button[aria-expanded]`);
      if ((await band.getAttribute('aria-expanded')) !== 'true') await band.click();
      await expect(band).toHaveAttribute('aria-expanded', 'true');
      const proj = f.locator(`li[data-project="${s.G}"] > [data-project-row] > [data-line] [data-text]`);
      const wtRow = f.locator(`[data-worktree="${s.G}:${s.wt}"] > [data-worktree-row] > [data-line] [data-text]`);
      await expect(proj).toBeVisible();
      await expect(wtRow).toBeVisible();
      await expect(f.locator(`li[data-project="${s.G}"]`).getByRole('button', { name: 'Commit history' }), `fixture check: commit history ${hv === '1' ? 'shown' : 'hidden'}`)
        .toHaveCount(hv === '1' ? 2 : 0);
      xs[hv] = [(await proj.boundingBox())!.x, (await wtRow.boundingBox())!.x];
    }
    expect(xs['0'], 'the text starts at the same x with host views off and on').toEqual(xs['1']);
  } finally {
    await host.close();
  }
}

/**
 * Floors, in px, for each `WidthRow` row's label width, per sidebar width (`code-conductor:sidebar-width`):
 * - `projects*` and `conductorsWorktree`: the label widths these rows must keep.
 * - `conductorsDirect` and the `lead*Worker` rows: a deliberately lower bound accepted for these Conductors rows, which
 *   pins them against further loss.
 * Reproduce with `widthsAt` on the desktop project (1440×900 viewport) after `seedGrid`, at sidebar widths 414 and 288.
 */
export const WIDTH_BASELINE: Record<number, Record<WidthRow, number>> = {
  414: { projectsWorktree: 256, projectsDirect: 275, conductorsWorktree: 222, conductorsDirect: 265, leadWorker: 245, lead2Worker: 225, lead3Worker: 205 },
  288: { projectsWorktree: 130, projectsDirect: 149, conductorsWorktree: 96, conductorsDirect: 139, leadWorker: 119, lead2Worker: 99, lead3Worker: 79 },
};
export type WidthRow = 'projectsWorktree' | 'projectsDirect' | 'conductorsWorktree' | 'conductorsDirect' | 'leadWorker' | 'lead2Worker' | 'lead3Worker';

/** A session row's label box (`[data-text]`). */
const labelWidth = (row: Locator) => row.evaluate((e) => {
  const label = e.querySelector<HTMLElement>(':scope > [data-line] [data-text]');
  if (!label) throw new Error('no label box');
  return Math.round(label.getBoundingClientRect().width * 100) / 100;
});

/** Each WidthRow row's label width with the sidebar `width` px wide. */
export async function widthsAt(page: Page, s: Seed, width: number): Promise<Record<WidthRow, number>> {
  await page.addInitScript(([key, w]) => localStorage.setItem(key, w), [SIDEBAR_KEY, String(width)]);
  await page.goto('/');
  const sb = nextSidebar(page);
  await expect.poll(() => sb.evaluate((e, w) => Math.abs(e.getBoundingClientRect().width - w) <= 2, width), { message: 'fixture check: the sidebar width' }).toBe(true);
  const list = await projectsOpen(page, s);
  const out = {} as Record<WidthRow, number>;
  out.projectsWorktree = await labelWidth(list.locator(`[data-session-row="${s.hW1}"] > [data-row]`));
  out.projectsDirect = await labelWidth(list.locator(`[data-session-row="${s.hD}"] > [data-row]`));
  const clist = await conductorsOpen(page, s);
  const row = (sid: string) => clist.locator(`[data-session-row="${sid}"] > [data-row]`);
  out.conductorsWorktree = await labelWidth(row(s.aW));
  out.conductorsDirect = await labelWidth(row(s.aD));
  out.leadWorker = await labelWidth(row(s.l1W));
  out.lead2Worker = await labelWidth(row(s.l2W));
  out.lead3Worker = await labelWidth(row(s.l3W));
  return out;
}

// Invariant: at sidebar widths 414 and 288 no WidthRow row's label is narrower than its WIDTH_BASELINE floor: the width
// Projects rows and Conductors worktree workers must keep, a lower accepted bound for Conductors direct and lead workers.
export async function widthBarFlow({ page }: Ctx): Promise<void> {
  test.skip(P() !== 'desktop', 'the sidebar width is a desktop setting');
  test.setTimeout(120_000);
  const s = seedOf();
  for (const width of [414, 288]) {
    const got = await widthsAt(page, s, width);
    await test.info().attach(`widths-${width}`, { body: JSON.stringify({ got, baseline: WIDTH_BASELINE[width] }, null, 2), contentType: 'application/json' });
    for (const [k, v] of Object.entries(WIDTH_BASELINE[width]) as [WidthRow, number][]) {
      expect.soft(got[k], `${k} at ${width}px: ${JSON.stringify(got)}`).toBeGreaterThanOrEqual(v - 0.5);
    }
  }
}
