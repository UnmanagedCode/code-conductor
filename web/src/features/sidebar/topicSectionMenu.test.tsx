// A topic section header's ⋮ (Topic menu): Conduct spawns a conductor under that topic, Edit opens the topic dialog, Move up/down PUT the swapped order and are
// offered only where they can move, Delete confirms with the conductor count then DELETEs (falling back to All when
// the topic was the scope), Other has no menu, and view mode none at all.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { setUiMode } from '@shared/viewOnly';
import { ConfirmHost } from '@/ui/feedback';
import { conductor, el, seed } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { closeRowMenu, openRowMenu, pickRowMenuItem, rowMenuItemLabel, rowMenuItems, rowMenuLabels } from '@/test/rowMenu';
import { held, routeFetch, type Route, type RouteAnswer, type RoutedCall } from '@/test/routeFetch';
import { selectInstance } from '@/app/controller';
import { newConductorSpawnBody } from '@shared/newConductor';
import { dialogStore } from '@/features/dialogs/api';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';
import type { TopicsDoc } from '@shared/wireRows';

vi.mock('@/app/controller', () => ({
  adoptInstance: vi.fn(), selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(),
}));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppsButton: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore } = await import('./state');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const C = { id: 't_cccc', name: 'Gamma', color: 'pink' };
const MENU = 'Topic menu';
let calls: RoutedCall[];
let routes: Record<string, Route>;
let serverDoc: TopicsDoc;
const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url, c.body]);
const head = (key: string) => el(`[data-topic-head="${key}"]`);
const renderSidebar = async () => { render(<TooltipProvider><AppSidebar /><ConfirmHost /></TooltipProvider>); await settle(); };
function withDoc(doc: TopicsDoc) { serverDoc = doc; setTopicsDoc(doc); }

