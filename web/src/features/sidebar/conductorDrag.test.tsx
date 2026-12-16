// Dragging a conductor row onto a topic section header: which rows are draggable, what a drag carries, which drags a
// header accepts and highlights, and what a drop sends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { setUiMode } from '@shared/viewOnly';
import { blockOf, conductor, conductorRowOf, el, sectionLead, seed } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { routeFetch, type RoutedCall } from '@/test/routeFetch';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { fakeDataTransfer, fireDrag } from '@/test/dataTransfer';
import { scopeStore, setTopicsDoc } from '@/features/topics/store';
import type { TopicsDoc } from '@shared/wireRows';
import { CONDUCTOR_MIME } from './conductorDrag';

const selectInstance = vi.fn();
vi.mock('@/app/controller', () => ({ selectInstance: (...a: unknown[]) => selectInstance(...a), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppsButton: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore } = await import('./state');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const DOC: TopicsDoc = { topics: [A, B], members: { a: { topic: A.id, parked: false } } };
let calls: RoutedCall[];
const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url, c.body]);
const head = (key: string) => el(`[data-topic-head="${key}"]`);
const renderSidebar = async () => { render(<TooltipProvider><AppSidebar /></TooltipProvider>); await settle(); };

/** Drags conductor `sid`'s row onto `key`'s header and drops it there; returns the drag's data. */
async function dragOnto(sid: string, key: string) {
  const dt = fakeDataTransfer();
  fireDrag(conductorRowOf(sid), 'dragstart', dt);
  fireDrag(head(key), 'dragenter', dt);
  fireDrag(head(key), 'dragover', dt);
  await act(async () => { fireDrag(head(key), 'drop', dt); });
  await settle();
  return dt;
}

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  stubMediaFeatures({ hover: 'hover', pointer: 'fine', 'any-pointer': 'fine', width: 1024 });
  calls = routeFetch({ 'GET /api/topics': () => ({ json: DOC }), 'PUT /api/topics/members/': () => ({ json: { member: null } }) });
  sidebarStore.set({ expandedConductors: [], openInactive: ['other'], collapsedTopics: [], openParked: [] });
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  setTopicsDoc(DOC);
  seed({ instances: [conductor('a'), conductor('o')] });
});
afterEach(() => { setUiMode('full'); vi.unstubAllGlobals(); });

describe('drag sources', () => {
  it('a top-level conductor row is draggable on a fine pointer once a topic exists, and a drag carries its session id to move', async () => {
    // Invariant: the drag payload is the conductor's sid under CONDUCTOR_MIME, offered as a move.
    await renderSidebar();
    expect(conductorRowOf('o').getAttribute('draggable')).toBe('true');
    const dt = fakeDataTransfer();
    fireDrag(conductorRowOf('o'), 'dragstart', dt);
    expect(dt.getData(CONDUCTOR_MIME)).toBe('o');
    expect(dt.effectAllowed).toBe('move');
  });

  it('no row is draggable with no topics, in view mode, or for a nested section lead', async () => {
    // Invariant: drag is offered only where a drop can file the row: a topic exists, mutations are allowed, the row is top-level.
    setTopicsDoc({ topics: [], members: {} });
    const { unmount } = render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    expect(conductorRowOf('o').hasAttribute('draggable')).toBe(false);
    unmount();

    setTopicsDoc(DOC);
    setUiMode('view');
    const second = render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    expect(conductorRowOf('o').hasAttribute('draggable')).toBe(false);
    second.unmount();

    setUiMode('full');
    seed({ instances: [conductor('L', { persistent: true }), sectionLead('S', 'L')] });
    sidebarStore.set({ expandedConductors: ['L'] });
    await renderSidebar();
    expect(conductorRowOf('L').getAttribute('draggable')).toBe('true');
    const leadRow = blockOf('L').querySelector('[data-conductor="S"] > [data-row]') as HTMLElement;
    expect(leadRow.hasAttribute('draggable')).toBe(false);
  });
});

describe('drop targets', () => {
  it("a drop on another topic's header files the conductor there, and a drop on Other's sends a null topic", async () => {
    // Invariant: a drop is a membership PUT of the header's topic (Other → null), and it opens nothing.
    await renderSidebar();
    await dragOnto('o', B.id);
    await dragOnto('a', 'other');
    expect(writes()).toEqual([
      ['PUT', '/api/topics/members/o', { topic: B.id }],
      ['PUT', '/api/topics/members/a', { topic: null }],
    ]);
    expect(selectInstance).not.toHaveBeenCalled();
  });

  it("a drop on the conductor's own section sends nothing", async () => {
    // Invariant: filing a conductor where it already is is not a request.
    await renderSidebar();
    await dragOnto('a', A.id);
    await dragOnto('o', 'other');
    expect(writes()).toEqual([]);
  });

  it('a header accepts and highlights only a conductor drag, and the highlight clears on leave and on drop', async () => {
    // Invariant: a foreign drag (a file, text) is not taken — its dragover is not prevented and nothing is marked.
    await renderSidebar();
    const foreign = fakeDataTransfer({ 'text/plain': 'hello' });
    expect(fireDrag(head(B.id), 'dragover', foreign)).toBe(true);
    expect(head(B.id).hasAttribute('data-drop-target')).toBe(false);
    const dt = fakeDataTransfer();
    fireDrag(conductorRowOf('o'), 'dragstart', dt);
    expect(fireDrag(head(B.id), 'dragover', dt)).toBe(false);
    expect(head(B.id).getAttribute('data-drop-target')).toBe('true');
    fireDrag(head(B.id), 'dragleave', dt, { relatedTarget: document.body });
    expect(head(B.id).hasAttribute('data-drop-target')).toBe(false);
    fireDrag(head(B.id), 'dragover', dt);
    await act(async () => { fireDrag(head(B.id), 'drop', dt); });
    await settle();
    expect(head(B.id).hasAttribute('data-drop-target')).toBe(false);
  });
});
