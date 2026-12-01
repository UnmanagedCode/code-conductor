// Embedding, as a real cross-origin host sees it (docs/embedding.md): cc is framed by a page on another origin — the host —
// through a proxy that admits that origin. Pins the message round trips on both pages and the trust rules a stand-in window
// cannot prove: a post from cc's frame reaches a host on another origin and arrives with the frame's own origin as
// `event.origin`, and a message from the right origin but the wrong window is ignored. (That cc names an explicit
// `targetOrigin`, never '*', is pinned by `hostChannel.test.ts`: `event.origin` is the sender's, so it cannot show it.) Desktop only: nothing here depends on the viewport.
import { api, createProject } from './harness/api.ts';
import { startEmbedHost } from './harness/embedHost.ts';
import { expect, test, type Cc } from './flows/test.ts';
import { spawnConductor, spawnWorker } from './flows/fleet.ts';

test.beforeEach(({}, testInfo) => { test.skip(testInfo.project.name !== 'desktop', 'no viewport dependence'); });
test.use({ ccOptions: { server: 'embed-messages' } });

/** A titled live conductor with one titled worker. */
async function fleet(cc: Cc, tag: string) {
  await api(cc, 'POST', '/api/projects/.conduct/ensure');
  const conductor = await spawnConductor(cc, false);
  const project = `${tag}-proj`;
  await createProject(cc, project);
  const worker = await spawnWorker(cc, conductor.sessionId, { project });
  const conductorTitle = `Conductor ${tag}`;
  const workerTitle = `Worker ${tag}`;
  await api(cc, 'PUT', `/api/sessions/${conductor.sessionId}/title`, { title: conductorTitle });
  await api(cc, 'PUT', `/api/sessions/${worker.sessionId}/title`, { title: workerTitle });
  return { conductor, worker, conductorTitle, workerTitle };
}

// Invariant: activating a row posts `openSession` with the tree's root to the host's window, from the frame's own origin; Conduct
// hands over its new session; `activeSession` from the host marks the row (and opens its conductor); the same message from a
// sibling frame — the host's origin, not its window — does nothing.
test('sidebar page: openSession out, activeSession in, a stranger ignored', async ({ page, cc }) => {
  const f = await fleet(cc, 'es');
  const host = await startEmbedHost(cc);
  try {
    await host.open(page, '?view=sidebar', 400);
    const frame = host.frame(page);
    await frame.locator(`[data-conductor="${f.conductor.sessionId}"] > [data-row] > [data-row-open]`).click();
    await expect.poll(async () => (await host.messages(page, 'openSession')).length).toBe(1);
    const [first] = await host.messages(page, 'openSession');
    expect(first).toEqual({ origin: host.frameOrigin, fromCc: true, data: { cc: 1, type: 'openSession', sessionId: f.conductor.sessionId, rootSessionId: f.conductor.sessionId } });

    await frame.locator(`[data-conductor="${f.conductor.sessionId}"] > [data-row]`).getByRole('button', { name: 'Show workers' }).click();
    await frame.locator(`[data-session-row="${f.worker.sessionId}"] [data-row-open]`).click();
    await expect.poll(async () => (await host.messages(page, 'openSession')).length).toBe(2);
    expect((await host.messages(page, 'openSession'))[1]!.data).toEqual({ cc: 1, type: 'openSession', sessionId: f.worker.sessionId, rootSessionId: f.conductor.sessionId });

    await frame.locator('[data-conduct]').click();
    await expect.poll(async () => (await host.messages(page, 'openSession')).length).toBe(3);
    const made = (await host.messages(page, 'openSession'))[2]!.data;
    expect(made.sessionId).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(made.rootSessionId).toBe(made.sessionId);
    expect((await api(cc, 'GET', `/api/sessions/${made.sessionId}/pristine`)).status, 'a pristine conductor').toBe(200);

    // The stranger alone first (the same message the host sends next): after a bounded wait nothing is marked. The host's
    // post is then the positive control that the same message does work from the parent.
    const workerRow = frame.locator(`[data-session-row="${f.worker.sessionId}"] > [data-row]`);
    await host.postFromSibling(page, { cc: 1, type: 'activeSession', sessionId: f.worker.sessionId });
    await page.waitForTimeout(500);
    await expect(frame.locator('[data-active="true"]')).toHaveCount(0);
    await host.post(page, { cc: 1, type: 'activeSession', sessionId: f.worker.sessionId });
    await expect(workerRow).toHaveAttribute('data-active', 'true');
    // Nothing was selected, and nothing else was sent.
    expect((await host.messages(page, 'openSession')).length).toBe(3);
  } finally {
    await host.close();
  }
});

// Invariant: a framed focus page reports the session it shows on load and as it moves (a host switch, Back to …), with the
// tree's root; `showSession` switches it in place and keeps it in focus mode.
test('focus page: sessionShown out, showSession in, Back to … reports the conductor', async ({ page, cc }) => {
  const f = await fleet(cc, 'ef');
  const host = await startEmbedHost(cc);
  try {
    await host.open(page, `?focus=${f.conductor.sessionId}`, 700);
    const frame = host.frame(page);
    const header = frame.locator('[data-session-header]');
    await expect(header).toContainText(f.conductorTitle);
    const shown = async () => (await host.messages(page, 'sessionShown')).map((m) => `${m.data.sessionId}<${m.data.rootSessionId}`);
    await expect.poll(shown).toEqual([`${f.conductor.sessionId}<${f.conductor.sessionId}`]);
    expect((await host.messages(page, 'sessionShown'))[0]!.origin).toBe(host.frameOrigin);

    await host.post(page, { cc: 1, type: 'showSession', sessionId: f.worker.sessionId });
    await expect(header).toContainText(f.workerTitle);
    await expect.poll(shown).toEqual([`${f.conductor.sessionId}<${f.conductor.sessionId}`, `${f.worker.sessionId}<${f.conductor.sessionId}`]);
    await expect(frame.locator('[data-sidebar]'), 'still focus mode').toHaveCount(0);

    await header.getByRole('button', { name: `Back to ${f.conductorTitle}` }).click();
    await expect(header).toContainText(f.conductorTitle);
    await expect.poll(async () => (await shown()).at(-1)).toBe(`${f.conductor.sessionId}<${f.conductor.sessionId}`);
    expect((await shown()).length).toBe(3);
  } finally {
    await host.close();
  }
});
