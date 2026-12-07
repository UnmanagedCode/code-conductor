// The view entry a plugin link pushes remembers the plugin it left (`routeStore.from`, the entry's `ccFrom`).
import '@/test/browserHash';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeView, openView, replaceHash, routeStore, syncRoute } from './route';
import { writeSessionAnchor } from '@shared/anchor';

beforeEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/#session=s1');
  syncRoute();
});

describe('openView with an origin', () => {
  // Pins: the pushed entry carries {ccView:1, ccFrom}, and routeStore.from reads it; without an origin the entry has none.
  it('pushes the origin on the entry', () => {
    openView('#plugin/beta/x', 'alpha');
    expect(history.state).toEqual({ ccView: 1, ccFrom: 'alpha' });
    expect(routeStore.get().from).toBe('alpha');
    openView('#plugin/gamma/');
    expect(history.state).toEqual({ ccView: 1 });
    expect(routeStore.get().from).toBeNull();
  });

  // Pins: a replace (the frame's own navigation mirrored by hashMirror) keeps the entry's origin.
  it('replaceHash keeps the origin', () => {
    openView('#plugin/beta/x', 'alpha');
    replaceHash('#plugin/beta/y');
    expect(history.state).toEqual({ ccView: 1, ccFrom: 'alpha' });
    expect(routeStore.get().from).toBe('alpha');
  });

  // Pins: Back from a link entry onto a plain view entry reads from === null (popstate syncs it).
  it('history.back onto a plain entry clears from', () => {
    openView('#plugin/alpha/a');
    openView('#plugin/beta/x', 'alpha');
    expect(routeStore.get().from).toBe('alpha');
    history.back();
    expect(location.hash).toBe('#plugin/alpha/a');
    expect(routeStore.get().from).toBeNull();
  });

  // Pins: closing from a link entry steps back once and lands on the origin's hash.
  it('closeView steps back onto the origin', () => {
    openView('#plugin/alpha/a');
    openView('#plugin/beta/x', 'alpha');
    const back = vi.spyOn(history, 'back');
    closeView('s1');
    expect(back).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#plugin/alpha/a');
  });

  // Pins: an anchor write replaces the entry's state, so the origin is dropped.
  it('writing the session anchor clears from', () => {
    openView('#plugin/beta/x', 'alpha');
    writeSessionAnchor('s1');
    syncRoute();
    expect(routeStore.get().from).toBeNull();
  });
});

describe('a reload', () => {
  // Pins: the origin is read from the current history entry when the route module loads, so it survives a reload; a later anchor write drops it.
  it('reads the entry\'s origin at load', async () => {
    history.replaceState({ ccView: 1, ccFrom: 'alpha' }, '', '/#plugin/beta/x');
    vi.resetModules();
    const fresh = await import('./route');
    expect(fresh.routeStore.get().from).toBe('alpha');
    writeSessionAnchor('s1');
    fresh.syncRoute();
    expect(fresh.routeStore.get().from).toBeNull();
  });
});

describe('an entry whose state changes under the same hash', () => {
  // Pins: sync() follows the entry's state even when the hash is unchanged, so `from` goes to null when the state loses its origin and back to the origin when it gains one.
  it('from follows the state with no hash change', () => {
    history.replaceState({ ccView: 1, ccFrom: 'alpha' }, '', '/#plugin/beta/x');
    syncRoute();
    expect(routeStore.get().from).toBe('alpha');
    history.replaceState({ ccView: 1 }, '', '/#plugin/beta/x');
    syncRoute();
    expect(routeStore.get().from).toBeNull();
    history.replaceState({ ccView: 1, ccFrom: 'alpha' }, '', '/#plugin/beta/x');
    syncRoute();
    expect(routeStore.get().from).toBe('alpha');
    history.replaceState(null, '', '/#plugin/beta/x');
    syncRoute();
    expect(routeStore.get().from).toBeNull();
  });
});
