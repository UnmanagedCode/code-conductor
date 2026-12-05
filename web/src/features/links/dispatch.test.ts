// dispatchLink: an `#open/` link validated client-side, the host slot first when filled, then the server's fan-out —
// none willing → toast + clipboard, one → opened directly, several → the picker every time; a route is followed only
// when cc would open it; a newer dispatch supersedes an older one; a slow step shows a loading toast.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { held, routeFetch, type RouteAnswer } from '@/test/routeFetch';
import { SERVER_UNREACHABLE_MESSAGE } from '@shared/http';
import { ccLinkIntent, routeStore, syncRoute, type LinkIntent } from '@/state/route';

const h = vi.hoisted(() => ({
  toasts: [] as unknown[][],
  picks: [] as unknown[],
  pickAnswer: { value: null as string | null | Promise<string | null> },
  closes: { n: 0 },
}));
vi.mock('@/ui/feedback', () => ({
  toast: {
    warning: (...a: unknown[]) => h.toasts.push(['warning', ...a]),
    loading: (...a: unknown[]) => { h.toasts.push(['loading', ...a]); return 'L1'; },
    dismiss: (...a: unknown[]) => h.toasts.push(['dismiss', ...a]),
  },
}));
vi.mock('./OpenWithHost', () => ({
  chooseHandler: vi.fn(async (opts: unknown) => { h.picks.push(opts); return h.pickAnswer.value; }),
  closeHandlerPicker: () => { h.closes.n++; },
}));

import { dispatchLink, LINK_PENDING_TOAST_MS } from './dispatch';
import { setLinkHost, LINK_HOST_TIMEOUT_MS } from './hostSlot';

const TARGET = { project: 'p', worktree: null, system: 'local', remoteId: null, root: '/r', path: 'a.ts', absPath: '/r/a.ts', line: 3, endLine: null, col: null, endCol: null };
const A = { id: 'a', name: 'Alpha', navLabel: null, icon: null };
const B = { id: 'b', name: 'Beta', navLabel: 'B', icon: 'package' };
const LINK = '#open/file/?project=p&path=a.ts&line=3';
const intent = (href = LINK) => ccLinkIntent(href) as LinkIntent;
const query = (handlers: unknown[], asked = handlers.length): RouteAnswer => ({ json: { target: TARGET, label: '/r/a.ts:3', asked, handlers } });

let writes: string[];
function stubClipboard(outcome: 'resolve' | 'reject' = 'resolve') {
  writes = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (t: string) => { writes.push(t); return outcome === 'resolve' ? Promise.resolve() : Promise.reject(new Error('denied')); } },
  });
}
const warnings = () => h.toasts.filter((t) => t[0] === 'warning').map((t) => t.slice(1));
const urls = (calls: { url: string }[]) => calls.map((c) => c.url);

beforeEach(() => {
  h.toasts.length = 0;
  h.picks.length = 0;
  h.pickAnswer.value = null;
  h.closes.n = 0;
  stubClipboard();
  history.replaceState(null, '', '/#session=s1');
  syncRoute();
});
afterEach(() => {
  setLinkHost(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an invalid link', () => {
  // Pins: a malformed link, an unknown kind or a bad param is a toast + clipboard copy with the reason, and nothing is fetched.
  it.each([
    ['#open/file', '#open/file', /malformed/],
    ['#open/folder/?path=/x', '/x', /no plugin opens folder links/],
    ['#open/file/?path=/x&lines=3', '/x', /unknown parameter 'lines'/],
    ['#open/file/?project=p&path=../x', '../x', /escapes the project root/],
  ])('%s → toast with the reason, no fetch', async (href, label, reason) => {
    const calls = routeFetch({});
    const follow = vi.fn();
    await dispatchLink(intent(href), { follow });
    expect(calls).toEqual([]);
    expect(writes).toEqual([label]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0][0]).toBe(label);
    expect(warnings()[0][1]).toMatch(reason);
    expect(warnings()[0][1]).toMatch(/copied$/);
    expect(follow).not.toHaveBeenCalled();
  });

  // Pins: a malformed link's toast and clipboard carry the link that failed, as written, not a generic stand-in.
  it('a malformed link toasts and copies its own fragment', async () => {
    const calls = routeFetch({});
    await dispatchLink(intent('http://cc.internal/#open/file/src/a.ts?line=3'), { follow: vi.fn() });
    expect(calls).toEqual([]);
    expect(writes).toEqual(['#open/file/src/a.ts?line=3']);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0][0]).toBe('#open/file/src/a.ts?line=3');
    expect(warnings()[0][1]).toMatch(/malformed link/);
  });

  // Pins: a failed copy is said so in the toast.
  it('a failed copy says so', async () => {
    routeFetch({});
    stubClipboard('reject');
    await dispatchLink(intent('#open/file'), { follow: vi.fn() });
    expect(warnings()[0][1]).toMatch(/copy failed$/);
  });
});

