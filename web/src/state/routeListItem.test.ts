// Leaving Settings, or for another section, from an item that was opened from its list: the entry of the list below the
// item must not stay behind, or the next Back shows it. happy-dom runs history.back() and its popstate synchronously.
import '@/test/browserHash';
import { beforeEach, describe, expect, it } from 'vitest';
import { closeView, openListItem, openView, replaceView, routeStore, syncRoute } from './route';

const LIST = '#settings/plugins';
const ITEM = `${LIST}/library/a`;

beforeEach(() => { history.pushState(null, '', '/#session=s1'); syncRoute(); });

describe('an item opened from its list', () => {
  it('closeView leaves the view, past the list', () => {
    openView(LIST);
    openListItem(ITEM);
    closeView('s2');
    expect(location.hash).toBe('#session=s1');
    expect(routeStore.get().route.view).toBe('session');
  });

  it('closeView over a list nothing of cc is below writes the session over the list', () => {
    history.replaceState(null, '', `/${LIST}`);
    syncRoute();
    openListItem(ITEM);
    closeView('s2');
    expect(location.hash).toBe('#session=s2');
    expect(history.state).toBeNull();
  });

  it('another section replaces the list, not the item above it', () => {
    openView(LIST);
    openListItem(ITEM);
    const seen: string[] = [];
    const stop = routeStore.subscribe(() => seen.push(routeStore.get().route.hash));
    replaceView('#settings/archived');
    stop();
    expect(seen, 'the list does not show on the way').toEqual(['#settings/archived']);
    closeView('s2');
    expect(location.hash).toBe('#session=s1');
  });
});
