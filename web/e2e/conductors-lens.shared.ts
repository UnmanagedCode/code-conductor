// The Conductors lens: the expanded tree's actions and stage lines, the Inactive group, the session ⋮ and the Conductor menu,
// end to end on a real server. The bodies are shared by the per-project spec files.
import type { Page } from '@playwright/test';
import { api, createProject, mcpCall } from './harness/api.ts';
import { expect, test, type Cc } from './harness/fixtures.ts';
import { seedTranscript } from './harness/transcript.ts';
import { archived, gone, insts, spawnConductor, spawnWorker } from './flows/fleet.ts';
import { next, nextSidebar } from './flows/ui.ts';

type Ctx = { page: Page; cc: Cc };
type Inst = { id: string; sessionId: string; status: string; persistent?: boolean; playbook?: string | null; stage?: string | null; worktree?: { worktreeName: string } | null };

const label = (s: string) => `e2e-cl-${s}-${test.info().project.name}`;
/** The row review, a loose spawn/remove button and an inline close: none may appear in a conductor tree as a button. */
const NEVER_IN_TREE = ['Review changes', 'New session in this worktree', 'Remove worktree', 'Stop session', 'Archive session (keeps history)'];

// Invariant: the expanded tree carries commit history and the project, worktree and session ⋮ menus, whose worktree menu holds New session
// in this worktree then Remove worktree…, and no row review, loose spawn/remove or inline close button; every worker row's session ⋮
// offers Stop or Archive, and Make persistent exactly on the live normal ones, and no conductor row has a session ⋮; a stage line
// shows exactly on a bound worker, matching /api/instances.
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
    for (const l of ['Commit history', 'Project menu', 'Worktree menu', 'Session menu']) expect(actions, l).toContain(l);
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

  await test.step("every worker row's ⋮ offers a close, and Make persistent exactly on the live normal ones; a conductor row has no session ⋮", async () => {
    const all = (await insts(cc)) as Inst[];
    const liveNormal = new Set(all.filter((i) => i.persistent !== true && i.status !== 'exited' && i.status !== 'crashed').map((i) => i.sessionId));
    expect([main, inWt, bound].some((w) => liveNormal.has(w.sessionId)), 'fixture: a live normal worker row').toBe(true);
    const touch = await page.evaluate(() => matchMedia('(hover: none)').matches);
    for (const w of [main, inWt, bound]) {
      const row = await next.treeWorkerRow(page, a.sessionId, w.sessionId);
      if (!touch) await row.hover();
      await next.sessionMenu(row).click();
      const items = (await page.getByRole('menuitem').allTextContents()).map((t) => t.trim());
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);
      const ctx = JSON.stringify({ sid: w.sessionId, items });
      expect(items.includes('Make persistent'), ctx).toBe(liveNormal.has(w.sessionId));
      expect(items.filter((t) => /^(Stop session|Archive session \(keeps history\))$/.test(t)), ctx).toHaveLength(1);
    }
    for (const c of [a, b]) {
      await expect(sb.locator(`[data-conductor="${c.sessionId}"] > [data-row]`).getByRole('button', { name: 'Session menu' })).toHaveCount(0);
    }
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
  const toggle = sb.locator('[data-conductors-inactive] [data-section-toggle]');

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
