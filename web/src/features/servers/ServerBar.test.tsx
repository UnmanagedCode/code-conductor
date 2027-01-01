// The bar of ccs: what each icon is called, which one is current, and what the page behind a shown server still hears.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { setUiMode } from '@shared/viewOnly';
import { TooltipProvider } from '@/components/ui/tooltip';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { appStore } from '@/state/app';
import { setPageEmbed } from '@/state/embed';
import { setFocus } from '@shared/focus';
import { ServerColumn } from './MenuBar';
import { selectServer, selectedStore, startServerPlaces } from './places';
import { ServerFrames } from './ServerFrames';
import { serversStore } from './store';
import { A, B, OWN, renameOwn, row, setServers } from './test/servers';

vi.mock('@/features/views/api', () => ({ openSettings: vi.fn() }));
import { openSettings } from '@/features/views/api';

let stop = () => {};
const show = () => render(<TooltipProvider><ServerColumn /><ServerFrames /></TooltipProvider>);
const bar = () => screen.queryByRole('navigation', { name: 'Servers' });
const names = () => within(bar()!).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
const current = () => within(bar()!).getAllByRole('button').filter((b) => b.getAttribute('aria-current') === 'true').map((b) => b.getAttribute('aria-label'));
const waiting = (id: string) => ({ id, project: 'p', sessionId: `s-${id}`, status: 'idle', mode: 'x', attention: 'asking', awaitingUser: 'question' }) as any;

beforeEach(() => {
  stubMediaFeatures({ width: 1280 });
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  stop = startServerPlaces();
});
afterEach(() => {
  act(() => stop());
  setUiMode('full');
  setPageEmbed(null, false, []);
  setFocus(null);
  serversStore.set({ servers: [], loaded: false });
  appStore.set({ instances: [] });
  vi.mocked(openSettings).mockClear();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('the bar', () => {
  it('no servers, no bar: it comes with the first server and goes with the last', () => {
    show();
    expect(bar()).toBeNull();
    setServers(row(A));
    expect(bar()).not.toBeNull();
    setServers();
    expect(bar()).toBeNull();
  });

  it('names: the cc, what waits on the user in it, and its state when it is not simply up', () => {
    appStore.set({ instances: [waiting('i1')] });
    show();
    setServers(
      row(A, { name: 'Workstation', waiting: 2 }),
      row(B, { name: 'Cloud node', state: 'unreachable', waiting: null }),
      row('s_cccccccc', { name: 'Old', state: 'outdated', waiting: null }),
      row('s_dddddddd', { name: 'New', state: 'checking', waiting: null }),
      row('s_eeeeeeee', { name: 'Loop', state: 'self', waiting: null }),
    );
    expect(names()).toEqual([`${OWN}, 1 waiting`, 'Workstation, 2 waiting', 'Cloud node, offline', 'Old, too old', 'New, connecting', `Loop, leads back to ${OWN}`, 'Manage servers']);
  });

  it('the house goes by this cc\'s own name, and follows a change of it', () => {
    show();
    setServers(row(A, { name: 'Lab' }));
    expect(names()[0]).toBe(OWN);
    renameOwn('Desk');
    expect(names()[0]).toBe('Desk');
  });

  it('current: exactly the cc shown is marked, and a click shows another', () => {
    show();
    setServers(row(A, { name: 'Lab' }), row(B, { name: 'Pi' }));
    expect(current()).toEqual([OWN]);
    fireEvent.click(screen.getByRole('button', { name: 'Pi' }));
    expect([current(), selectedStore.get().id]).toEqual([['Pi'], B]);
    fireEvent.click(screen.getByRole('button', { name: OWN }));
    expect(current()).toEqual([OWN]);
  });

  it('+ shows the portal and opens its servers page', () => {
    show();
    setServers(row(A));
    act(() => selectServer(A));
    fireEvent.click(screen.getByRole('button', { name: 'Manage servers' }));
    expect(selectedStore.get().id).toBeNull();
    expect(openSettings).toHaveBeenCalledExactlyOnceWith('servers');
  });

  it.each(['view', 'interact'] as const)('read-only (%s): the ccs can be switched, but there is no way to manage them', (mode) => {
    setUiMode(mode);
    show();
    setServers(row(A, { name: 'Lab' }));
    expect(names()).toEqual([OWN, 'Lab']);
  });

  it.each([
    ['a server page', () => setPageEmbed(null, true, [], true)],
    ['a focus page', () => setFocus({ sessionId: 's1' })],
  ])('never beside %s', (_name, become) => {
    show();
    setServers(row(A));
    act(become);
    expect(bar()).toBeNull();
  });
});

describe('the portal while a server is shown', () => {
  it('its page-wide keys do nothing, and work again when it shows', () => {
    const onKey = vi.fn();
    const ac = new AbortController();
    window.addEventListener('keydown', onKey, { signal: ac.signal });
    show();
    setServers(row(A));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onKey).toHaveBeenCalledTimes(1);
    act(() => selectServer(A));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onKey).toHaveBeenCalledTimes(1);
    act(() => selectServer(null));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onKey).toHaveBeenCalledTimes(2);
    ac.abort();
  });
});
