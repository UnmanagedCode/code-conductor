import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/controller', () => ({
  refreshProjects: vi.fn(async () => {}),
  refreshInstances: vi.fn(async () => {}),
  adoptInstance: vi.fn(),
  selectInstance: vi.fn(),
  send: vi.fn(),
}));
vi.mock('@/ui/feedback', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { startConducting } from './conduct';
import { adoptInstance, refreshProjects, selectInstance } from '@/app/controller';
import { toast } from '@/ui/feedback';
import { routeFetch } from '@/test/routeFetch';
import { newConductorSpawnBody } from '@shared/newConductor';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';

afterEach(() => {
  setTopicsDoc({ topics: [], members: {} });
  scopeStore.set({ scope: 'all' });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('Conduct', () => {
  it('Conduct POSTs only the conductor body (a pristine normal conductor in code mode, no effort or tier), adopts it and selects it', async () => {
    const calls = routeFetch({ 'POST /api/instances': () => ({ json: { id: 'i9', sessionId: 's9' } }) });
    await startConducting();
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/instances']);
    expect(writes[0].body).toEqual({ project: '.conduct', role: 'conductor', mode: 'bypassPermissions', pristine: true });
    expect(writes[0].body).toEqual(newConductorSpawnBody('code'));
    expect(adoptInstance).toHaveBeenCalledWith({ id: 'i9', sessionId: 's9' });
    expect(selectInstance).toHaveBeenCalledWith('i9', { userGesture: true, gesture: expect.any(Number) });
  });

  it('a refused create names its status in the toast, and adopts and selects nothing', async () => {
    routeFetch({ 'POST /api/instances': () => ({ status: 502, json: {} }) });
    await startConducting();
    expect(toast.error).toHaveBeenCalledWith('The conductor failed to start', 'HTTP 502');
    expect(adoptInstance).not.toHaveBeenCalled();
    expect(selectInstance).not.toHaveBeenCalled();
  });

  it('a refused background projects refresh is logged, not toasted, and the conductor stays selected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(refreshProjects).mockRejectedValueOnce(new Error('projects down'));
    routeFetch({ 'POST /api/instances': () => ({ json: { id: 'i9', sessionId: 's9' } }) });
    await startConducting();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith('refreshProjects after Conduct failed:', expect.objectContaining({ message: 'projects down' })));
    expect(toast.error).not.toHaveBeenCalled();
    expect(selectInstance).toHaveBeenCalledWith('i9', { userGesture: true, gesture: expect.any(Number) });
  });

  describe('under a topic scope', () => {
    const T = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
    const bodyFor = async (scope: string) => {
      setTopicsDoc({ topics: [T], members: {} });
      setScope(scope);
      const calls = routeFetch({ 'POST /api/instances': () => ({ json: { id: 'i9', sessionId: 's9' } }) });
      await startConducting();
      return calls.find((c) => c.method === 'POST')!.body;
    };

    it('Conduct files the new conductor under the active topic', async () => {
      // Invariant: a Conduct spawn under a topic scope names that topic in the spawn body, so the server files it in the same request.
      expect(await bodyFor(T.id)).toEqual(newConductorSpawnBody('code', T.id));
    });

    it('a topic passed by the caller wins over the active scope', async () => {
      // Invariant: an explicit topic is the one the spawn names, whatever the scope is.
      setTopicsDoc({ topics: [T], members: {} });
      setScope(T.id);
      const calls = routeFetch({ 'POST /api/instances': () => ({ json: { id: 'i9', sessionId: 's9' } }) });
      await startConducting('t_bbbb');
      expect(calls.find((c) => c.method === 'POST')!.body).toEqual(newConductorSpawnBody('code', 't_bbbb'));
    });

    it('on All or Other the body carries no topic', async () => {
      // Invariant: only a topic scope adds `topic`; All and Other spawn into Other with the unchanged body.
      expect(await bodyFor('all')).toEqual(newConductorSpawnBody('code'));
      expect(await bodyFor('other')).toEqual(newConductorSpawnBody('code'));
    });
  });
});
