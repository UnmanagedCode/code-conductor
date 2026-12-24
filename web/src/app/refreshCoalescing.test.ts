// The list refreshers (refreshProjects, refreshInstances) coalesce: one read in
// flight plus at most one trailing read, however many calls arrive. A call's
// promise resolves only after a read that STARTED AFTER that call has landed,
// so a change that lands while a read is in flight is never lost. A hint burst
// (the server fans out `projects`/`instances` on every status flip) therefore
// costs two reads, not one per hint.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { held, routeFetch, type RouteAnswer } from '@/test/routeFetch';
import { settle } from '@/test/settle';

vi.mock('@shared/ws', () => {
  const bus = new EventTarget();
  return { bus, connect: vi.fn(), send: vi.fn() };
});

type Held = ReturnType<typeof held<RouteAnswer>>;
let stop: (() => void) | null = null;

/** A fresh controller (the coalescer is module state); every GET of the list under test waits on its own deferred. */
async function boot() {
  stop?.();
  vi.resetModules();
  const ws = (await import('@shared/ws')) as unknown as { bus: EventTarget };
  const projectReads: Held[] = [];
  const instanceReads: Held[] = [];
  const calls = routeFetch({
    'GET /api/projects/.conduct/sessions': () => ({ json: [] }),
    'GET /api/projects': () => { const h = held<RouteAnswer>(); projectReads.push(h); return h.answer; },
    'GET /api/instances': () => { const h = held<RouteAnswer>(); instanceReads.push(h); return h.answer; },
  });
  const c = await import('./controller');
  const { appStore } = await import('@/state/app');
  c.startController();
  stop = c.stopController;
  const count = (url: string) => calls.filter((x) => x.method === 'GET' && x.url === url).length;
  const settled = (p: Promise<void>) => {
    const s = { done: false, error: null as unknown };
    p.then(() => { s.done = true; }, (e) => { s.done = true; s.error = e; });
    return s;
  };
  const signalsOf = (url: string) => calls.filter((x) => x.method === 'GET' && x.url === url).map((x) => x.signal);
  const signalOf = (url: string) => signalsOf(url)[0];
  return { c, appStore, bus: ws.bus, projectReads, instanceReads, count, settled, settle, signalOf, signalsOf };
}

afterEach(() => { stop?.(); stop = null; vi.useRealTimers(); vi.restoreAllMocks(); });

