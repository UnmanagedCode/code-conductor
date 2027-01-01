// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseServerHash } from '../../shared/servers.ts';

const SW_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js');

const SCOPE = 'http://h/';

type FakeClient = { id: string; url: string; focused: boolean; visibilityState?: string; postedMessages: unknown[]; focus(): Promise<FakeClient>; postMessage(m: unknown): void };

function makeClient({ id, url = `${SCOPE}?x=1#session=s`, visible = false, focused = false, focusThrows = false, omitVisibilityState = false }: { id: string; url?: string; visible?: boolean; focused?: boolean; focusThrows?: boolean; omitVisibilityState?: boolean }): FakeClient {
  const client: FakeClient = {
    id,
    url,
    focused,
    postedMessages: [],
    async focus() {
      if (focusThrows) throw new Error('focus failed');
      return client;
    },
    postMessage(msg) { client.postedMessages.push(msg); },
  };
  if (!omitVisibilityState) client.visibilityState = visible ? 'visible' : 'hidden';
  return client;
}

async function loadFakeSw(clients: FakeClient[], scope = SCOPE) {
  const opened: string[] = [];
  const handlers: Record<string, (e: any) => void> = {};
  vi.stubGlobal('self', {
    addEventListener(type: string, fn: (e: any) => void) { handlers[type] = fn; },
    skipWaiting() {},
    registration: { scope },
    clients: {
      async matchAll() { return clients; },
      async openWindow(url: string) { opened.push(url); return null; },
    },
  });
  await import(/* @vite-ignore */ pathToFileURL(SW_PATH).href + `?t=${Math.random()}`);
  return { handlers, opened };
}

async function fireClick(handlers: Record<string, (e: any) => void>, data: unknown) {
  let closed = false;
  const event: any = {
    notification: { data, close: () => { closed = true; } },
    waitUntil(p: Promise<unknown>) { event._p = p; },
  };
  handlers.notificationclick(event);
  await event._p;
  return { closed };
}

afterEach(() => vi.unstubAllGlobals());

