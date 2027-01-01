// What starting the servers feature wires on each kind of page: the name its notifications carry, and what a clicked
// notification brings into view.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { setFocus } from '@shared/focus';
import { routeFetch } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { frameAs, unframe } from '@/test/embedHost';
import { handleNotificationClick } from '@/app/controller';
import { ccPageStore } from '@/state/ccPage';
import { startServers } from './index';
import { placeOf, selectServer, selectedStore, startServerPlaces } from './places';
import { startServerPage } from './serverPage';
import { serversStore } from './store';
import { A, row, setServers } from './test/servers';

let stops: (() => void)[] = [];
beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  routeFetch({ 'GET /api/servers': () => ({ json: { servers: serversStore.get().servers } }) });
});
afterEach(() => {
  act(() => { for (const f of stops) f(); });
  stops = [];
  unframe();
  serversStore.set({ servers: [], loaded: false });
  ccPageStore.set({ shown: true, name: null });
  sessionStorage.clear();
});
const click = async (data: object) => { await act(() => handleNotificationClick(data)); await settle(); };

describe('on the page that shows the ccs', () => {
  beforeEach(async () => { stops = [startServerPlaces(), startServers()]; await settle(); });

  it('name: this cc is named while its list holds a server, and has no name without one', () => {
    expect(ccPageStore.get().name).toBeNull();
    setServers(row(A));
    expect(ccPageStore.get().name).toBe('Main');
    setServers();
    expect(ccPageStore.get().name).toBeNull();
  });

  it('a click on its own notification brings the portal into view', async () => {
    setServers(row(A));
    act(() => selectServer(A));
    await click({ instanceId: 'i1' });
    expect(selectedStore.get().id).toBeNull();
  });

  it('focused later: once this cc turns out to hold one session, a click passed on for a server shows none', async () => {
    setServers(row(A));
    act(() => setFocus({ sessionId: 'root-1' }));
    await click({ server: A, sessionId: 's9' });
    await click({ server: A });
    expect([selectedStore.get().id, location.hash]).toEqual([null, '']);
  });

  it('a click passed on for a server shows that server at the session, and one not on the list changes nothing', async () => {
    setServers(row(A));
    await click({ server: 's_00000000', sessionId: 's9' });
    expect(selectedStore.get().id).toBeNull();
    await click({ server: A, instanceId: 'i1', sessionId: 's9' });
    expect([selectedStore.get().id, placeOf(A).hash]).toEqual([A, '#session=s9']);
  });
});

it.each([['', null], [', also once its cc named a focus', { sessionId: 'root-1' }]])('on a server page a click asks the host to show it, and its own list never names it%s', async (_name, focus) => {
  const host = frameAs('?view=server');
  stops = [startServerPage(), startServers()];
  act(() => setFocus(focus));
  setServers(row(A));
  expect(ccPageStore.get().name).toBeNull();
  await click({ instanceId: 'i1' });
  expect(host.posted.map((p) => p.msg.type)).toEqual(['serverReady', 'serverShow']);
});

it('an embedded sidebar page reads no list', async () => {
  frameAs('?view=sidebar');
  stops = [startServers()];
  await settle();
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});
