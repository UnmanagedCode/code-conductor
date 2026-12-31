import { test, expect } from './harness/fixtures.ts';
import { bootCc } from './harness/boot.ts';
import { api, installFakePlugin, spawnSession } from './harness/api.ts';

// Another cc forwarded by this one, framed same-origin the way a page of main frames it. Invariant: that cc's UI,
// its WebSockets and its plugin pages all work under /servers/<id>/, and nothing the frame asks for leaves that path.
test.use({ ccOptions: { server: 'servers' } });

test("another cc runs in a frame under /servers/<id>/: it loads, answers a prompt, and opens a plugin page whose bridge connects", async ({ page, cc }) => {
  const other = await bootCc();
  try {
    await installFakePlugin(other, 'servers-plugin');
    const { sessionId } = await spawnSession(other, 'servers-demo');
    const added = await api(cc, 'POST', '/api/servers', { name: 'Other', letters: 'OT', color: 'teal', url: other.url });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const { id } = added.body.server;
    await expect.poll(async () => (await api(cc, 'GET', '/api/servers')).body.servers[0].status.state).toBe('ok');
    const mount = `/servers/${id}`;

    const outside: string[] = [];
    const note = (url: string) => {
      const u = new URL(url);
      if (/^(?:https?|wss?):$/.test(u.protocol) && u.pathname !== '/host' && !u.pathname.startsWith(`${mount}/`)) outside.push(url);
    };
    page.on('request', (r) => note(r.url()));
    page.on('websocket', (ws) => note(ws.url()));
    await page.route(`${cc.url}/host`, (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><link rel="icon" href="data:,"><body style="margin:0"><iframe id="cc" src="${mount}/#session=${sessionId}" style="border:0;width:100%;height:850px"></iframe></body>`,
    }));
    await page.goto('/host');

    const ui = page.frameLocator('#cc');
    const composer = ui.locator('#composer-input');
    await expect(composer).toBeEnabled();
    await composer.fill('Add a rate limiter to the API');
    await composer.press('Enter');
    await expect(ui.locator('[data-item=assistant]').first()).toContainText('token-bucket rate limiter');

    const frame = page.frames().find((f) => new URL(f.url(), cc.url).pathname === `${mount}/`)!;
    await frame.evaluate(() => { location.hash = '#plugin/fake-plugin/'; });
    const pluginFrame = () => page.frames().find((f) => f.url().includes(`${mount}/plugins/fake-plugin/`));
    await expect.poll(() => !!pluginFrame(), { timeout: 20_000 }).toBe(true);
    await expect(pluginFrame()!.locator('h1')).toHaveText('fake plugin');
    // The bridge's child side sets the theme only once its host answered.
    await expect.poll(() => pluginFrame()!.evaluate(() => document.documentElement.getAttribute('data-cc-theme'))).not.toBeNull();

    expect(outside).toEqual([]);
  } finally { await other.close(); }
});
