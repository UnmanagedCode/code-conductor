// The embedding host as the link host slot (docs/embedding.md → Link opening): a framed page that declares `hostOpens`
// posts `linkOpen` to its host after resolving the link, and the host's `linkOpenResult` either ends the dispatch
// (`handled`) or sends it on to the plugins (`declined`, no answer, or an answer cc does not trust). An undeclared
// page dispatches exactly as without a host.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeFetch } from '@/test/routeFetch';
import { frameAs, unframe, HOST_ORIGIN, type HostStub } from '@/test/embedHost';
import { ccLinkIntent, syncRoute, type LinkIntent } from '@/state/route';
import { readPageFocus } from '@/app/focus';
import { readPageEmbed } from '@/app/hostChannel';
import { setFocus } from '@shared/focus';

const h = vi.hoisted(() => ({ toasts: [] as unknown[][], picks: [] as unknown[] }));
vi.mock('@/ui/feedback', () => ({
  toast: {
    warning: (...a: unknown[]) => h.toasts.push(['warning', ...a]),
    loading: (...a: unknown[]) => { h.toasts.push(['loading', ...a]); return 'L1'; },
    dismiss: (...a: unknown[]) => h.toasts.push(['dismiss', ...a]),
  },
}));
vi.mock('./OpenWithHost', () => ({
  chooseHandler: vi.fn(async (opts: unknown) => { h.picks.push(opts); return null; }),
  closeHandlerPicker: () => {},
}));

import { dispatchLink } from './dispatch';
import { askLinkHost, hasLinkHost, LINK_HOST_TIMEOUT_MS } from './hostSlot';
import { startEmbedLinkHost } from './embedLinkHost';

const TARGET = { project: 'p', worktree: null, system: 'local', remoteId: null, root: '/r', path: 'a.ts', absPath: '/r/a.ts', line: 3, endLine: null, col: null, endCol: null };
const LABEL = '/r/a.ts:3';
const LINK = '#open/file/?project=p&path=a.ts&line=3';
const A = { id: 'a', name: 'Alpha', navLabel: null, icon: null };
const intent = () => ccLinkIntent(LINK) as LinkIntent;
const urls = (calls: { url: string }[]) => calls.map((c) => c.url);

/** The three /api/links routes: resolve answers TARGET, one willing plugin that handles the open. */
const links = () => routeFetch({
  'POST /api/links/resolve': () => ({ json: { target: TARGET, label: LABEL } }),
  'POST /api/links/query': () => ({ json: { target: TARGET, label: LABEL, asked: 1, handlers: [A] } }),
  'POST /api/links/open': () => ({ json: { result: 'handled' } }),
});

/** Lets the fetch stub and dispatch's awaits run (setImmediate is never faked here) until `host` has `n` linkOpen posts. */
async function untilLinkOpen(host: HostStub, n = 1): Promise<any> {
  for (let i = 0; i < 50 && host.of('linkOpen').length < n; i++) await new Promise((r) => setImmediate(r));
  expect(host.of('linkOpen')).toHaveLength(n);
  return host.of('linkOpen')[n - 1];
}
/** Lets pending awaits run without advancing any faked timer. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

let stop: () => void = () => {};
/** Frames the page at `search` and starts the link host, as main.tsx does. */
function frame(search: string): HostStub {
  const host = frameAs(search);
  stop = startEmbedLinkHost();
  return host;
}
const answer = (host: HostStub, reqId: string, result: string, over?: Parameters<HostStub['deliver']>[1]) =>
  host.deliver({ cc: 1, type: 'linkOpenResult', reqId, result }, over);

beforeEach(() => {
  h.toasts.length = 0;
  h.picks.length = 0;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.resolve() } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  stop();
  stop = () => {};
  unframe();
  vi.useRealTimers();
});