describe('the host slot', () => {
  // Pins: a filled slot is asked with the resolved target before any plugin query, and true ends the dispatch.
  it('is consulted first; true ends the dispatch', async () => {
    const calls = routeFetch({ 'POST /api/links/resolve': () => ({ json: { target: TARGET, label: '/r/a.ts:3' } }) });
    const asked: unknown[] = [];
    setLinkHost(async (req) => { asked.push(req); return true; });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(urls(calls)).toEqual(['/api/links/resolve']);
    expect(calls[0].body).toEqual({ verb: 'open', kind: 'file', params: { project: 'p', path: 'a.ts', line: '3' } });
    expect(asked).toEqual([{ verb: 'open', kind: 'file', target: TARGET, label: '/r/a.ts:3' }]);
    expect(warnings()).toEqual([]);
  });

  // Pins: a slot that rejects, answers false, or does not answer within LINK_HOST_TIMEOUT_MS falls through to the plugins.
  it.each([
    ['rejects', () => Promise.reject(new Error('x'))],
    ['answers false', async () => false],
    ['never answers', () => new Promise<boolean>(() => {})],
  ])('a slot that %s falls through', async (_name, fn) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const calls = routeFetch({
      'POST /api/links/resolve': () => ({ json: { target: TARGET, label: '/r/a.ts:3' } }),
      'POST /api/links/query': () => query([A]),
      'POST /api/links/open': () => ({ json: { result: 'handled' } }),
    });
    setLinkHost(fn);
    const done = dispatchLink(intent(), { follow: vi.fn() });
    await vi.advanceTimersByTimeAsync(LINK_HOST_TIMEOUT_MS);
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/query', '/api/links/open']);
  });

  // Pins: with the slot empty, resolve is skipped entirely.
  it('empty → no resolve call', async () => {
    const calls = routeFetch({ 'POST /api/links/query': () => query([]) });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(urls(calls)).toEqual(['/api/links/query']);
  });
});

