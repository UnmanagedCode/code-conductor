// The Conductors lens: the expanded tree's actions and stage lines, the Inactive group, ↑ and the Conductor menu, and the lens
// geometry, end to end on a real server. The bodies are shared by the per-project spec files.
import type { Locator, Page } from '@playwright/test';
import { api, createProject, mcpCall } from './harness/api.ts';
import { expect, test, type Cc } from './harness/fixtures.ts';
import { seedTranscript } from './harness/transcript.ts';
import { archived, gone, insts, spawnConductor, spawnWorker } from './flows/fleet.ts';
import { next, nextSidebar } from './flows/ui.ts';

type Ctx = { page: Page; cc: Cc };
type Inst = { id: string; sessionId: string; status: string; persistent?: boolean; playbook?: string | null; stage?: string | null; worktree?: { worktreeName: string } | null };

const label = (s: string) => `e2e-cl-${s}-${test.info().project.name}`;
/** The row review, a loose spawn/remove button and the close actions: none may appear in a conductor tree. */
const NEVER_IN_TREE = ['Review changes', 'New session in this worktree', 'Remove worktree', 'Stop session', 'Archive session (keeps history)'];

// Invariant: the expanded tree carries commit history and the project and worktree ⋮ menus, whose worktree menu holds New session
// in this worktree then Remove worktree…, and no row review, loose spawn/remove or close action; ↑ sits on exactly
// the live normal conductor and worker rows of the lens, once each; a stage line shows exactly on a bound worker, matching /api/instances.
export async function treeFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(180_000);
  const P = label('tree');
  await createProject(cc, P);
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const a = await spawnConductor(cc, false);
  const b = await spawnConductor(cc, true);
  const main = await spawnWorker(cc, a.sessionId, { project: P });
  const inWt = await spawnWorker(cc, a.sessionId, { project: P, createWorktree: true, name: label('wt') });
  const listed = JSON.parse((await mcpCall(cc, 'list_playbooks', {}, a.sessionId)).content[0].text);
  type Pb = { id: string; entryStages?: string[]; spawnableStages?: string[] };
  const pb = ((listed.playbooks ?? []) as Pb[]).find((p) => (p.entryStages ?? []).some((s) => (p.spawnableStages ?? []).includes(s)));
  expect(pb, 'fixture: list_playbooks offers a playbook with a spawnable entry stage').toBeTruthy();
  const stage = pb!.entryStages!.find((s) => pb!.spawnableStages!.includes(s));
  // No explicit mode: a stage may pin one, and a conflicting value is refused.
  const bound = await spawnWorker(cc, a.sessionId, { project: P, playbook: pb!.id, stage, mode: undefined });
  const boundInst = ((await insts(cc)) as Inst[]).find((i) => i.sessionId === bound.sessionId)!;
  const expectedStage = [boundInst.playbook, boundInst.stage].filter(Boolean).join(' · ');
  expect(expectedStage, 'fixture: the bound worker reports its binding').not.toBe('');

  await next.open(page);
  const sb = nextSidebar(page);
  await next.lens(page, 'conductors');
  await expect(sb.locator(`[data-conductor="${a.sessionId}"]`)).toHaveCount(1);
  await expect(sb.locator(`[data-conductor="${b.sessionId}"]`)).toHaveCount(1);
  for (const w of [main, inWt, bound]) await expect(await next.treeWorkerRow(page, a.sessionId, w.sessionId)).toHaveCount(1);

  await test.step('the tree carries the row menus', async () => {
    const tree = sb.locator(`[data-conductor="${a.sessionId}"] [data-conductor-tree]`);
    const wtName = ((await insts(cc)) as Inst[]).find((i) => i.sessionId === inWt.sessionId)?.worktree?.worktreeName;
    expect(wtName, 'fixture: the worktree worker reports its worktree').toBeTruthy();
    const head = tree.locator(`[data-worktree-row="${wtName}"]`);
    const trigger = head.getByRole('button', { name: 'Worktree menu', exact: true });
    // The worktree ⋮ shows once the project list carries the worktree.
    await expect(trigger).toHaveCount(1);
    const actions = await tree.locator('button[aria-label]').evaluateAll((bs) => [...new Set(bs.map((x) => x.getAttribute('aria-label')))]);
    for (const l of ['Commit history', 'Project menu', 'Worktree menu']) expect(actions, l).toContain(l);
    for (const l of NEVER_IN_TREE) expect(actions, l).not.toContain(l);
    // The ⋮ is hover-revealed on a pointer device and always shown on touch.
    if (!(await page.evaluate(() => matchMedia('(hover: none)').matches))) await head.hover();
    await trigger.click();
    await expect(page.getByRole('menuitem')).toHaveText(['New session in this worktree', 'Remove worktree…']);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await next.lens(page, 'projects');
    const row = await next.projectRow(page, P);
    await expect(row.getByRole('button', { name: 'Project menu' }), 'positive control: the Projects lens offers it').toHaveCount(1);
    await next.lens(page, 'conductors');
    await expect(await next.treeWorkerRow(page, a.sessionId, main.sessionId)).toHaveCount(1);
  });

  await test.step('↑ on exactly the live normal worker rows; a conductor row has none (its Make persistent is in its menu)', async () => {
    const all = (await insts(cc)) as Inst[];
    const liveNormal = new Set(all.filter((i) => i.persistent !== true && i.status !== 'exited' && i.status !== 'crashed').map((i) => i.sessionId));
    const seen = await sb.locator('[data-conductor-list]').evaluate((list) => {
      const up = 'button[aria-label="Make persistent"]';
      const rows = [
        ...[...list.querySelectorAll<HTMLElement>('[data-conductor-tree] [data-session-row]')]
          .map((r) => ({ kind: 'worker', sid: r.dataset.sessionRow!, n: r.querySelectorAll(up).length })),
        ...[...list.querySelectorAll<HTMLElement>('[data-conductor]')]
          .map((blk) => ({ kind: 'conductor', sid: blk.dataset.conductor!, n: blk.querySelector(':scope > [data-row]')!.querySelectorAll(up).length })),
      ];
      return { rows, total: list.querySelectorAll(up).length };
    });
    const ctx = JSON.stringify({ seen, liveNormal: [...liveNormal] });
    expect(seen.rows.some((r) => r.kind === 'worker' && liveNormal.has(r.sid)), `fixture: a live normal worker row: ${ctx}`).toBe(true);
    expect(seen.rows.some((r) => r.kind === 'conductor' && r.sid === b.sessionId), `fixture: a persistent conductor row: ${ctx}`).toBe(true);
    for (const r of seen.rows) expect(r.n, `${r.kind} ${r.sid}: ${ctx}`).toBe(r.kind === 'worker' && liveNormal.has(r.sid) ? 1 : 0);
    expect(seen.total, `no ↑ outside a conductor or worker row: ${ctx}`).toBe(seen.rows.reduce((n, r) => n + r.n, 0));
  });

  await test.step('a stage line only when bound', async () => {
    const stageOf = async (sid: string) => (await next.treeWorkerRow(page, a.sessionId, sid)).locator('[data-stage]');
    await expect(await stageOf(bound.sessionId)).toHaveText(expectedStage);
    await expect(await stageOf(main.sessionId)).toHaveCount(0);
    await expect(await stageOf(inWt.sessionId)).toHaveCount(0);
  });
}