describe('a page that declares hostOpens=file', () => {
  // Pins: a declared focus page posts `linkOpen` to the parent, naming the host's origin, with a reqId of the id rule, the
  // verb, the kind, the resolved label and target as resolve answered them; `handled` ends the dispatch after resolve alone —
  // no query, no open, no toast, no picker.
  it('posts linkOpen with the resolved target; handled ends the dispatch', async () => {
    const calls = links();
    const host = frame('?focus=root-1&hostOpens=file');
    const done = dispatchLink(intent(), { follow: vi.fn() });
    const msg = await untilLinkOpen(host);
    expect(host.posted.find((p) => p.msg.type === 'linkOpen')!.origin).toBe(HOST_ORIGIN);
    expect(msg).toEqual({ cc: 1, type: 'linkOpen', reqId: expect.stringMatching(/^[A-Za-z0-9_-]+$/), verb: 'open', kind: 'file', label: LABEL, target: TARGET });
    answer(host, msg.reqId, 'handled');
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve']);
    expect(h.toasts).toEqual([]);
    expect(h.picks).toEqual([]);
  });

  // Pins: `declined` moves the dispatch on to the plugins at once, with no faked timer advanced.
  it('declined → the plugins run without waiting out the timeout', async () => {
    const calls = links();
    const host = frame('?focus=root-1&hostOpens=file');
    const done = dispatchLink(intent(), { follow: vi.fn() });
    answer(host, (await untilLinkOpen(host)).reqId, 'declined');
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/query', '/api/links/open']);
  });

  // Pins: with no answer the dispatch waits exactly LINK_HOST_TIMEOUT_MS before the plugins, and a `handled` arriving after
  // that changes nothing (the plugin open already ran, nothing else is fetched or shown).
  it('no answer → the plugins after LINK_HOST_TIMEOUT_MS; a late handled is ignored', async () => {
    const calls = links();
    const host = frame('?focus=root-1&hostOpens=file');
    const done = dispatchLink(intent(), { follow: vi.fn() });
    const { reqId } = await untilLinkOpen(host);
    await vi.advanceTimersByTimeAsync(LINK_HOST_TIMEOUT_MS - 1);
    expect(urls(calls)).toEqual(['/api/links/resolve']);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/query', '/api/links/open']);
    answer(host, reqId, 'handled');
    await settle();
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/query', '/api/links/open']);
    expect(h.toasts).toEqual([]);
  });

  // Pins: a sidebar page that declares hostOpens is a link host too.
  it('a sidebar page posts linkOpen as well', async () => {
    const calls = links();
    const host = frame('?view=sidebar&hostOpens=file');
    const done = dispatchLink(intent(), { follow: vi.fn() });
    answer(host, (await untilLinkOpen(host)).reqId, 'handled');
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve']);
  });

  // Pins: an answer settles only the request its reqId names: a newer dispatch is not ended by the older one's late
  // `handled`, and its own `declined` still sends it on to the plugins.
  it('a superseded dispatch\'s late handled does not end the newer one', async () => {
    const calls = links();
    const host = frame('?focus=root-1&hostOpens=file');
    const one = dispatchLink(intent(), { follow: vi.fn() });
    const first = await untilLinkOpen(host, 1);
    const two = dispatchLink(intent(), { follow: vi.fn() });
    const second = await untilLinkOpen(host, 2);
    expect(second.reqId).not.toBe(first.reqId);
    answer(host, first.reqId, 'handled');
    await one;
    await settle();
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/resolve']);
    answer(host, second.reqId, 'declined');
    await two;
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/resolve', '/api/links/query', '/api/links/open']);
  });

  // Pins: the slot answers false at once, posting nothing, for a kind the page did not declare.
  it('an undeclared kind is declined without a post', async () => {
    const host = frame('?focus=root-1&hostOpens=file');
    const result = askLinkHost({ verb: 'open', kind: 'folder', target: TARGET, label: LABEL });
    expect(await result).toBe(false);
    expect(host.of('linkOpen')).toEqual([]);
  });
});

describe('an answer cc does not trust is ignored: the dispatch falls through at the timeout', () => {
  async function untrusted(send: (host: HostStub, reqId: string) => void) {
    const calls = links();
    const host = frame('?focus=root-1&hostOpens=file');
    const done = dispatchLink(intent(), { follow: vi.fn() });
    send(host, (await untilLinkOpen(host)).reqId);
    await settle();
    expect(urls(calls)).toEqual(['/api/links/resolve']);
    await vi.advanceTimersByTimeAsync(LINK_HOST_TIMEOUT_MS);
    await done;
    expect(urls(calls)).toEqual(['/api/links/resolve', '/api/links/query', '/api/links/open']);
  }

  // Pins: an answer naming a reqId cc never sent settles nothing.
  it('a wrong reqId', () => untrusted((host) => answer(host, 'link-999', 'handled')));
  // Pins: an answer from another origin is ignored.
  it('a wrong origin', () => untrusted((host, id) => answer(host, id, 'handled', { origin: 'https://evil.example' })));
  // Pins: an answer from a window other than the parent is ignored.
  it('a wrong source', () => untrusted((host, id) => answer(host, id, 'handled', { source: { postMessage() {} } })));
  // Pins: a script-dispatched (untrusted) answer is ignored even with the parent's source and origin.
  it('an untrusted event', () => untrusted((host, id) => answer(host, id, 'handled', { trusted: false })));
  // Pins: a result outside handled/declined is ignored, not read as either.
  it('a malformed result', () => untrusted((host, id) => answer(host, id, 'yes')));
});

describe('a page that does not declare (dispatch exactly as without a host)', () => {
  async function plain(setup: () => HostStub | null) {
    const calls = routeFetch({ 'POST /api/links/query': () => ({ json: { target: TARGET, label: LABEL, asked: 0, handlers: [] } }) });
    const host = setup();
    stop = startEmbedLinkHost();
    expect(hasLinkHost()).toBe(false);
    await dispatchLink(intent(), { follow: vi.fn() });
    expect(urls(calls)).toEqual(['/api/links/query']);
    expect(host?.of('linkOpen') ?? []).toEqual([]);
  }

  // Pins: a framed focus page without hostOpens leaves the slot empty: no resolve, no linkOpen.
  it('no hostOpens', () => plain(() => frameAs('?focus=root-1')));
  // Pins: an unknown kind token declares nothing.
  it('hostOpens=bogus', () => plain(() => frameAs('?focus=root-1&hostOpens=bogus')));
  // Pins: an unframed page ignores hostOpens.
  it('unframed', () => plain(() => {
    history.replaceState(null, '', '/?focus=root-1&hostOpens=file');
    readPageFocus();
    readPageEmbed();
    syncRoute();
    return null;
  }));
  // Pins: a framed page in neither mode ignores hostOpens.
  it('framed in neither mode', () => plain(() => frameAs('?hostOpens=file')));
});

describe('the slot follows the page\'s mode', () => {
  // Pins: a framed page in neither mode fills the slot once the server names a focus, and empties it when the focus ends.
  it('fills on a server focus, empties when it ends', () => {
    frame('?hostOpens=file');
    expect(hasLinkHost()).toBe(false);
    setFocus({ sessionId: 'root-1' });
    expect(hasLinkHost()).toBe(true);
    setFocus(null);
    expect(hasLinkHost()).toBe(false);
  });

  // Pins: the stop empties the slot.
  it('stop empties the slot', () => {
    frame('?focus=root-1&hostOpens=file');
    expect(hasLinkHost()).toBe(true);
    stop();
    stop = () => {};
    expect(hasLinkHost()).toBe(false);
  });
});
