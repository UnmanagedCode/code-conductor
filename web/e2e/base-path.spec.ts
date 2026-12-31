import type { Frame, Page } from '@playwright/test';
import { test, expect, type Cc } from './harness/fixtures.ts';
import { installFakePlugin } from './harness/api.ts';
import { startPrefixProxy } from './harness/prefixProxy.ts';
import { next } from './flows/ui.ts';

// cc hosted under /p/q behind a reverse proxy, framed same-origin by a host page — once behind a proxy that
// strips the prefix and once behind one that passes it through. Invariant: every request the browser makes
// lands under the prefix (the proxy answers anything else 404 and records it), the UI, its WebSocket, its
// plugin frames and its service worker all work under it, and cc's framing policy still holds.
const BASE = '/p/q';
test.use({ ccOptions: { server: 'base-path', env: { CC_BASE_PATH: BASE } } });

/** A host page framing cc, on the proxy's own origin. */
const EMBED = `<!doctype html><link rel="icon" href="data:,"><body><iframe id="cc" src="${BASE}/" style="width:100%;height:800px"></iframe></body>`;

const pluginFrame = (page: Page): Frame | undefined =>
  page.frames().find((f) => { try { return new URL(f.url()).pathname.startsWith(`${BASE}/plugins/fake-plugin/`); } catch { return false; } });

async function flow(page: Page, cc: Cc, mode: 'strip' | 'pass'): Promise<void> {
  await installFakePlugin(cc, 'base-path-plugin');
  const proxy = await startPrefixProxy([{ prefix: BASE, cc, mode }], { '/embed': EMBED });
  try {
    // (a) the app renders in the frame, its WebSocket opens under the prefix and delivers frames, an /api read works.
    const wsOpened = page.waitForEvent('websocket', (ws) => ws.url().includes('/ws'));
    await page.goto(`${proxy.url}/embed`);
    const ws = await wsOpened;
    expect(new URL(ws.url()).pathname).toBe(`${BASE}/ws`);
    await ws.waitForEvent('framereceived');
    const ccFrame = page.frameLocator('#cc');
    await expect(ccFrame.locator('#root > *').first()).toBeVisible();
    const health = await page.evaluate(async (base) => (await fetch(`${base}/api/health`)).status, BASE);
    expect(health).toBe(200);
    // (d) the MCP surface answers under the prefix.
    expect(await page.evaluate(async (base) => (await fetch(`${base}/mcp/tools`)).status, BASE)).toBe(200);

    // (b) the base-safe plugin page (relative host URLs) reaches the bridge and the theme. The proxy never rewrites a root-absolute page, which would request them at the host root.
    const frame = page.frames().find((f) => f.url() === `${proxy.url}${BASE}/`)!;
    await frame.evaluate((h) => { location.hash = h; }, '#plugin/fake-plugin/');
    await expect.poll(() => pluginFrame(page)?.url() ?? '', { timeout: 20_000 }).toContain(`${BASE}/plugins/fake-plugin/`);
    const pf = pluginFrame(page)!;
    await expect.poll(() => pf.evaluate(() => document.documentElement.getAttribute('data-cc-theme')), 'the bridge applied the theme').not.toBeNull();
    await expect.poll(() => pf.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--background').trim()), 'the theme sheet applied').not.toBe('');

    // (c) top level: the service worker scopes to the prefix, the manifest and icons resolve under it.
    await page.goto(`${proxy.url}${BASE}/`);
    const sw = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    expect(sw).toBe(`${proxy.url}${BASE}/`);
    const links = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel=manifest],link[rel=icon],link[rel=apple-touch-icon]')].map((l) => l.href));
    expect(links.length).toBeGreaterThan(1);
    for (const href of links) {
      expect(new URL(href).pathname.startsWith(`${BASE}/`), href).toBe(true);
      expect((await page.request.get(href)).status(), href).toBe(200);
    }

    // (e) a bare base lands on its slash form (cc redirects in pass mode, the proxy in strip mode).
    const bare = await page.request.get(`${proxy.url}${BASE}`, { maxRedirects: 0 });
    expect(bare.status()).toBe(301);
    expect(bare.headers().location).toBe(`${BASE}/`);

    // (g) cc's framing policy rides prefixed responses.
    expect((await page.request.get(`${proxy.url}${BASE}/`)).headers()['x-frame-options']).toBe('SAMEORIGIN');

    // (f) nothing escaped to the host root.
    expect(proxy.escaped).toEqual([]);
  } finally {
    await proxy.close();
  }
}

test('cc under /p/q behind a prefix-stripping proxy', async ({ page, cc }) => { await flow(page, cc, 'strip'); });
test('cc under /p/q behind a pass-through proxy', async ({ page, cc }) => { await flow(page, cc, 'pass'); });

test('existing data: a cc under a base path opens with the settings stored before keys carried the base, and leaves them stored', async ({ page, cc }) => {
  const proxy = await startPrefixProxy([{ prefix: BASE, cc, mode: 'strip' }], { '/blank': '<!doctype html><link rel="icon" href="data:,">' });
  const lens = () => page.evaluate(() => localStorage.getItem('code-conductor:sidebar-lens'));
  try {
    await page.goto(`${proxy.url}/blank`);
    await page.evaluate(() => localStorage.setItem('code-conductor:sidebar-lens', 'projects'));
    await page.goto(`${proxy.url}${BASE}/`);
    await expect(page.locator('#root > *').first()).toBeVisible();
    expect(await next.selectedLens(page)).toBe('projects');
    expect(await lens()).toBe('projects');
  } finally {
    await proxy.close();
  }
});