// Invariant: a killed persistent conductor moves under a collapsed Inactive (1); a killed normal conductor is archived and is
// in no group, before and after a reload; the Conductor menu's Make persistent makes a live normal conductor persistent on the same row; its Archive archives an inactive
// conductor, and the group goes with its last member.
export async function inactiveFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(180_000);
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const a = await spawnConductor(cc, false);
  await api(cc, 'PUT', `/api/sessions/${a.sessionId}/title`, { title: label('alpha') });
  const b = await spawnConductor(cc, true);
  await seedTranscript(cc, b.id, label('bravo'));
  const c = await spawnConductor(cc, false);
  await seedTranscript(cc, c.id, label('charlie'));
  await expect.poll(async () => ((await api<{ sessionId: string }[]>(cc, 'GET', '/api/projects/.conduct/sessions')).body).some((r) => r.sessionId === b.sessionId),
    { message: 'fixture: B is listed on disk' }).toBe(true);

  await next.open(page);
  const sb = nextSidebar(page);
  await next.lens(page, 'conductors');
  await expect(sb.locator(`[data-conductor="${a.sessionId}"]`)).toHaveCount(1);
  await expect(sb.locator('[data-conductors-inactive]'), 'fixture: nothing inactive yet').toHaveCount(0);
  const block = (sid: string) => sb.locator(`[data-conductor="${sid}"]`);
  const toggle = sb.locator('[data-conductors-inactive] > button[aria-expanded]');

  await test.step('a killed conductor moves under a collapsed Inactive (1)', async () => {
    await api(cc, 'DELETE', `/api/instances/${b.id}`);
    await gone(cc, b.id);
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toHaveText(/\(1\)/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(block(b.sessionId)).toHaveCount(0);
    await next.openInactive(page);
    await expect(sb.locator(`[data-conductors-inactive] [data-conductor="${b.sessionId}"]`)).toHaveCount(1);
  });

  await test.step('an archived normal conductor is in no group', async () => {
    await api(cc, 'DELETE', `/api/instances/${c.id}`);
    await gone(cc, c.id);
    await archived(cc, '.conduct', c.sessionId);
    const plain = ((await api<{ sessionId: string }[]>(cc, 'GET', '/api/projects/.conduct/sessions')).body).some((r) => r.sessionId === c.sessionId);
    expect(plain, 'C in the plain .conduct listing').toBe(false);
    await expect(block(c.sessionId)).toHaveCount(0);
    await expect(toggle).toHaveText(/\(1\)/);
    await page.reload();
    await next.openInactive(page);
    // B is a disk row only: its inactive row proves the listing landed.
    await expect(sb.locator(`[data-conductors-inactive] [data-conductor="${b.sessionId}"]`)).toHaveCount(1);
    await expect(toggle).toHaveText(/\(1\)/);
    await expect(block(c.sessionId)).toHaveCount(0);
  });

  await test.step('the Conductor menu\'s Make persistent makes a live normal conductor persistent on the same row', async () => {
    const row = await next.conductorRow(page, a.sessionId);
    await row.evaluate((e) => { (e as HTMLElement & { __kept?: boolean }).__kept = true; });
    await row.getByRole('button', { name: 'Conductor menu' }).click();
    await page.getByRole('menuitem', { name: 'Make persistent' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Make persistent' }).click();
    await row.getByRole('button', { name: 'Conductor menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Park' }), 'positive control: the menu is open').toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Make persistent' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await row.evaluate((e) => (e as HTMLElement & { __kept?: boolean }).__kept === true), 'the same row node').toBe(true);
    await expect.poll(async () => ((await insts(cc)) as Inst[]).find((i) => i.id === a.id)?.persistent).toBe(true);
    await expect(sb.locator(`[data-conductors-inactive] [data-conductor="${a.sessionId}"]`)).toHaveCount(0);
  });

  await test.step('the Conductor menu\'s Archive archives an inactive conductor, and the empty group goes', async () => {
    await next.openInactive(page);
    const row = await next.conductorRow(page, b.sessionId);
    await row.hover();
    await row.getByRole('button', { name: 'Conductor menu' }).click();
    await page.getByRole('menuitem', { name: 'Archive session (keeps history)' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await archived(cc, '.conduct', b.sessionId);
    await expect(block(b.sessionId)).toHaveCount(0);
    await expect(sb.locator('[data-conductors-inactive]')).toHaveCount(0);
  });
}

/**
 * The approved lens geometry, in px right of [data-conductor-list]'s left edge: a conductor's status dot, its chips
 * and the folder of each project row in its tree share one column; the caret ends before it; nested groups step
 * the shared rail's width.
 */
const V6 = {
  caretGlyphLeft: 8, caretGlyphRight: 22, dot: 27, title: 41, chip: 27, chipCollapsed: 27,
  projectRow: 23, folder: 27, worktreeRow: 38, worktreeWorker: 53, directWorker: 38,
};

/** `loc`'s left edge relative to [data-conductor-list]'s, rounded to 0.5px. */
const leftOf = async (page: Page, loc: Locator): Promise<number> => {
  const x0 = (await nextSidebar(page).locator('[data-conductor-list]').boundingBox())!.x;
  return Math.round(((await loc.boundingBox())!.x - x0) * 2) / 2;
};

type Geometry = Record<keyof typeof V6, number> & { caretRight: number; leadDot: number; leadFolder: number };
/** The caret's 20px box on a fine pointer; on a coarse one it widens 2px each side, to the dot. */
const CARET_BOX = { left: 5, right: 25 };

/** Measures `a`'s block and its tree, and `lead`'s block in that tree, relative to the list's left edge, rounded to 0.5px. */
async function measure(page: Page, ids: { a: string; lead: string; P: string; LP: string; main: string; inWt: string }): Promise<Geometry> {
  return nextSidebar(page).locator('[data-conductor-list]').evaluate((list, ids) => {
    const x0 = list.getBoundingClientRect().left;
    const at = (root: Element, sel: string): number => {
      const e = root.querySelector(sel);
      if (!e) throw new Error(`no ${sel}`);
      return Math.round((e.getBoundingClientRect().left - x0) * 2) / 2;
    };
    const a = list.querySelector(`[data-conductor="${ids.a}"]`)!;
    const lead = a.querySelector(`:scope > [data-conductor-tree] > [data-conductor="${ids.lead}"]`)!;
    const proj = `:scope > [data-conductor-tree] > li > [data-project-row="${ids.P}"]`;
    const caret = a.querySelector(':scope > [data-row] > button[aria-label="Show workers"]')!;
    const glyph = caret.querySelector('svg')!.getBoundingClientRect();
    return {
      caretGlyphLeft: Math.round((glyph.left - x0) * 2) / 2,
      caretGlyphRight: Math.round((glyph.right - x0) * 2) / 2,
      caretRight: Math.round((caret.getBoundingClientRect().right - x0) * 2) / 2,
      dot: at(a, ':scope > [data-row] > [data-row-open] [data-dot]'),
      title: at(a, ':scope > [data-row] > [data-row-open] span.truncate'),
      chip: at(a, ':scope > [data-chips] > [data-chip]'),
      chipCollapsed: NaN,
      projectRow: at(a, proj),
      folder: at(a, `${proj} svg`),
      worktreeRow: at(a, ':scope > [data-conductor-tree] [data-worktree-row]'),
      worktreeWorker: at(a, `[data-session-row="${ids.inWt}"] > [data-row]`),
      directWorker: at(a, `[data-session-row="${ids.main}"] > [data-row]`),
      leadDot: at(lead, ':scope > [data-row] > [data-row-open] [data-dot]'),
      leadFolder: at(lead, `:scope > [data-conductor-tree] > li > [data-project-row="${ids.LP}"] svg`),
    };
  }, ids);
}

// Invariant: in the Conductors lens a conductor's status dot, its first chip (expanded and collapsed) and the folder of
// each project row in its tree start on one column, and a live section lead's dot and its tree's folders share one too;
// the 20px caret ends at or before the dot; the project row, worktree row and worker rows sit at the approved offsets,
// one rail step apart. On a coarse pointer the caret's own box spans its column and the row's full height, ending where
// the row's open button starts, and a real tap on each side of its 20px box toggles the tree while one on the dot opens
// the session; on a fine pointer the caret is its 20px box and a click on the dot opens the session.
export async function geometryFlow({ page, cc }: Ctx): Promise<void> {
  test.setTimeout(180_000);
  const P = label('geo');
  const LP = label('geo-lead');
  await createProject(cc, P);
  await createProject(cc, LP);
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const a = await spawnConductor(cc, false);
  const main = await spawnWorker(cc, a.sessionId, { project: P });
  const inWt = await spawnWorker(cc, a.sessionId, { project: P, createWorktree: true, name: label('geo-wt') });
  const lead = await spawnWorker(cc, a.sessionId, { project: '.conduct', playbook: 'section-lead', stage: 'section-lead', mode: undefined });
  // A section lead spawns under enforcement, so its worker names a run.
  await spawnWorker(cc, lead.sessionId, { project: LP, playbook: 'freeform', stage: 'freeform', mode: undefined });
  const ids = { a: a.sessionId, lead: lead.sessionId, P, LP, main: main.sessionId, inWt: inWt.sessionId };

  await next.open(page);
  const sb = nextSidebar(page);
  await next.lens(page, 'conductors');
  for (const w of [main, inWt]) await expect(await next.treeWorkerRow(page, a.sessionId, w.sessionId)).toHaveCount(1);
  const leadCaret = sb.locator(`[data-conductor="${lead.sessionId}"] > [data-row] button[aria-label="Show workers"]`);
  await expect(leadCaret, 'fixture: the section lead shows in its lead conductor\'s tree').toHaveCount(1);
  await leadCaret.click();
  await expect(sb.locator(`[data-conductor="${lead.sessionId}"] [data-project-row="${LP}"]`), 'fixture: the lead\'s tree lists its project').toHaveCount(1);
  const row = sb.locator(`[data-conductor="${a.sessionId}"] > [data-row]`);
  const caret = row.locator(':scope > button[aria-label="Show workers"]');
  await row.scrollIntoViewIfNeeded();

  await test.step('the dot, chip and folder column and the tree offsets', async () => {
    const g = await measure(page, ids);
    await caret.click();
    await expect(caret).toHaveAttribute('aria-expanded', 'false');
    g.chipCollapsed = await leftOf(page, sb.locator(`[data-conductor="${a.sessionId}"] > [data-chips] > [data-chip]`).first());
    const { leadDot, leadFolder, caretRight, ...top } = g;
    expect.soft(top, `the lens offsets: ${JSON.stringify(g)}`).toEqual(V6);
    expect.soft(leadFolder, `a section lead's folder sits on its dot's column: ${JSON.stringify(g)}`).toBe(leadDot);
    expect.soft(caretRight, 'the caret ends at or before the dot').toBeLessThanOrEqual(g.dot);
    await caret.click();
    await expect(caret).toHaveAttribute('aria-expanded', 'true');
  });

  await test.step('the caret\'s hit area: widened on touch only', async () => {
    await row.scrollIntoViewIfNeeded();
    const c = (await caret.boundingBox())!;
    const r = (await row.boundingBox())!;
    const dot = (await row.locator(':scope > [data-row-open] [data-dot]').boundingBox())!;
    const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    expect(coarse, 'fixture: a coarse pointer exactly on the touch projects').toBe(test.info().project.name !== 'desktop');
    const x0 = (await sb.locator('[data-conductor-list]').boundingBox())!.x;
    const rel = (n: number) => Math.round((n - x0) * 2) / 2;
    const cy = r.y + r.height / 2;
    const dotCentre = { x: dot.x + dot.width / 2, y: dot.y + dot.height / 2 };
    if (!coarse) {
      expect.soft([rel(c.x), rel(c.x + c.width), c.height], 'a fine pointer\'s caret is its 20px box').toEqual([CARET_BOX.left, CARET_BOX.right, 20]);
      await page.mouse.click(dotCentre.x, dotCentre.y);
      await expect(page, 'a click on the dot opens the session').toHaveURL(new RegExp(`#session=${a.sessionId}`));
      return;
    }
    expect.soft([rel(c.x), rel(c.x + c.width), c.height], 'a touch caret spans its column and the row\'s height').toEqual([CARET_BOX.left - 2, V6.dot, r.height]);
    // Real taps, as Chromium's touch adjustment arbitrates them: each lands 1px outside a side of the fine pointer's 20px box.
    const mid = (CARET_BOX.left + CARET_BOX.right) / 2;
    const sides: [string, number, number][] = [
      ['left of the 20px box', CARET_BOX.left - 1, cy], ['above it', mid, c.y + (c.height - 20) / 2 - 1],
      ['below it', mid, c.y + (c.height + 20) / 2 + 1], ['right of it', CARET_BOX.right + 1, cy],
    ];
    for (const [where, x, y] of sides) {
      const before = await caret.getAttribute('aria-expanded');
      await page.touchscreen.tap(x0 + x, y);
      await expect.soft(caret, `a tap ${where} toggles the tree`).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
    }
    await page.touchscreen.tap(dotCentre.x, dotCentre.y);
    await expect(page, 'a tap on the dot opens the session').toHaveURL(new RegExp(`#session=${a.sessionId}`));
  });
}
