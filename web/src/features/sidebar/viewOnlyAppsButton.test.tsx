// The header's Apps button next to the UI modes: it is navigation, so `view` and `interact` keep it while Settings and Conduct go.
// Mounts AppSidebar with the real AppsButton (viewOnlySidebar.test.tsx mocks it out).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { setUiMode } from '@shared/viewOnly';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn(), adoptInstance: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({ loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { catalogStore } = await import('@/features/views/plugins');

beforeEach(() => {
  localStorage.clear();
  catalogStore.set({ apps: [{ id: 'alpha', name: 'Alpha', enabled: true, hasFrontend: true }] });
  appStore.set({ connection: 'open', everDropped: false, activeId: null, sidebarStatus: null, staleLists: [], projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [] });
});
afterEach(() => { cleanup(); catalogStore.set({ apps: [] }); setUiMode('full'); });

const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);

describe('the Apps button under the UI modes', () => {
  it('view keeps Switch app while Settings and Conduct are hidden', () => {
    // Invariant: the Apps button has no view-only gate: navigation stays in every mode.
    setUiMode('view');
    renderSidebar();
    expect(screen.getByRole('button', { name: 'Switch app' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(document.querySelector('[data-conduct]')).toBeNull();
  });

  it('interact keeps Switch app while Settings and Conduct are hidden', () => {
    // Invariant: the Apps button survives interact as it does view.
    setUiMode('interact');
    renderSidebar();
    expect(screen.getByRole('button', { name: 'Switch app' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(document.querySelector('[data-conduct]')).toBeNull();
  });

  it('normal mode shows all three, the Apps button beside the Settings button', () => {
    // Invariant (control): `full` → Switch app and Settings both present, Switch app ahead of Settings in the header row, and the title is no button.
    renderSidebar();
    const names = [...document.querySelector('[data-sidebar] h1')!.closest('div.flex')!.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(expect.arrayContaining(['Switch app', 'Settings']));
    expect(names.indexOf('Switch app'), 'Switch app sits before Settings').toBeLessThan(names.indexOf('Settings'));
    expect(document.querySelector('[data-sidebar] h1 button'), 'the title holds no button').toBeNull();
  });
});
