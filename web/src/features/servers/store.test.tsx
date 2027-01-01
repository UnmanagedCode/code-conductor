// The list of servers and what follows from a server leaving it. What this browser stored for a server holds unsent
// text, so only a removal the user confirmed deletes it.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { bus } from '@shared/ws';
import type { ServerRow } from '@shared/wireRows';
import { held, routeFetch, type RouteAnswer } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { removeServer } from './actions';
import { startServerFrames } from './frames';
import { placeOf, selectServer, selectedStore, serverMoved, startServerPlaces } from './places';
import { ServerFrames } from './ServerFrames';
import { refreshServers, serversStore, startServerList } from './store';
import { A, B, frameOf, row, standIn } from './test/servers';

const ids = () => serversStore.get().servers.map((s) => s.id);
const list = (...servers: ServerRow[]): RouteAnswer => ({ json: { servers } });
const DRAFT_A = `cc@/servers/${A}/:code-conductor:draft:s1`;
const DRAFT_B = `cc@/servers/${B}/:code-conductor:draft:s1`;
let stops: (() => void)[] = [];

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(() => {
  act(() => { for (const f of stops) f(); });
  stops = [];
  serversStore.set({ servers: [], loaded: false });
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  localStorage.clear(); sessionStorage.clear();
});

describe('reading the list', () => {
  it('reads at start and again on every (re)connection and every `servers` hint', async () => {
    const calls = routeFetch({ 'GET /api/servers': () => list(row(A)) });
    stops.push(startServerList());
    await settle();
    expect([calls.length, ids()]).toEqual([1, [A]]);
    act(() => { bus.dispatchEvent(new Event('open')); });
    act(() => { bus.dispatchEvent(new Event('servers')); });
    await settle();
    expect(calls).toHaveLength(3);
  });

  it('a late answer never overrides a newer one', async () => {
    const answers = [held(), held()];
    let n = 0;
    routeFetch({ 'GET /api/servers': () => answers[n++].answer });
    const first = refreshServers();
    const second = refreshServers();
    answers[1].release(list(row(A), row(B)));
    await act(() => second);
    answers[0].release(list(row(A)));
    await act(() => first);
    expect(ids()).toEqual([A, B]);
  });

  it('a failed read keeps the list it had', async () => {
    serversStore.set({ servers: [row(A)], loaded: true });
    routeFetch({ 'GET /api/servers': () => new Error('down') });
    await act(() => refreshServers());
    expect(ids()).toEqual([A]);
  });
});

/** A host page with A and B open, A shown at a session, and unsent text stored for both. */
async function openPage(routes: Parameters<typeof routeFetch>[0]) {
  const calls = routeFetch(routes);
  serversStore.set({ servers: [row(A), row(B)], loaded: true });
  stops = [startServerPlaces(), startServerFrames({ select() {}, manage() {} })];
  render(<ServerFrames />);
  for (const id of [B, A]) {
    act(() => selectServer(id));
    standIn(frameOf(id)).load();
  }
  act(() => serverMoved(A, '#session=a1', null, false));
  for (const s of [localStorage, sessionStorage]) { s.setItem(DRAFT_A, 'unsent A'); s.setItem(DRAFT_B, 'unsent B'); s.setItem('code-conductor:draft:s1', 'unsent the portal'); }
  return calls;
}
const snapshot = () => JSON.stringify([localStorage, sessionStorage].map((s) => Object.fromEntries(Array.from({ length: s.length }, (_, i) => [s.key(i)!, s.getItem(s.key(i)!)] as const).sort())));

describe('a server that leaves the list by itself', () => {
  it.each([['without it', () => list(row(B))], ['empty', () => list()]])(
    'deletes nothing: a list that comes back %s closes its page and shows the portal, with every stored entry and its place kept', async (_name, answer) => {
      await openPage({ 'GET /api/servers': answer });
      const before = snapshot();
      await act(() => refreshServers());
      expect([frameOf(A), selectedStore.get().id]).toEqual([null, null]);
      expect(snapshot()).toBe(before);
      expect(placeOf(A).hash).toBe('#session=a1');
    });
});

describe('a removal the user confirmed', () => {
  it('deletes that server\'s entries and place only, from both storages, after its page is gone: text the page saved while closing included', async () => {
    let listed = [row(A), row(B)];
    await openPage({ [`DELETE /api/servers/${A}`]: () => { listed = [row(B)]; return { json: { ok: true } }; }, 'GET /api/servers': () => list(...listed) });
    // A page saves its unsent text as its frame is taken out.
    const el = frameOf(A)!;
    const parent = el.parentNode!;
    const remove = parent.removeChild.bind(parent);
    const saved = vi.fn();
    parent.removeChild = ((n: Node) => { if (n === el) { saved(); localStorage.setItem(DRAFT_A, 'saved on the way out'); } return remove(n); }) as typeof parent.removeChild;
    await act(() => removeServer(A));
    expect(saved, 'fixture check').toHaveBeenCalledTimes(1);
    for (const s of [localStorage, sessionStorage]) {
      expect([s.getItem(DRAFT_A), s.getItem(DRAFT_B), s.getItem('code-conductor:draft:s1')]).toEqual([null, 'unsent B', 'unsent the portal']);
    }
    expect([placeOf(A).hash, ids(), selectedStore.get().id]).toEqual(['', [B], null]);
  });

  it('waits for the server: nothing closes or is deleted before the DELETE is answered', async () => {
    const answer = held();
    await openPage({ [`DELETE /api/servers/${A}`]: () => answer.answer, 'GET /api/servers': () => list(row(B)) });
    const before = snapshot();
    const done = removeServer(A);
    await settle();
    expect([snapshot() === before, ids(), frameOf(A) !== null]).toEqual([true, [A, B], true]);
    answer.release({ json: { ok: true } });
    await act(() => done);
    expect(localStorage.getItem(DRAFT_A)).toBeNull();
  });

  it.each([[404, 'SERVER_NOT_FOUND'], [500, 'BOOM']])('refused (%i %s): it throws and deletes nothing', async (status, code) => {
    await openPage({ [`DELETE /api/servers/${A}`]: () => ({ status, json: { error: 'no', code } }) });
    const before = snapshot();
    await expect(removeServer(A)).rejects.toThrow();
    expect([snapshot() === before, ids(), selectedStore.get().id]).toEqual([true, [A, B], A]);
  });

  it('an answer asked for before the removal, which still names the server, does not bring it back', async () => {
    const early = held();
    const late = held();
    let reads = 0;
    await openPage({ [`DELETE /api/servers/${A}`]: () => ({ json: { ok: true } }), 'GET /api/servers': () => (reads++ === 0 ? early.answer : late.answer) });
    const before = refreshServers();
    const done = removeServer(A);
    await settle();
    early.release(list(row(A), row(B)));
    await act(() => before);
    expect(ids()).toEqual([B]);
    late.release(list(row(B)));
    await act(() => done);
    expect(ids()).toEqual([B]);
  });
});
