// The web UI's restore of the session a URL names, on a real cc: on a first
// load the named session opens from the first instance-list read even while a
// newer read, started by the server's `instances` hint, is still in flight, and
// stays open once that read lands. Closing the open session drops its anchor
// with a replace, so a reload resumes nothing, and a reload on an anchor naming a
// stopped session opens it read-only (never resuming it). The bodies are shared by the
// per-project spec files; this module declares no tests.
import type { Page, Route, WebSocketRoute } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { spawnSession } from './harness/api.ts';
import { seedTranscript } from './harness/transcript.ts';
import { next } from './flows/ui.ts';

type Args = { page: Page; cc: Cc };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function overtakenListReadFlow({ page, cc }: Args): Promise<void> {
  const { sessionId } = await spawnSession(cc, `restore-${test.info().project.name}`, { persistent: true });
  // The hint goes into the page's own socket while its first list read is held. List reads are coalesced, so the hint's read waits behind the first.
  const socket: { route: WebSocketRoute | null } = { route: null };
  await page.routeWebSocket(/\/ws$/, (ws) => { ws.connectToServer(); socket.route = ws; });
  // Counts the `instances` frames the page's socket delivers. The app handles a frame in the same dispatch, so a count read afterwards is a handled hint.
  await page.addInitScript(() => {
    const Socket = window.WebSocket;
    (window as any).__hints = 0;
    window.WebSocket = class extends Socket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        this.addEventListener('message', (e) => { if (typeof e.data === 'string' && JSON.parse(e.data).t === 'instances') (window as any).__hints++; });
      }
    };
  });
  const reads: Route[] = [];
  await page.route('**/api/instances', async (route) => {
    if (route.request().method() !== 'GET' || reads.length >= 2) return route.continue();
    reads.push(route);
    if (reads.length > 1) return;
    if (!socket.route) throw new Error("fixture check: the page's socket was routed");
    socket.route.send(JSON.stringify({ t: 'instances' }));
  });
  const anchored = new RegExp(`/#session=${sessionId}$`);

  await page.goto(`/#session=${sessionId}`);
  await expect.poll(() => page.evaluate(() => (window as any).__hints as number), { message: 'fixture check: the page handled the hint while the first read was held' }).toBe(1);
  const [first] = reads;
  const firstLanded = page.waitForResponse((r) => r.request() === first.request());
  await first.continue();
  await firstLanded;
  await expect.poll(() => reads.length, { message: "fixture check: the hint's read started once the first landed" }).toBe(2);
  const second = reads[1];

  // Invariant: the first read's list opens the named session, the hint's newer read still held.
  await expect(next.sessionHeader(page), 'the named session opened').toBeVisible();
  await expect(page).toHaveURL(anchored);
  await expect(next.composer(page)).toBeEnabled();

  // Invariant: the newer read landing keeps it open.
  const secondLanded = page.waitForResponse((r) => r.request() === second.request());
  await second.continue();
  await secondLanded;
  await expect(next.sessionHeader(page)).toBeVisible();
  await expect(page).toHaveURL(anchored);
}

export async function closeThenReloadFlow({ page, cc }: Args): Promise<void> {
  const project = `close-${test.info().project.name}`;
  const closed = await spawnSession(cc, project, { persistent: true });
  const marker = await spawnSession(cc, project, { persistent: true });
  // fake-claude writes no transcript: with one on disk the stopped session stays resumable, so a reload on its anchor locates it.
  await seedTranscript(cc, closed.id, 'close me');
  const anchored = new RegExp(`/#session=${closed.sessionId}$`);
  await page.goto(`/#session=${closed.sessionId}`);
  await expect(next.sessionHeader(page), 'fixture check: the named session opened').toBeVisible();
  await expect(page).toHaveURL(anchored);
  const entries = await page.evaluate(() => history.length);

  await next.closeSessionRow(page, await next.sessionRow(page, project, closed.sessionId));
  // Invariant: the close drops the anchor naming the closed session, replacing the entry rather than adding one.
  await expect(page).toHaveURL(new RegExp(`^${escapeRe(cc.url)}/$`));
  expect(await page.evaluate(() => history.length)).toBe(entries);

  const restores: string[] = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.endsWith('/locate') || (r.method() === 'POST' && pathname === '/api/instances')) restores.push(`${r.method()} ${pathname}`);
  });
  await page.reload();
  // The marker's live dot is drawn from the first applied instance list, after which the restore has already run.
  await expect.poll(async () => next.sessionRowLive(await next.sessionRow(page, project, marker.sessionId)), { message: 'fixture check: the instance list landed' }).toBe(true);
  // Invariant: the reload resumes nothing and opens no session.
  expect(restores).toEqual([]);
  await expect(next.sessionHeader(page)).toHaveCount(0);

  // Control: the same reload with the anchor still naming the session opens it read-only and resumes nothing.
  await page.evaluate((sid) => history.replaceState(null, '', `/#session=${sid}`), closed.sessionId);
  restores.length = 0;
  await page.reload();
  await expect(page.locator('[data-session-ended]'), 'control: an anchor naming the stopped session opens it read-only').toBeVisible();
  expect(restores.some((r) => r.endsWith('/locate')), 'control: the anchor was looked up').toBe(true);
  expect(restores.filter((r) => r.startsWith('POST')), 'control: nothing was resumed').toEqual([]);
}