beforeEach(() => {
  localStorage.clear();
  sidebarStore.set({ expandedConductors: [], openInactive: ['other'], collapsedTopics: [], openParked: [] });
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  dialogStore.set({ topic: null });
  routes = {
    'GET /api/topics': () => ({ json: serverDoc }),
    'PUT /api/topics/order': () => ({ json: serverDoc }),
    'DELETE /api/topics/': () => ({ json: { ok: true, moved: 0 } }),
  };
  calls = routeFetch(routes);
  withDoc({ topics: [A, B, C], members: {} });
  seed({ instances: [conductor('o')] });
});
afterEach(() => { setUiMode('full'); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('items', () => {
  it('the first topic has no Move up, the last no Move down, a middle one both, and Other has no menu', async () => {
    // Invariant: a move is offered only where the topic can move; Other is not a topic and cannot be edited.
    await renderSidebar();
    expect(await rowMenuLabels(head(A.id), MENU)).toEqual(['Conduct', 'Edit topic…', 'Move down', 'Delete topic…']);
    expect(await rowMenuLabels(head(B.id), MENU)).toEqual(['Conduct', 'Edit topic…', 'Move up', 'Move down', 'Delete topic…']);
    expect(await rowMenuLabels(head(C.id), MENU)).toEqual(['Conduct', 'Edit topic…', 'Move up', 'Delete topic…']);
    expect(await rowMenuLabels(head('other'), MENU)).toEqual([]);
  });

  it('view mode offers no Topic menu', async () => {
    // Invariant: editing, reordering and deleting topics are mutations, absent under `--ui view`.
    setUiMode('view');
    await renderSidebar();
    for (const t of [A, B, C]) expect(await rowMenuLabels(head(t.id), MENU), t.name).toEqual([]);
  });
});

describe('what the items do', () => {
  it('Conduct starts a conductor filed under the menu\'s topic, selects it and leaves the scope', async () => {
    // Invariant: under scope All, the spawn names the topic whose menu was used, the new conductor is selected, and
    // the scope stays All.
    routes['POST /api/instances'] = () => ({ json: { id: 'i9', sessionId: 's9' } });
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Conduct');
    expect(writes()).toEqual([['POST', '/api/instances', newConductorSpawnBody('code', B.id)]]);
    expect(selectInstance).toHaveBeenCalledWith('i9', { userGesture: true, gesture: expect.any(Number) });
    expect(scopeStore.get().scope).toBe('all');
  });

  it('Conduct is disabled while a conductor is starting', async () => {
    // Invariant: while a spawn is in flight, every topic's Conduct item is disabled; it is enabled again after.
    const spawn = held<RouteAnswer>();
    routes['POST /api/instances'] = () => spawn.answer;
    await renderSidebar();
    const conductDisabled = async () => {
      const item = rowMenuItems(await openRowMenu(head(C.id), MENU)).find((i) => rowMenuItemLabel(i) === 'Conduct')!;
      const disabled = item.getAttribute('aria-disabled') === 'true';
      await closeRowMenu();
      return disabled;
    };
    await pickRowMenuItem(head(B.id), MENU, 'Conduct');
    expect(await conductDisabled()).toBe(true);
    await act(async () => { spawn.release({ json: { id: 'i9', sessionId: 's9' } }); });
    await settle();
    expect(await conductDisabled()).toBe(false);
  });

  it('Edit topic… opens the topic dialog on that topic', async () => {
    // Invariant: Edit goes through openTopicDialog(id).
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Edit topic…');
    expect(dialogStore.get().topic).toEqual({ id: B.id });
  });

  it('Move up and Move down PUT the order with the topic swapped with its neighbour', async () => {
    // Invariant: a move sends the full id list with exactly one adjacent swap.
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Move up');
    await pickRowMenuItem(head(B.id), MENU, 'Move down');
    expect(writes()).toEqual([
      ['PUT', '/api/topics/order', { ids: [B.id, A.id, C.id] }],
      ['PUT', '/api/topics/order', { ids: [A.id, C.id, B.id] }],
    ]);
  });

  it('Delete topic… confirms with the conductor count (live, parked and inactive), naming the inactive, and sends DELETE only on confirm', async () => {
    // Invariant: the confirm names how many of this topic's conductors move to Other and how many of them are inactive,
    // counting only this topic's (other topics' and Other's inactive conductors, parked or not, are left out); cancelling sends nothing.
    withDoc({ topics: [A, B, C], members: {
      l: { topic: B.id, parked: false }, p: { topic: B.id, parked: true }, i: { topic: B.id, parked: false },
      ai: { topic: A.id, parked: false }, ap: { topic: A.id, parked: true },
    } });
    seed({
      instances: [conductor('l'), conductor('p')],
      conductSessions: [{ sessionId: 'i', lastActivity: 1 }, { sessionId: 'ai', lastActivity: 2 }, { sessionId: 'ap', lastActivity: 3 }, { sessionId: 'oi', lastActivity: 4 }],
    });
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Delete topic…');
    const confirm = screen.getByRole('dialog', { name: 'Delete topic "Beta"?' });
    expect(confirm.textContent).toContain('Its 3 conductors (1 inactive) move to Other.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    await settle();
    expect(writes()).toEqual([]);
    await pickRowMenuItem(head(B.id), MENU, 'Delete topic…');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    await settle();
    expect(writes()).toEqual([['DELETE', `/api/topics/${B.id}`, null]]);
  });

  it('Delete topic… on a topic with one conductor says it in the singular', async () => {
    // Invariant: one conductor reads "Its 1 conductor moves to Other." (noun and verb both singular).
    withDoc({ topics: [A, B, C], members: { l: { topic: B.id, parked: false } } });
    seed({ instances: [conductor('l')] });
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Delete topic…');
    const confirm = screen.getByRole('dialog', { name: 'Delete topic "Beta"?' });
    expect(confirm.textContent).toContain('Its 1 conductor moves to Other.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    await settle();
  });

  it('Delete topic… names no inactive count when the topic has no inactive conductor', async () => {
    // Invariant: the inactive clause appears only when an inactive conductor is filed under the topic.
    withDoc({ topics: [A, B, C], members: { l: { topic: B.id, parked: false }, p: { topic: B.id, parked: true } } });
    seed({ instances: [conductor('l'), conductor('p')] });
    await renderSidebar();
    await pickRowMenuItem(head(B.id), MENU, 'Delete topic…');
    const confirm = screen.getByRole('dialog', { name: 'Delete topic "Beta"?' });
    expect(confirm.textContent).toContain('Its 2 conductors move to Other.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    await settle();
  });

  it('deleting the topic that is the scope falls back to All', async () => {
    // Invariant: once the server no longer lists the scoped topic, the scope resolves to All.
    await renderSidebar();
    act(() => setScope(A.id));
    routes['DELETE /api/topics/'] = () => { serverDoc = { topics: [B, C], members: {} }; return { json: { ok: true, moved: 0 } }; };
    await pickRowMenuItem(head(A.id), MENU, 'Delete topic…');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    await settle();
    expect(scopeStore.get().scope).toBe('all');
    expect(document.querySelector(`[data-topic-section="${A.id}"]`)).toBeNull();
  });
});
