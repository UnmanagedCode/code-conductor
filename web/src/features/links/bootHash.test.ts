// consumeOpenHash: a page loaded at an `#open/` hash (a new tab from a modified click) has the hash replaced away with
// no new history entry and the link dispatched once, as a transcript click would; any other hash is left alone.
import '@/test/browserHash';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dispatched: [] as unknown[][] }));
vi.mock('./dispatch', () => ({ dispatchLink: vi.fn(async (...a: unknown[]) => { h.dispatched.push(a); }) }));

import { consumeOpenHash } from './bootHash';
import { followTranscriptHash } from '@/components/viewLinks';
import { routeStore, syncRoute } from '@/state/route';

beforeEach(() => { h.dispatched.length = 0; });

describe('consumeOpenHash', () => {
  // Pins: the `#open/` hash is replaced (no entry) and dispatched once with the transcript follow.
  it('consumes an #open hash once', () => {
    history.replaceState(null, '', '/app?x=1#open/file/?project=p&path=a.ts');
    syncRoute();
    const before = history.length;
    consumeOpenHash();
    expect(location.hash).toBe('');
    expect(location.pathname + location.search).toBe('/app?x=1');
    expect(history.length).toBe(before);
    expect(routeStore.get().route.hash).toBe('');
    expect(h.dispatched).toEqual([[{ verb: 'open', kind: 'file', query: 'project=p&path=a.ts' }, { follow: followTranscriptHash }]]);
    consumeOpenHash();
    expect(h.dispatched).toHaveLength(1);
  });

  // Pins: any other hash is left exactly as it is, with nothing dispatched.
  it.each(['#session=s1', '#plugin/a/', ''])('leaves %j alone', (hash) => {
    history.replaceState(null, '', `/${hash}`);
    consumeOpenHash();
    expect(location.hash).toBe(hash);
    expect(h.dispatched).toEqual([]);
  });
});
