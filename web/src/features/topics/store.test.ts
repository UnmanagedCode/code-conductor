// The topics store: the per-browser scope's persistence and fallbacks, and
// startTopics keeping the document in step with the server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeFetch } from '@/test/routeFetch';

const { bus } = vi.hoisted(() => ({ bus: new EventTarget() }));
vi.mock('@shared/ws', () => ({ bus }));

const SCOPE_KEY = 'code-conductor:topic-scope';
const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };

/** A fresh copy of the store module, which reads the stored scope at load. */
async function freshStore() {
  vi.resetModules();
  return import('./store');
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the active scope', () => {
  it('persists under its key and is read back at load', async () => {
    // Invariant: the scope is per browser — setScope writes it to localStorage and a fresh load starts from it.
    const s1 = await freshStore();
    s1.setScope(A.id);
    expect(localStorage.getItem(SCOPE_KEY)).toBe(A.id);
    const s2 = await freshStore();
    expect(s2.scopeStore.get().scope).toBe(A.id);
  });

  it('an invalid stored value starts as All', async () => {
    // Invariant: only all, other or a topic-id-shaped value is taken from storage.
    localStorage.setItem(SCOPE_KEY, 'bogus value');
    expect((await freshStore()).scopeStore.get().scope).toBe('all');
  });

  it('a document that no longer lists the scoped topic resets the scope to All', async () => {
    // Invariant: deleting the active topic (seen through a refetch) falls back to All; a still-listed topic stays.
    const s = await freshStore();
    s.setTopicsDoc({ topics: [A, B], members: {} });
    s.setScope(A.id);
    s.setTopicsDoc({ topics: [A], members: {} });
    expect(s.scopeStore.get().scope).toBe(A.id);
    s.setTopicsDoc({ topics: [B], members: {} });
    expect(s.scopeStore.get().scope).toBe('all');
    expect(localStorage.getItem(SCOPE_KEY)).toBe('all');
  });

  it('a stored Other resets to All while no topic exists and stays with one', async () => {
    // Invariant: Other is a scope only once a topic exists; with none, a stored Other is rewritten to All.
    const s = await freshStore();
    s.setScope('other');
    s.setTopicsDoc({ topics: [A], members: {} });
    expect(s.scopeStore.get().scope).toBe('other');
    s.setTopicsDoc({ topics: [], members: {} });
    expect(s.scopeStore.get().scope).toBe('all');
    expect(localStorage.getItem(SCOPE_KEY)).toBe('all');
  });

  it('scopeForSpawn names a topic scope only', async () => {
    // Invariant: Conduct adopts a topic scope; All and Other spawn with no topic.
    const s = await freshStore();
    s.setTopicsDoc({ topics: [A], members: {} });
    s.setScope(A.id);
    expect(s.scopeForSpawn()).toBe(A.id);
    s.setScope('other');
    expect(s.scopeForSpawn()).toBeUndefined();
    s.setScope('all');
    expect(s.scopeForSpawn()).toBeUndefined();
  });
});

describe('startTopics', () => {
  it('fetches at start, on every socket open and on every topics hint', async () => {
    // Invariant: the document is refetched at start, on (re)connect and on the server's `topics` hint.
    let n = 0;
    routeFetch({ 'GET /api/topics': () => ({ json: { topics: n++ === 0 ? [] : [A], members: {} } }) });
    vi.resetModules();
    const { startTopics } = await import('./index');
    const { topicsStore } = await import('./store');
    const stop = startTopics();
    try {
      await vi.waitFor(() => expect(n).toBe(1));
      bus.dispatchEvent(new CustomEvent('open'));
      await vi.waitFor(() => expect(topicsStore.get().doc.topics).toEqual([A]));
      expect(n).toBe(2);
      bus.dispatchEvent(new CustomEvent('topics'));
      await vi.waitFor(() => expect(n).toBe(3));
    } finally { stop(); }
  });
});
