// The Conductors list's topic sections: headers only once a topic exists, topic order with Other last, the
// roll-up, persisted collapse, the Parked group, Inactive without the parked, and the scoped list.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { conductor, el, inactiveGroup, seed } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore } = await import('./state');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const WAITING = { awaitingUser: 'question', awaitingUserSource: 'tool' };
const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);
const sectionKeys = () => [...document.querySelectorAll('[data-topic-section]')].map((s) => s.getAttribute('data-topic-section'));
const sectionOf = (key: string) => el(`[data-topic-section="${key}"]`);
const sidsIn = (node: Element | null) => [...(node?.querySelectorAll('[data-conductor]') ?? [])].map((b) => b.getAttribute('data-conductor'));
/** The conductors a section lists outside its Parked group. */
const liveSidsOf = (key: string) => sidsIn(sectionOf(key)).filter((sid) => !sectionOf(key).querySelector(`[data-parked] [data-conductor="${sid}"]`));
const parkedToggle = (key: string) => el(`[data-parked="${key}"] > [data-tree-row] [data-section-toggle]`);
const headToggle = (key: string) => el(`[data-topic-head="${key}"] [data-section-toggle]`);

beforeEach(() => {
  localStorage.clear();
  sidebarStore.set({ expandedConductors: [], inactiveOpen: true, collapsedTopics: [], openParked: [] });
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  setTopicsDoc({ topics: [], members: {} });
  seed();
});

describe('sections', () => {
  it('with no topics the list has no section headers', async () => {
    // Invariant: until a topic exists the Conductors list renders flat, as before topics.
    seed({ instances: [conductor('X'), conductor('Y')] });
    renderSidebar();
    await settle();
    expect(sectionKeys()).toEqual([]);
    expect(document.querySelector('[data-topic-head]')).toBeNull();
    expect(sidsIn(el('[data-conductor-list]'))).toEqual(['X', 'Y']);
  });

  it('sections follow topic order with Other last, an empty topic keeps its header, and each lists its conductors', async () => {
    // Invariant: on All every topic has a section in display order, then Other when it holds a conductor.
    setTopicsDoc({ topics: [B, A], members: { a: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a'), conductor('o')] });
    renderSidebar();
    await settle();
    expect(sectionKeys()).toEqual([B.id, A.id, 'other']);
    expect(liveSidsOf(A.id)).toEqual(['a']);
    expect(liveSidsOf(B.id)).toEqual([]);
    expect(liveSidsOf('other')).toEqual(['o']);
    expect(headToggle(A.id).textContent).toContain('Alpha');
    expect(headToggle('other').textContent).toContain('Other');
  });

  it('a section header rolls up its waiting and running counts', async () => {
    // Invariant: the roll-up reads the strip's per-scope counts — a waiting and a running conductor in Alpha.
    setTopicsDoc({ topics: [A], members: { w: { topic: A.id, parked: false }, r: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('w', WAITING), conductor('r', { status: 'turn' })] });
    renderSidebar();
    await settle();
    expect(el(`[data-topic-head="${A.id}"] [data-topic-rollup]`).textContent).toBe('1 waiting · 1 running');
    expect(el(`[data-topic-head="${A.id}"] [data-topic-count]`).textContent).toBe('2');
  });

  it("a section header's roll-up omits a zero part, and Other rolls up too but has no ⋮ while a topic's ⋮ takes no width", async () => {
    // Invariant: zero roll-up parts are omitted (never `0 waiting · 1 running`); Other has no ⋮; a topic's ⋮ is in overlay mode.
    setTopicsDoc({ topics: [A], members: { r: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('r', { status: 'turn' }), conductor('o', WAITING)] });
    renderSidebar();
    await settle();
    expect(el(`[data-topic-head="${A.id}"] [data-topic-rollup]`).textContent).toBe('1 running');
    expect(el('[data-topic-head="other"] [data-topic-rollup]').textContent).toBe('1 waiting');
    expect(el('[data-topic-head="other"]').querySelector('[data-col="act"]')).toBeNull();
    expect(el(`[data-topic-head="${A.id}"] [data-col="act"]`).getAttribute('data-kebab-mode')).toBe('overlay');
  });

  it('collapsing a section hides its conductors and persists across a reload', async () => {
    // Invariant: a section's collapse is remembered per browser under its storage key.
    setTopicsDoc({ topics: [A], members: { a: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a')] });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderSidebar();
    await settle();
    fireEvent.click(headToggle(A.id));
    expect(headToggle(A.id).getAttribute('aria-expanded')).toBe('false');
    expect(sidsIn(sectionOf(A.id))).toEqual([]);
    expect(setItem).toHaveBeenCalledWith('code-conductor:topics-collapsed', JSON.stringify([A.id]));
    setItem.mockRestore();
    vi.resetModules();
    const fresh = await import('./state');
    expect(fresh.sidebarStore.get().collapsedTopics).toEqual([A.id]);
  });
});

describe('Parked and Inactive', () => {
  it('Parked is closed by default and holds the parked live and inactive conductors; Inactive lists only the unparked', async () => {
    // Invariant: a parked conductor, live or not, sits in its section's Parked group; Inactive excludes it.
    setTopicsDoc({ topics: [A], members: { pl: { topic: A.id, parked: true }, pi: { topic: A.id, parked: true } } });
    seed({ instances: [conductor('pl', { createdAt: 1 }), conductor('l')], conductSessions: [{ sessionId: 'pi', lastActivity: 5 }, { sessionId: 'i', lastActivity: 2 }] });
    renderSidebar();
    await settle();
    expect(parkedToggle(A.id).getAttribute('aria-expanded')).toBe('false');
    expect(parkedToggle(A.id).textContent).toContain('Parked (2)');
    expect(sidsIn(el(`[data-parked="${A.id}"]`))).toEqual([]);
    fireEvent.click(parkedToggle(A.id));
    expect(sidsIn(el(`[data-parked="${A.id}"]`))).toEqual(['pi', 'pl']);
    expect(sidsIn(inactiveGroup())).toEqual(['i']);
  });
});

describe('a scoped list', () => {
  it('shows only the scope\'s section and its own inactive conductors', async () => {
    // Invariant: a topic scope narrows the Conductors list to that topic, Inactive included.
    setTopicsDoc({ topics: [A, B], members: { a: { topic: A.id, parked: false }, ai: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a'), conductor('o')], conductSessions: [{ sessionId: 'ai', lastActivity: 2 }, { sessionId: 'oi', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    act(() => setScope(A.id));
    expect(sectionKeys()).toEqual([A.id]);
    expect(sidsIn(inactiveGroup())).toEqual(['ai']);
    act(() => setScope('other'));
    expect(sectionKeys()).toEqual(['other']);
    expect(liveSidsOf('other')).toEqual(['o']);
    expect(sidsIn(inactiveGroup())).toEqual(['oi']);
  });

  it('an empty topic says so under its header', async () => {
    // Invariant: a scope with no conductors at all shows the empty-topic note on the empty-state hook.
    setTopicsDoc({ topics: [A, B], members: { a: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a')] });
    renderSidebar();
    await settle();
    expect(el('[data-conductors-empty]')).toBeNull();
    act(() => setScope(B.id));
    expect(sectionKeys()).toEqual([B.id]);
    expect(el(`[data-topic-section="${B.id}"] [data-conductors-empty]`)?.textContent).toBe('No conductors in this topic · tap Conduct');
  });
});