describe('the plugin fan-out', () => {
  // Pins: no handler declared → toast + copy of the server's label, reason "no plugin opens file links".
  it('asked 0 → no plugin opens file links', async () => {
    routeFetch({ 'POST /api/links/query': () => query([], 0) });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(writes).toEqual(['/r/a.ts:3']);
    expect(warnings()).toEqual([['/r/a.ts:3', 'no plugin opens file links · copied']]);
  });

  // Pins: handlers asked but none willing → toast + copy, reason "no plugin can open this file".
  it('asked > 0, none willing → no plugin can open this file', async () => {
    const calls = routeFetch({ 'POST /api/links/query': () => query([], 2) });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(warnings()).toEqual([['/r/a.ts:3', 'no plugin can open this file · copied']]);
    expect(urls(calls)).toEqual(['/api/links/query']);
  });

  // Pins: one willing handler is opened directly, no picker, and its route is followed.
  it('one willing → open with no picker; route → follow(hash)', async () => {
    const calls = routeFetch({
      'POST /api/links/query': () => query([A]),
      'POST /api/links/open': () => ({ json: { result: 'route', hash: '#plugin/a/edit?f=a.ts' } }),
    });
    const follow = vi.fn();
    await dispatchLink(intent(), { follow });
    expect(h.picks).toEqual([]);
    expect(calls[1].body).toEqual({ verb: 'open', kind: 'file', params: { project: 'p', path: 'a.ts', line: '3' }, pluginId: 'a' });
    expect(follow).toHaveBeenCalledExactlyOnceWith('#plugin/a/edit?f=a.ts');
    expect(warnings()).toEqual([]);
  });

  // Pins: two or more willing → the picker is offered exactly them, every time (no remembered choice); the pick is opened.
  it('two willing → the picker, every time', async () => {
    const calls = routeFetch({
      'POST /api/links/query': () => query([A, B], 3),
      'POST /api/links/open': () => ({ json: { result: 'handled' } }),
    });
    h.pickAnswer.value = 'b';
    await dispatchLink(intent(), { follow: vi.fn() });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(h.picks).toEqual([
      { label: '/r/a.ts:3', noun: 'file', handlers: [A, B] },
      { label: '/r/a.ts:3', noun: 'file', handlers: [A, B] },
    ]);
    expect(calls.filter((c) => c.url === '/api/links/open').map((c) => c.body.pluginId)).toEqual(['b', 'b']);
  });

  // Pins: a cancelled picker ends the dispatch silently.
  it('picker cancelled → nothing', async () => {
    const calls = routeFetch({ 'POST /api/links/query': () => query([A, B]) });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(urls(calls)).toEqual(['/api/links/query']);
    expect(warnings()).toEqual([]);
  });

  // Pins: `handled` follows nothing and leaves the route as it was.
  it('handled → no follow, route unchanged', async () => {
    routeFetch({ 'POST /api/links/query': () => query([A]), 'POST /api/links/open': () => ({ json: { result: 'handled' } }) });
    const follow = vi.fn();
    const before = routeStore.get().route;
    await dispatchLink(intent(), { follow });
    expect(follow).not.toHaveBeenCalled();
    expect(routeStore.get().route).toBe(before);
    expect(warnings()).toEqual([]);
  });

  // Pins: an open failure is a toast carrying the server's message (which names the plugin).
  it('open failure → toast with the message', async () => {
    routeFetch({
      'POST /api/links/query': () => query([A]),
      'POST /api/links/open': () => ({ status: 502, json: { error: 'Alpha: no such file', code: 'LINK_OPEN_FAILED' } }),
    });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(warnings()).toEqual([['/r/a.ts:3', 'Alpha: no such file · copied']]);
  });

  // Pins: a route cc would not open (a dot segment out of the plugin's mount) is a toast, never followed.
  it('a dot-segment route → toast, not follow', async () => {
    routeFetch({ 'POST /api/links/query': () => query([A]), 'POST /api/links/open': () => ({ json: { result: 'route', hash: '#plugin/a/../../api/x' } }) });
    const follow = vi.fn();
    await dispatchLink(intent(), { follow });
    expect(follow).not.toHaveBeenCalled();
    expect(warnings()).toHaveLength(1);
  });

  // Pins: a server refusal (unknown project) is a toast with its message — never the plugin overlay or a route change.
  it('an ApiError → toast with its message', async () => {
    const before = location.hash;
    routeFetch({ 'POST /api/links/query': () => ({ status: 404, json: { error: "project 'p' not found", code: 'PROJECT_UNKNOWN' } }) });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(warnings()).toEqual([['a.ts:3', "project 'p' not found · copied"]]);
    expect(location.hash).toBe(before);
  });

  // Pins: the server unreachable → toast with the unreachable message and the client's own label.
  it('a NetworkError → the unreachable toast', async () => {
    routeFetch({ 'POST /api/links/query': () => new TypeError('Failed to fetch') });
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(warnings()).toEqual([['a.ts:3', `${SERVER_UNREACHABLE_MESSAGE} · copied`]]);
  });
});

describe('supersede and pending', () => {
  // Pins: a newer dispatch closes an open picker and makes the older dispatch's later results no-ops.
  it('a superseded dispatch is dropped', async () => {
    const first = held<RouteAnswer>();
    let n = 0;
    routeFetch({
      'POST /api/links/query': () => (n++ === 0 ? first.answer : query([], 0)),
      'POST /api/links/open': () => ({ json: { result: 'route', hash: '#plugin/a/x' } }),
    });
    const follow1 = vi.fn();
    const one = dispatchLink(intent(), { follow: follow1 });
    const closesBefore = h.closes.n;
    await dispatchLink(intent('#open/file/?path=/z'), { follow: vi.fn() });
    expect(h.closes.n).toBe(closesBefore + 1);
    first.release(query([A]));
    await one;
    expect(follow1).not.toHaveBeenCalled();
    expect(warnings()).toEqual([['/r/a.ts:3', 'no plugin opens file links · copied']]);
  });

  // Pins: a step still pending after LINK_PENDING_TOAST_MS shows "Opening <label>…", dismissed when it settles; a fast one shows none.
  it('a slow step shows a loading toast, dismissed on settle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = held<RouteAnswer>();
    routeFetch({ 'POST /api/links/query': () => slow.answer });
    const done = dispatchLink(intent(), { follow: vi.fn() });
    await vi.advanceTimersByTimeAsync(LINK_PENDING_TOAST_MS - 1);
    expect(h.toasts.filter((t) => t[0] === 'loading')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.toasts).toEqual([['loading', 'Opening a.ts:3…']]);
    slow.release(query([], 0));
    await done;
    expect(h.toasts.slice(0, 2)).toEqual([['loading', 'Opening a.ts:3…'], ['dismiss', 'L1']]);
  });

  it('a fast step shows no loading toast', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    routeFetch({ 'POST /api/links/query': () => query([], 0) });
    await dispatchLink(intent(), { follow: vi.fn() });
    await vi.advanceTimersByTimeAsync(LINK_PENDING_TOAST_MS * 2);
    expect(h.toasts.filter((t) => t[0] !== 'warning')).toEqual([]);
  });
});
