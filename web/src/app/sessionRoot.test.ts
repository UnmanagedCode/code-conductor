// Pins the root resolver behind `openSession`/`sessionShown`: a listed instance answers for itself; a dead conducted one,
// a pristine-less unknown one and a disk-only one ask the server's recorded lineage; a broken lineage is its own root;
// a failed read rejects (the caller decides what to tell the user).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStore } from '@/state/app';
import { routeFetch } from '@/test/routeFetch';
import { resolveRootSessionId } from './sessionRoot';

const inst = (o: Record<string, unknown>): any => ({ id: `i-${o.sessionId}`, project: 'p', status: 'idle', mode: 'plan', ...o });
const seed = (instances: any[], pristine: any = null) => appStore.set({ instances, pristine });

beforeEach(() => seed([]));
afterEach(() => vi.unstubAllGlobals());

describe('resolveRootSessionId', () => {
  it('a listed top-level session is its own root, with no read', async () => {
    const calls = routeFetch({});
    seed([inst({ sessionId: 'top', conducted: false })]);
    expect(await resolveRootSessionId('top')).toBe('top');
    expect(calls).toEqual([]);
  });

  it('a listed conducted session reports its recorded root, with no read', async () => {
    const calls = routeFetch({});
    seed([inst({ sessionId: 'w', conducted: true, rootSessionId: 'cond' })]);
    expect(await resolveRootSessionId('w')).toBe('cond');
    expect(calls).toEqual([]);
  });

  it('the pristine slot answers for its own session', async () => {
    const calls = routeFetch({});
    seed([], inst({ sessionId: 'fresh', conducted: false, pristine: true }));
    expect(await resolveRootSessionId('fresh')).toBe('fresh');
    expect(calls).toEqual([]);
  });

  it('a dead conducted instance (no root reported) asks the server', async () => {
    const calls = routeFetch({ 'GET /api/sessions/w/spawner': () => ({ json: { conducted: true, parentSessionId: 'mid', rootSessionId: 'cond' } }) });
    seed([inst({ sessionId: 'w', conducted: true, rootSessionId: null, status: 'exited' })]);
    expect(await resolveRootSessionId('w')).toBe('cond');
    expect(calls.map((c) => c.url)).toEqual(['/api/sessions/w/spawner']);
  });

  it('an unlisted session asks the server, and a non-conducted one is its own root', async () => {
    routeFetch({
      'GET /api/sessions/a/spawner': () => ({ json: { conducted: false, parentSessionId: null, rootSessionId: null } }),
      'GET /api/sessions/b/spawner': () => ({ json: { conducted: true, parentSessionId: 'mid', rootSessionId: 'cond' } }),
    });
    expect(await resolveRootSessionId('a')).toBe('a');
    expect(await resolveRootSessionId('b')).toBe('cond');
  });

  it('a broken lineage (conducted, no root) and a null body are the session itself', async () => {
    routeFetch({
      'GET /api/sessions/a/spawner': () => ({ json: { conducted: true, parentSessionId: 'gone', rootSessionId: null } }),
      'GET /api/sessions/b/spawner': () => ({ json: null }),
    });
    expect(await resolveRootSessionId('a')).toBe('a');
    expect(await resolveRootSessionId('b')).toBe('b');
  });

  it('a failed read rejects', async () => {
    routeFetch({ 'GET /api/sessions/a/spawner': () => ({ status: 500, json: { error: 'boom' } }) });
    await expect(resolveRootSessionId('a')).rejects.toThrow('boom');
  });
});
