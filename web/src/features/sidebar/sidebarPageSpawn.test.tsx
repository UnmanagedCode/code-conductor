// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A6: a session created from the sidebar page (Conduct; the New session dialog for a project or a worktree) is handed
// to the host as `openSession` — also when no list carries it yet (a pristine conductor) — and is not selected here.
import '@/test/browserHash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { send } from '@shared/ws';
// Loaded up front, so the lazily mounted dialog host resolves at once instead of inside the first test.
import '@/features/dialogs/DialogsHost';
import { appStore } from '@/state/app';
import { closeDialog, dialogStore, openSpawnDialog } from '@/features/dialogs/api';
import { proj, wt, type Fleet } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { endPage, mountPage } from './test/sidebarPage';

afterEach(() => { closeDialog('spawn'); endPage(); });

const PRISTINE = { id: 'new-1', project: '.conduct', status: 'idle', sessionId: 'fresh-1', mode: 'code', pristine: true, conducted: false };
const CREATED = { id: 'new-2', project: 'alpha', status: 'idle', sessionId: 'made-1', mode: 'plan', conducted: false, worktree: null };
const CREATED_WT = { id: 'new-3', project: 'alpha', status: 'idle', sessionId: 'made-2', mode: 'plan', conducted: false, worktree: { worktreeName: 'wt-1' } };

const alphaFleet = (): Fleet => ({
  projects: [proj('alpha', { isGitRepo: true, worktrees: [wt('wt-1')] })], workspaces: [], instances: [], conductSessions: [], conductorSpawns: {},
});

describe('Conduct (A6)', () => {
  it('hands over a pristine conductor no list carries, selecting nothing; with the pristine watch running, no pristine_view frame goes out', async () => {
    const { host, calls } = await mountPage('?view=sidebar', {
      f: alphaFleet(),
      routes: { 'POST /api/instances': () => ({ json: PRISTINE }), 'GET /api/instances': () => ({ json: [] }) },
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Conduct/ })); });
    await waitFor(() => expect(host.of('openSession')).toHaveLength(1));
    expect(host.of('openSession')[0]).toMatchObject({ sessionId: 'fresh-1', rootSessionId: 'fresh-1' });
    expect(appStore.get().activeId).toBeNull();
    expect(send).not.toHaveBeenCalledWith('pristine_view', expect.anything());
    expect(send).not.toHaveBeenCalledWith('subscribe', expect.anything());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(location.hash).toBe('');
  });
});

describe('the New session dialog (A6)', () => {
  const spawn = async (instance: object, open: () => void) => {
    const { host } = await mountPage('?view=sidebar', {
      f: alphaFleet(),
      routes: { 'POST /api/instances': () => ({ json: instance }), 'GET /api/instances': () => ({ json: [instance] }), 'GET /api/projects': () => ({ json: alphaFleet().projects }) },
    });
    await act(async () => { open(); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Start session/ })); });
    await waitFor(() => expect(host.of('openSession')).toHaveLength(1));
    await settle();
    return host;
  };

  it('for a project: hands over the created session and closes the dialog', async () => {
    const host = await spawn(CREATED, () => openSpawnDialog('alpha'));
    expect(host.of('openSession')[0]).toMatchObject({ sessionId: 'made-1', rootSessionId: 'made-1' });
    expect(dialogStore.get().spawn).toBeNull();
    expect(appStore.get().activeId).toBeNull();
    expect(location.hash).toBe('');
  });

  it('for a worktree: hands over the created session and closes the dialog', async () => {
    const host = await spawn(CREATED_WT, () => openSpawnDialog('alpha', { worktree: 'wt-1' }));
    expect(host.of('openSession')[0]).toMatchObject({ sessionId: 'made-2', rootSessionId: 'made-2' });
    expect(dialogStore.get().spawn).toBeNull();
    expect(appStore.get().activeId).toBeNull();
  });
});