describe('web service worker notificationclick', () => {
  it('posts the resolved client the instance and session ids, and closes the notification', async () => {
    // Invariant: a click focuses a client and tells it which instance/session the ping was about.
    const client = makeClient({ id: 'c1', visible: true });
    const { handlers } = await loadFakeSw([client]);
    const { closed } = await fireClick(handlers, { project: 'p', instanceId: 'inst-42', sessionId: 'sess-42' });
    expect(closed).toBe(true);
    expect(client.postedMessages).toEqual([{ type: 'cc-notification-click', instanceId: 'inst-42', sessionId: 'sess-42' }]);
  });

  it('prefers a visible client over an earlier-listed hidden one', async () => {
    // Invariant: the client the user is looking at gets the click, not the first background tab.
    const hidden = makeClient({ id: 'hidden', visible: false });
    const visible = makeClient({ id: 'visible', visible: true });
    const { handlers, opened } = await loadFakeSw([hidden, visible]);
    await fireClick(handlers, { instanceId: 'i-7', sessionId: 's-7' });
    expect(hidden.postedMessages).toHaveLength(0);
    expect(visible.postedMessages).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it('falls back to a focused client when visibilityState is absent', async () => {
    // Invariant: with no visibilityState, the focused flag picks the client.
    const other = makeClient({ id: 'other', omitVisibilityState: true });
    const focused = makeClient({ id: 'focused', focused: true, omitVisibilityState: true });
    expect('visibilityState' in other || 'visibilityState' in focused).toBe(false);
    const { handlers } = await loadFakeSw([other, focused]);
    await fireClick(handlers, { instanceId: 'i-7' });
    expect(other.postedMessages).toHaveLength(0);
    expect(focused.postedMessages).toHaveLength(1);
  });

  it('falls through to the next client when the preferred one fails to focus, and opens a window only when none can', async () => {
    // Invariant: a focus failure moves on to the remaining clients; openWindow is the last resort.
    const broken = makeClient({ id: 'broken', visible: true, focusThrows: true });
    const fallback = makeClient({ id: 'fallback', visible: false });
    const first = await loadFakeSw([broken, fallback]);
    await fireClick(first.handlers, { instanceId: 'i-7', sessionId: 's-7' });
    expect(fallback.postedMessages).toHaveLength(1);
    expect(first.opened).toEqual([]);

    const onlyBroken = makeClient({ id: 'broken2', visible: true, focusThrows: true });
    const second = await loadFakeSw([onlyBroken]);
    await fireClick(second.handlers, { instanceId: 'i-7', sessionId: 's-7' });
    expect(second.opened).toHaveLength(1);
    expect(second.opened[0]).toContain('s-7');
  });

  it('stale data without ids degrades to an id-less message or a bare open, without throwing', async () => {
    // Invariant: a notification fired by older code (no instanceId/sessionId) still focuses or opens the app.
    const client = makeClient({ id: 'c1' });
    const { handlers } = await loadFakeSw([client]);
    await expect(fireClick(handlers, { project: 'p' })).resolves.toBeDefined();
    expect(client.postedMessages).toEqual([{ type: 'cc-notification-click', instanceId: undefined, sessionId: undefined }]);

    const none = await loadFakeSw([]);
    await fireClick(none.handlers, { project: 'p' });
    expect(none.opened).toHaveLength(1);
    expect(none.opened[0]).not.toContain('session=');
  });

  it('missing notification data entirely does not throw', async () => {
    // Invariant: undefined notification.data is tolerated; with no clients the app is still opened.
    const none = await loadFakeSw([]);
    await expect(fireClick(none.handlers, undefined)).resolves.toBeDefined();
    expect(none.opened).toHaveLength(1);
  });
});

describe('which pages of a shared address a click reaches', () => {
  const A = 'http://h/servers/a/';
  const data = { project: 'p', instanceId: 'i-7', sessionId: 's-7', page: A };
  const message = { type: 'cc-notification-click', instanceId: 'i-7', sessionId: 's-7' };

  it.each([
    ['a forwarded cc\'s click leaves the root cc alone', A, 'http://h/'],
    ['a forwarded cc\'s click leaves another forwarded cc alone', A, 'http://h/servers/b/'],
    ['the root cc\'s click leaves a forwarded cc alone, though that page is under its scope', 'http://h/', A],
    ['a click leaves a page of another directory under the same path alone', A, 'http://h/servers/a/embed/'],
  ])('separation: %s, even when that page is visible and listed first', async (_what, scope, otherUrl) => {
    const other = makeClient({ id: 'other', url: `${otherUrl}#session=s-7`, visible: true, focused: true });
    const mine = makeClient({ id: 'mine', url: `${scope}?focus=1#session=s-1` });
    const { handlers, opened } = await loadFakeSw([other, mine], scope);
    await fireClick(handlers, { ...data, page: scope });
    expect(other.postedMessages).toEqual([]);
    expect(mine.postedMessages).toEqual([message]);
    expect(opened).toEqual([]);
  });

  it('separation: a plugin page and a client with no directory of its own never receive a click', async () => {
    const frames = [`${A}plugins/code-git/`, 'about:srcdoc', 'about:blank', ''].map((url, i) => makeClient({ id: `f${i}`, url, visible: true }));
    const mine = makeClient({ id: 'mine', url: A });
    // With and without data.page: a notification fired by older code carries none.
    for (const page of [A, undefined]) {
      const { handlers } = await loadFakeSw([...frames, mine], A);
      await fireClick(handlers, { ...data, page });
    }
    expect(frames.flatMap((f) => f.postedMessages)).toEqual([]);
    expect(mine.postedMessages).toEqual([message, message]);
  });

  it('separation: with no page of its own cc open, a click opens the cc\'s own path instead of using another page', async () => {
    const other = makeClient({ id: 'portal', url: 'http://h/', visible: true });
    const { handlers, opened } = await loadFakeSw([other], A);
    await fireClick(handlers, data);
    expect(other.postedMessages).toEqual([]);
    // Relative: the browser resolves it against this worker's own URL.
    expect(opened).toEqual(['./#session=s-7']);
  });

  it('embed: a page of this cc served outside the worker\'s scope receives the click of its own notification', async () => {
    const embed = 'http://h/plugins/code-vscode/';
    const page = makeClient({ id: 'embed', url: `${embed}?session=1`, visible: true });
    const { handlers, opened } = await loadFakeSw([page]);
    await fireClick(handlers, { ...data, page: embed });
    expect(page.postedMessages).toEqual([message]);
    expect(opened).toEqual([]);
  });
});

describe('a server whose own page is not open', () => {
  const ID = 's_ab12cd34';
  const data = { project: 'p', instanceId: 'i-7', sessionId: 's-7' };
  const click = { type: 'cc-notification-click', server: ID, instanceId: 'i-7', sessionId: 's-7' };

  it.each([['at the root', 'http://h/'], ['under a base path', 'http://h/p/']])('the portal\'s page gets the click, told which server it is (%s)', async (_name, portal) => {
    const page = makeClient({ id: 'portal', url: `${portal}#session=m1` });
    const { handlers, opened } = await loadFakeSw([page], `${portal}servers/${ID}/`);
    await fireClick(handlers, data);
    expect(page.postedMessages).toEqual([click]);
    expect(opened).toEqual([]);
  });

  it('its own page wins over the portal\'s, even when that one is visible', async () => {
    const portal = makeClient({ id: 'portal', url: 'http://h/', visible: true });
    const own = makeClient({ id: 'own', url: `http://h/servers/${ID}/?view=server` });
    const { handlers } = await loadFakeSw([portal, own], `http://h/servers/${ID}/`);
    await fireClick(handlers, data);
    expect(portal.postedMessages).toEqual([]);
    expect(own.postedMessages).toEqual([{ type: 'cc-notification-click', instanceId: 'i-7', sessionId: 's-7' }]);
  });

  it('never an embedded sidebar, a focus page, another server\'s page or a plugin page: a new page opens at that server and session', async () => {
    const others = ['?view=sidebar', '?focus=s1', '?focus', 'servers/s_00000000/', 'plugins/code-git/'].map((path, i) => makeClient({ id: `o${i}`, url: `http://h/${path}`, visible: true }));
    const { handlers, opened } = await loadFakeSw(others, `http://h/servers/${ID}/`);
    await fireClick(handlers, data);
    expect(others.flatMap((c) => c.postedMessages)).toEqual([]);
    expect(opened).toHaveLength(1);
    // The browser resolves it against the worker's own URL.
    const url = new URL(opened[0], `http://h/servers/${ID}/sw.js`);
    expect([url.origin + url.pathname, parseServerHash(url.hash)]).toEqual(['http://h/', { id: ID, hash: '#session=s-7' }]);
  });

  it('without a session it opens that server as it was left', async () => {
    const { handlers, opened } = await loadFakeSw([], `http://h/servers/${ID}/`);
    await fireClick(handlers, undefined);
    expect(parseServerHash(new URL(opened[0], `http://h/servers/${ID}/sw.js`).hash)).toEqual({ id: ID, hash: '' });
  });

  it('a path that only looks like a server\'s keeps its own rule', async () => {
    const portal = makeClient({ id: 'portal', url: 'http://h/x/', visible: true });
    const { handlers, opened } = await loadFakeSw([portal], 'http://h/x/servers/s_AB/');
    await fireClick(handlers, data);
    expect([portal.postedMessages, opened]).toEqual([[], ['./#session=s-7']]);
  });
});
