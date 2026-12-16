// The Conductors list's topic sections: headers only once a topic exists, topic order with Other last, the
// roll-up, persisted collapse, each section's Parked and Inactive groups, and the scoped list.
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
vi.mock('@/features/views/AppSwitcher', () => ({ AppsButton: () => null }));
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
/** The conductors a section lists outside its Parked and Inactive groups. */
const liveSidsOf = (key: string) => sidsIn(sectionOf(key))
  .filter((sid) => !sectionOf(key).querySelector(`:is([data-parked], [data-conductors-inactive]) [data-conductor="${sid}"]`));
const parkedToggle = (key: string) => el(`[data-parked="${key}"] > [data-tree-row] [data-section-toggle]`);
const inactiveToggle = (key: string) => el(`[data-conductors-inactive="${key}"] > [data-tree-row] [data-section-toggle]`);
/** A section's own groups, in DOM order: 'live' for each root conductor block outside a group, then 'parked' and 'inactive'. */
const groupOrderOf = (key: string) => [...sectionOf(key).querySelectorAll('[data-conductor], [data-parked], [data-conductors-inactive]')]
  .filter((n) => n.matches('[data-parked], [data-conductors-inactive]') || !n.parentElement?.closest('[data-conductor], [data-parked], [data-conductors-inactive]'))
  .map((n) => (n.matches('[data-parked]') ? 'parked' : n.matches('[data-conductors-inactive]') ? 'inactive' : 'live'));
const headToggle = (key: string) => el(`[data-topic-head="${key}"] [data-section-toggle]`);

