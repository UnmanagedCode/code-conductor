// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { uiStore } from '@/app/ui';
import { syncRoute } from '@/state/route';
import { mockFetch } from '@/features/settings/test/fetchMock';
import { settle } from '@/test/settle';

vi.mock('@/app/controller', () => ({
  selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/app/models', () => ({ applyModels: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));
vi.mock('@/features/session/SessionView', () => ({ SessionView: () => <div data-view="session" /> }));
vi.mock('@/features/dialogs/DialogsHost', () => ({ DialogsHost: () => null }));
vi.mock('@shared/capabilities', () => ({ loadCapabilities: vi.fn(async () => ({ remoteSystems: true, voice: true })), capabilities: vi.fn(() => null) }));

const { App } = await import('@/App');
const { catalogStore, pluginFrames } = await import('./plugins');
const { SettingsView } = await import('@/features/settings/SettingsView');

const APPS = [{ id: 'alpha', name: 'Alpha', enabled: true, hasFrontend: true }];

beforeEach(() => {
  history.replaceState(null, '', '/');
  syncRoute();
  uiStore.set({ sidebarOpen: false });
  appStore.set({
    connection: 'open', everDropped: false, activeId: null, sidebarStatus: null,
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [],
  });
});
afterEach(() => { cleanup(); pluginFrames.leave(); vi.unstubAllGlobals(); });

describe('where the plugin surfaces live', () => {
  it('puts the Apps button in the sidebar header and the plugin view in the main area, not in the sidebar', async () => {
    // Invariant: the entry point is a header button beside a static title (not inside the h1); the plugin view is a sibling of the sidebar in the main region.

    catalogStore.set({ apps: APPS });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ rows: APPS }))));
    render(<App />);
    await settle();
    const sidebar = document.querySelector('[data-sidebar]') as HTMLElement;
    const button = within(sidebar).getByRole('button', { name: 'Switch app' });
    const h1 = sidebar.querySelector('h1')!;
    expect(h1.textContent, 'the title is static').toBe('Code Conductor');
    expect(h1.contains(button), 'the button is not inside the title').toBe(false);
    expect(button.parentElement, 'a sibling control in the header row').toBe(h1.parentElement!.parentElement);
    const view = document.querySelector('[data-view="plugin"]') as HTMLElement;
    expect(view).not.toBeNull();
    expect(sidebar.contains(view)).toBe(false);
    expect(view.closest('[data-sidebar]')).toBeNull();
  });

  it('offers a Plugins section in Settings', async () => {
    // Invariant: Settings lists Plugins as a section, and choosing it routes to that section's body.
    mockFetch({ 'GET /api/plugins': () => ({ rows: [] }) });
    history.replaceState(null, '', '/#settings');
    syncRoute();
    render(<TooltipProvider><SettingsView /></TooltipProvider>);
    const link = await screen.findByRole('link', { name: 'Plugins' });
    expect(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: 'Plugins' })).toBe(link);
    fireEvent.click(link);
    await waitFor(() => expect(document.querySelector('[data-section="plugins"]')).toBeTruthy());
    expect(location.hash).toBe('#settings/plugins');
  });
});
