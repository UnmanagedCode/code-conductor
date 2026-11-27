// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// The boot path of main.tsx, end to end: a sidebar-less shell (a `?focus=` page, or a server focus that
// lands after the first paint) renders the session column at Full with no handles and tells plugin pages
// `none`, without touching the stored setting; a shell with a sidebar keeps the stored setting.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { routeFetch } from '@/test/routeFetch';
import { settle } from '@/test/settle';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/conversation/ConversationView', () => ({ ConversationView: () => <div data-conversation-stub /> }));
vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: () => undefined }));

const KEY = 'code-conductor:session-column';
const STORED = '{"width":896,"full":false}';
const ATTR = 'data-cc-session-width';

const box = () => document.querySelector<HTMLElement>('[data-session-body] > div[data-session-width]');
const handles = () => document.querySelectorAll('[data-session-handle]');
const sidebars = () => document.querySelectorAll('[data-sidebar]');
const published = () => document.documentElement.getAttribute(ATTR);

/** main.tsx's own sequence, on a fresh module graph; returns the load so a test can hold it. */
async function boot(health: object, url = '/') {
  vi.resetModules();
  localStorage.setItem(KEY, STORED);
  history.replaceState(null, '', url);
  routeFetch({
    'GET /api/health': () => ({ json: { capabilities: { git: true }, ...health } }),
    'GET /api/plugins': () => ({ json: { rows: [] } }),
  });
  const { readPageFocus } = await import('@/app/focus');
  const { appStore } = await import('@/state/app');
  const { syncRoute } = await import('@/state/route');
  const { App } = await import('@/App');
  const { startPluginSessionWidth } = await import('@/features/views/pluginSessionWidth');
  const { loadCapabilities } = await import('@shared/capabilities');
  syncRoute();
  appStore.set({
    connection: 'open', everDropped: false, activeId: 'i1', sidebarStatus: null,
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {},
    instances: [{ id: 'i1', project: 'p', status: 'idle', sessionId: 's1', mode: 'default' }] as any,
  });
  readPageFocus();
  render(<App />);
  startPluginSessionWidth();
  await settle();
  return { load: async () => { await act(async () => { await loadCapabilities(); }); await settle(); } };
}

beforeEach(() => { localStorage.clear(); document.documentElement.removeAttribute(ATTR); });
afterEach(() => { cleanup(); history.replaceState(null, '', '/'); vi.unstubAllGlobals(); });

describe('the boot path', () => {
  it('a ?focus= page renders the column Full with no handles and publishes none; the stored setting is untouched', async () => {
    // Invariant: a page-focused shell is sidebar-less, so Full applies from the first read and the choice is never written.
    const { load } = await boot({ uiMode: 'full' }, '/?focus=s1');
    await load();
    expect(sidebars()).toHaveLength(0);
    expect(box()!.dataset.sessionWidth).toBe('full');
    expect(box()!.style.maxWidth).toBe('none');
    expect(handles()).toHaveLength(0);
    expect(published()).toBe('none');
    expect(localStorage.getItem(KEY)).toBe(STORED);
    const { sessionWidthStore } = await import('@/app/sessionWidth');
    expect(sessionWidthStore.get()).toEqual({ width: 896, full: false });
  });

  it.each(['full', 'view', 'interact'])('server focus under --ui %s arrives after first paint: the column turns Full and the handles go', async (uiMode) => {
    // Invariant: the live path, in every UI mode: a focus that lands after the first render flips the column.
    const { load } = await boot({ uiMode, focus: { sessionId: 's1' } });
    expect(sidebars().length, 'control: sidebar before the focus lands').toBeGreaterThan(0);
    expect(box()!.dataset.sessionWidth).toBe('896');
    expect(handles()).toHaveLength(2);
    expect(published()).toBe('896px');
    await load();
    expect(sidebars()).toHaveLength(0);
    expect(box()!.dataset.sessionWidth).toBe('full');
    expect(handles()).toHaveLength(0);
    expect(published()).toBe('none');
    expect(localStorage.getItem(KEY)).toBe(STORED);
  });

  it('control: an ordinary server under --ui view, with no focus, keeps the stored setting', async () => {
    // Invariant: read-only is not sidebar-less; the sidebar and its width control stay, and so does the stored width.
    const { load } = await boot({ uiMode: 'view' });
    await load();
    expect(sidebars().length).toBeGreaterThan(0);
    expect(box()!.dataset.sessionWidth).toBe('896');
    expect(handles()).toHaveLength(2);
    expect(published()).toBe('896px');
  });
});