beforeEach(() => {
  localStorage.clear();
  sidebarStore.set({ expandedConductors: [], collapsedTopics: [], openParked: [], openInactive: [] });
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
    // Invariant: a parked conductor, live or not, sits in its section's Parked group; each section's Inactive excludes it.
    setTopicsDoc({ topics: [A], members: { pl: { topic: A.id, parked: true }, pi: { topic: A.id, parked: true }, ai: { topic: A.id, parked: false } } });
    seed({
      instances: [conductor('pl', { createdAt: 1 }), conductor('l')],
      conductSessions: [{ sessionId: 'pi', lastActivity: 5 }, { sessionId: 'ai', lastActivity: 3 }, { sessionId: 'i', lastActivity: 2 }],
    });
    renderSidebar();
    await settle();
    expect(parkedToggle(A.id).getAttribute('aria-expanded')).toBe('false');
    expect(parkedToggle(A.id).textContent).toContain('Parked (2)');
    expect(sidsIn(el(`[data-parked="${A.id}"]`))).toEqual([]);
    fireEvent.click(parkedToggle(A.id));
    expect(sidsIn(el(`[data-parked="${A.id}"]`))).toEqual(['pi', 'pl']);
    fireEvent.click(inactiveToggle(A.id));
    fireEvent.click(inactiveToggle('other'));
    expect(sidsIn(inactiveGroup(A.id))).toEqual(['ai']);
    expect(sidsIn(inactiveGroup('other'))).toEqual(['i']);
  });

  it('each section lists live, then Parked, then Inactive, each Inactive group closed by default and toggled on its own', async () => {
    // Invariant: a section's order is live, Parked, Inactive; Inactive starts closed, opens per section, and never holds a parked conductor.
    setTopicsDoc({ topics: [A], members: { a: { topic: A.id, parked: false }, ap: { topic: A.id, parked: true }, ai: { topic: A.id, parked: false } } });
    seed({
      instances: [conductor('a'), conductor('o')],
      conductSessions: [{ sessionId: 'ap', lastActivity: 4 }, { sessionId: 'ai', lastActivity: 3 }, { sessionId: 'oi', lastActivity: 2 }],
    });
    renderSidebar();
    await settle();
    expect(groupOrderOf(A.id)).toEqual(['live', 'parked', 'inactive']);
    expect(groupOrderOf('other')).toEqual(['live', 'inactive']);
    expect(inactiveToggle(A.id).textContent).toContain('Inactive (1)');
    expect(inactiveToggle(A.id).getAttribute('aria-expanded')).toBe('false');
    expect(inactiveToggle('other').getAttribute('aria-expanded')).toBe('false');
    expect(sidsIn(inactiveGroup(A.id))).toEqual([]);
    fireEvent.click(inactiveToggle(A.id));
    expect(inactiveToggle(A.id).getAttribute('aria-expanded')).toBe('true');
    expect(sidsIn(inactiveGroup(A.id))).toEqual(['ai']);
    expect(inactiveToggle('other').getAttribute('aria-expanded')).toBe('false');
    expect(sidsIn(inactiveGroup('other'))).toEqual([]);
    fireEvent.click(inactiveToggle('other'));
    fireEvent.click(parkedToggle(A.id));
    expect(sidsIn(inactiveGroup('other'))).toEqual(['oi']);
    expect([...document.querySelectorAll('[data-conductors-inactive] [data-conductor="ap"]')]).toEqual([]);
    expect(sidsIn(el(`[data-parked="${A.id}"]`))).toEqual(['ap']);
  });

  it('an Other section holding only inactive conductors renders on All, and every header counts live + parked + inactive', async () => {
    // Invariant: Other shows on All when its only conductors are inactive; data-topic-count is live + parked + inactive.
    setTopicsDoc({ topics: [A], members: { a: { topic: A.id, parked: false }, ap: { topic: A.id, parked: true }, ai: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a')], conductSessions: [{ sessionId: 'ap', lastActivity: 4 }, { sessionId: 'ai', lastActivity: 3 }, { sessionId: 'oi', lastActivity: 2 }] });
    renderSidebar();
    await settle();
    expect(sectionKeys()).toEqual([A.id, 'other']);
    expect(el(`[data-topic-head="${A.id}"] [data-topic-count]`).textContent).toBe('3');
    expect(el('[data-topic-head="other"] [data-topic-count]').textContent).toBe('1');
    fireEvent.click(inactiveToggle('other'));
    expect(sidsIn(inactiveGroup('other'))).toEqual(['oi']);
  });
});

describe('a scoped list', () => {
  it('shows only the scope\'s section and its own inactive conductors', async () => {
    // Invariant: a topic scope narrows the Conductors list to that topic, its Inactive group included, and no other section's Inactive shows.
    setTopicsDoc({ topics: [A, B], members: { a: { topic: A.id, parked: false }, ai: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('a'), conductor('o')], conductSessions: [{ sessionId: 'ai', lastActivity: 2 }, { sessionId: 'oi', lastActivity: 1 }] });
    sidebarStore.set({ openInactive: [A.id, 'other'] });
    renderSidebar();
    await settle();
    act(() => setScope(A.id));
    expect(sectionKeys()).toEqual([A.id]);
    expect(sidsIn(inactiveGroup(A.id))).toEqual(['ai']);
    expect(inactiveGroup('other')).toBeNull();
    act(() => setScope('other'));
    expect(sectionKeys()).toEqual(['other']);
    expect(liveSidsOf('other')).toEqual(['o']);
    expect(sidsIn(inactiveGroup('other'))).toEqual(['oi']);
    expect(inactiveGroup(A.id)).toBeNull();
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

  it('a scope whose conductors are all inactive shows its Inactive group and no empty-topic note', async () => {
    // Invariant: scopedEmpty counts a section's inactive conductors, so an inactive-only topic is not called empty.
    setTopicsDoc({ topics: [A, B], members: { a: { topic: A.id, parked: false }, bi: { topic: B.id, parked: false } } });
    seed({ instances: [conductor('a')], conductSessions: [{ sessionId: 'bi', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    act(() => setScope(B.id));
    expect(sectionKeys()).toEqual([B.id]);
    expect(inactiveToggle(B.id).textContent).toContain('Inactive (1)');
    expect(el('[data-conductors-empty]')).toBeNull();
  });
});