describe('coalesced list reads', () => {
  it('a burst of refreshes costs one read in flight and one trailing read, and every caller resolves after the trailing one', async () => {
    const b = await boot();
    const first = b.settled(b.c.refreshProjects());
    const rest = [b.c.refreshProjects(), b.c.refreshProjects(), b.c.refreshProjects()].map(b.settled);
    await b.settle();
    expect(b.count('/api/projects'), 'three more calls while A is in flight start no read').toBe(1);
    b.projectReads[0].release({ json: [] });
    await vi.waitFor(() => expect(b.count('/api/projects'), 'one trailing read for all three').toBe(2));
    await b.settle();
    expect(first.done).toBe(true);
    expect(rest.map((s) => s.done), 'the trailing callers wait for the trailing read').toEqual([false, false, false]);
    b.projectReads[1].release({ json: [] });
    await vi.waitFor(() => expect(rest.map((s) => s.done)).toEqual([true, true, true]));
    expect(b.count('/api/projects')).toBe(2);
  });

  it('a call made while a read is in flight resolves only after a read that started after the call, whose list the store then holds', async () => {
    const b = await boot();
    b.c.refreshProjects().catch(() => {});
    const second = b.settled(b.c.refreshProjects());
    await vi.waitFor(() => expect(b.projectReads).toHaveLength(1));
    b.projectReads[0].release({ json: [{ name: 'one' }] });
    await vi.waitFor(() => expect(b.appStore.get().projects.map((p: { name: string }) => p.name)).toEqual(['one']));
    await vi.waitFor(() => expect(b.projectReads).toHaveLength(2));
    await b.settle();
    expect(second.done, 'handed the in-flight read\'s promise, it would be done here').toBe(false);
    b.projectReads[1].release({ json: [{ name: 'two' }] });
    await vi.waitFor(() => expect(second.done).toBe(true));
    expect(b.appStore.get().projects.map((p: { name: string }) => p.name)).toEqual(['two']);
  });

  it('refreshProjects resolves only after a side read that started after the call too', async () => {
    // Invariant: a caller that changed a workspace finds the change in the store once its refresh resolves.
    const b = await boot();
    const sides: Held[] = [];
    routeFetch({
      'GET /api/projects/.conduct/sessions': () => ({ json: [] }),
      'GET /api/projects': () => ({ json: [] }),
      'GET /api/workspaces': () => { const h = held<RouteAnswer>(); sides.push(h); return h.answer; },
    });
    b.c.refreshProjects().catch(() => {});
    const second = b.settled(b.c.refreshProjects());
    await vi.waitFor(() => expect(sides).toHaveLength(1));
    sides[0].release({ json: [{ name: 'before' }] });
    await vi.waitFor(() => expect(sides).toHaveLength(2));
    await b.settle();
    expect(second.done).toBe(false);
    sides[1].release({ json: [{ name: 'after' }] });
    await vi.waitFor(() => expect(second.done).toBe(true));
    expect(b.appStore.get().workspaces).toEqual(['after']);
  });

  it('a burst of `instances` hints is one read in flight plus one trailing read', async () => {
    const b = await boot();
    for (let i = 0; i < 4; i++) b.bus.dispatchEvent(new CustomEvent('instances'));
    await b.settle();
    expect(b.count('/api/instances')).toBe(1);
    b.instanceReads[0].release({ json: [] });
    await vi.waitFor(() => expect(b.count('/api/instances')).toBe(2));
    b.instanceReads[1].release({ json: [] });
    await b.settle();
    expect(b.count('/api/instances')).toBe(2);
  });

  it('a failed in-flight read rejects its caller and the trailing read still runs for the next', async () => {
    const b = await boot();
    const first = b.settled(b.c.refreshInstances());
    const second = b.settled(b.c.refreshInstances());
    await vi.waitFor(() => expect(b.instanceReads).toHaveLength(1));
    b.instanceReads[0].release(new Error('boom'));
    await vi.waitFor(() => expect(first.error).toBeInstanceOf(Error));
    await vi.waitFor(() => expect(b.instanceReads, 'the trailing read starts after the failure').toHaveLength(2));
    b.instanceReads[1].release({ json: [{ id: 'i1', sessionId: 's1' }] });
    await vi.waitFor(() => expect(second.done).toBe(true));
    expect(second.error).toBeNull();
    expect(b.appStore.get().instances.map((i) => i.id)).toEqual(['i1']);
  });

  it('a failed trailing read rejects every caller waiting on it, and the next call starts a fresh read', async () => {
    const b = await boot();
    b.c.refreshInstances().catch(() => {});
    const waiting = [b.c.refreshInstances(), b.c.refreshInstances()].map(b.settled);
    await vi.waitFor(() => expect(b.instanceReads).toHaveLength(1));
    b.instanceReads[0].release({ json: [] });
    await vi.waitFor(() => expect(b.instanceReads).toHaveLength(2));
    b.instanceReads[1].release(new Error('boom'));
    await vi.waitFor(() => expect(waiting.map((s) => s.error instanceof Error)).toEqual([true, true]));
    const next = b.settled(b.c.refreshInstances());
    await vi.waitFor(() => expect(b.instanceReads, 'no read is left in flight to join').toHaveLength(3));
    b.instanceReads[2].release({ json: [{ id: 'i2', sessionId: 's2' }] });
    await vi.waitFor(() => expect(next.done).toBe(true));
    expect(b.appStore.get().instances.map((i) => i.id)).toEqual(['i2']);
  });
});

