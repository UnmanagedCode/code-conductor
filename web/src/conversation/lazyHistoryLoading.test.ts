// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationModel } from './model';
import { createLazyHistory } from './lazyHistory';

const json = (page: any) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(page)) });

/** A fetch whose answers are held until `release` is called, one per request in order. */
function gatedFetch(pages: any[], calls: string[]) {
  const gates: (() => void)[] = [];
  const fetch = vi.fn((url: string) => {
    calls.push(url);
    const page = pages.shift()!;
    return new Promise((resolve) => gates.push(() => resolve(json(page))));
  });
  return { fetch, release: () => gates.shift()!() };
}
// Local: this file runs in the node environment, which has no DOM for the shared settle().
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 5)); };

afterEach(() => vi.unstubAllGlobals());

describe('earlier-messages sentinel', () => {
  it('reads loading while an older page is in flight and settles to not-loading once it lands', async () => {
    // Invariant: the sentinel's status is loading exactly for the duration of the older-page fetch (tall viewport, so only an explicit load starts it).
    const calls: string[] = [];
    const gate = gatedFetch([
      { events: [{ kind: 'user_echo', text: 'older', userIndex: 3, _seq: 880 }], nextBefore: 870, hasMore: true },
    ], calls);
    vi.stubGlobal('fetch', gate.fetch);
    const model = new ConversationModel();
    const h = createLazyHistory({ model, getActiveId: () => 'inst-lazy' });
    h.setViewport({ clientHeight: () => 400, scrollHeight: () => 5000, preserve: (fn) => fn() });
    h.init({ tailStartSeq: 900 });
    await settle();
    expect(calls).toHaveLength(0);
    expect(h.status.get()).toEqual({ visible: true, loading: false, readyFor: 'inst-lazy', failed: false });

    const pending = h.loadEarlier();
    await settle();
    expect(calls).toHaveLength(1);
    expect(h.status.get()).toEqual({ visible: true, loading: true, readyFor: 'inst-lazy', failed: false });
    expect(model.items).toHaveLength(0);

    gate.release();
    await pending;
    await settle();
    expect(h.status.get()).toEqual({ visible: true, loading: false, readyFor: 'inst-lazy', failed: false });
    expect(model.items.some((i) => i.type === 'user' && i.displayText === 'older')).toBe(true);
  });

  it('a failed page reads failed until the next fetch starts', async () => {
    // Invariant: `failed` is set by a failed (non-ended) fetch, and cleared when the next fetch starts and by init/reset.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    const model = new ConversationModel();
    const h = createLazyHistory({ model, getActiveId: () => 'inst-lazy' });
    h.setViewport({ clientHeight: () => 400, scrollHeight: () => 5000, preserve: (fn) => fn() });
    h.init({ tailStartSeq: 900 });
    await h.loadEarlier();
    expect(h.status.get().failed).toBe(true);
    expect(h.status.get().loading).toBe(false);

    const gate = gatedFetch([{ events: [], hasMore: false, nextBefore: null }], []);
    vi.stubGlobal('fetch', gate.fetch);
    const retry = h.loadEarlier();
    await settle();
    expect(h.status.get()).toMatchObject({ failed: false, loading: true });
    gate.release();
    await retry;

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    h.init({ tailStartSeq: 900 });
    await h.loadEarlier();
    expect(h.status.get().failed).toBe(true);
    h.init({ tailStartSeq: 900 });
    expect(h.status.get().failed).toBe(false);
    await h.loadEarlier();
    h.reset();
    expect(h.status.get().failed).toBe(false);
  });
});