describe('a read that never settles', () => {
  it('retries on a fresh signal: the first attempt\'s is aborted, the retry\'s is a different one that is not', async () => {
    const b = await boot();
    vi.useFakeTimers();
    b.c.refreshInstances().catch(() => {});
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    const [first, retry] = b.signalsOf('/api/instances');
    expect(first?.aborted, 'the hung attempt is cancelled').toBe(true);
    expect(retry, 'the retry carries a signal').toBeDefined();
    expect(retry === first, 'not the aborted one').toBe(false);
    expect(retry?.aborted, 'a request on an aborted signal rejects at once, so the retry could never succeed').toBe(false);
  });

  it('is aborted at its timeout and retried once, and the retry\'s answer is applied for the same callers', async () => {
    const b = await boot();
    vi.useFakeTimers();
    const first = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(0);
    expect(b.instanceReads, 'fixture check: one read in flight').toHaveLength(1);
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    expect(b.signalOf('/api/instances')?.aborted, 'the hung request is cancelled').toBe(true);
    expect(b.instanceReads, 'the retry is requested').toHaveLength(2);
    expect(first.done, 'the caller keeps waiting on the retry').toBe(false);
    b.instanceReads[1].release({ json: [{ id: 'i1', sessionId: 's1' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.done).toBe(true);
    expect(first.error).toBeNull();
    expect(b.appStore.get().instances.map((i) => i.id)).toEqual(['i1']);
  });

  it('two consecutive timeouts reject the callers like a failed read, and the next call starts a fresh read', async () => {
    const b = await boot();
    vi.useFakeTimers();
    const first = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    expect(first.error, 'the second timeout is final').toBeInstanceOf(Error);
    expect(b.instanceReads, 'no third attempt').toHaveLength(2);
    b.bus.dispatchEvent(new CustomEvent('instances'));
    await vi.advanceTimersByTimeAsync(0);
    expect(b.instanceReads, 'no hung read is left to queue behind').toHaveLength(3);
    b.instanceReads[2].release({ json: [{ id: 'i2', sessionId: 's2' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(b.appStore.get().instances.map((i) => i.id)).toEqual(['i2']);
  });

  it('the retry is never a second concurrent read: a call arriving during it waits, then gets one trailing read', async () => {
    const b = await boot();
    vi.useFakeTimers();
    b.c.refreshInstances().catch(() => {});
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    expect(b.instanceReads, 'fixture check: the retry is in flight').toHaveLength(2);
    const joined = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(0);
    expect(b.instanceReads, 'the joining call starts no read beside the retry').toHaveLength(2);
    b.instanceReads[1].release({ json: [{ id: 'i1', sessionId: 's1' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(b.instanceReads, 'its trailing read starts once the retry has landed').toHaveLength(3);
    expect(joined.done).toBe(false);
    b.instanceReads[2].release({ json: [{ id: 'i1', sessionId: 's1' }, { id: 'i3', sessionId: 's3' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(joined.done).toBe(true);
    expect(b.appStore.get().instances.map((i) => i.id)).toEqual(['i1', 'i3']);
  });

  it('a failure that is not a timeout is not retried', async () => {
    const b = await boot();
    vi.useFakeTimers();
    const first = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(0);
    b.instanceReads[0].release(new Error('boom'));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.error).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS * 2);
    expect(b.instanceReads).toHaveLength(1);
  });

  it('applies nothing if the timed-out attempt answers late', async () => {
    const b = await boot();
    vi.useFakeTimers();
    const first = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(b.c.READ_TIMEOUT_MS);
    b.instanceReads[0].release({ json: [{ id: 'late', sessionId: 'sl' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(b.appStore.get().instances, 'the aborted attempt\'s answer is dropped').toEqual([]);
    expect(first.done, 'the caller still waits on the retry').toBe(false);
    b.instanceReads[1].release({ json: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.done).toBe(true);
  });

  it('leaves no timer running once a read has landed', async () => {
    const b = await boot();
    vi.useFakeTimers();
    const p = b.settled(b.c.refreshInstances());
    await vi.advanceTimersByTimeAsync(0);
    b.instanceReads[0].release({ json: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
