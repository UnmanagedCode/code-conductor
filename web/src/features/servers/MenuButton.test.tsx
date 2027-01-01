// The phone menu's button and the bar inside that menu, on the portal and on a server page.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setUiMode } from '@shared/viewOnly';
import { frameAs, unframe } from '@/test/embedHost';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { appStore } from '@/state/app';
import { closeSidebarOnRestore, uiStore } from '@/app/ui';
import { MenuButton } from '@/components/MenuButton';
import { MenuBar } from './MenuBar';
import { ServerShell } from './ServerShell';
import { selectServer, selectedStore, startServerPlaces } from './places';
import { startServerPage } from './serverPage';
import { serversStore } from './store';
import { A, B, OWN, row, setServers } from './test/servers';

const waiting = (id: string) => ({ id, project: 'p', sessionId: `s-${id}`, status: 'idle', mode: 'x', attention: 'asking', awaitingUser: 'question' }) as any;
const show = () => render(<TooltipProvider><ServerShell><MenuButton /><MenuBar /></ServerShell></TooltipProvider>);
const button = () => screen.getByRole('button', { name: /^Open sidebar/ });
const bar = () => screen.queryByRole('navigation', { name: 'Servers' });
let stop = () => {};

beforeEach(() => { sessionStorage.clear(); history.replaceState(null, '', '/'); });
afterEach(() => {
  act(() => stop()); stop = () => {};
  unframe();
  setUiMode('full');
  serversStore.set({ servers: [], loaded: false });
  appStore.set({ instances: [] });
  uiStore.set({ sidebarOpen: false, sidebarInstant: false });
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('on a phone', () => {
  beforeEach(() => { stubMediaFeatures({ width: 390 }); stop = startServerPlaces(); });

  it('without servers it is the plain button, whatever waits in this cc, and the menu holds no bar', () => {
    appStore.set({ instances: [waiting('i1')] });
    show();
    expect(button().getAttribute('aria-label')).toBe('Open sidebar');
    expect(button().textContent).toBe('');
    expect(bar()).toBeNull();
  });

  it('total: it counts what waits across every cc, an unknown count as none', () => {
    appStore.set({ instances: [waiting('i1')] });
    show();
    setServers(row(A, { waiting: 2 }), row(B, { waiting: null, state: 'unreachable' }));
    expect(button().getAttribute('aria-label')).toBe('Open sidebar, 3 waiting on you');
    expect(button().textContent).toBe('3');
  });

  it('nothing waiting: the plain name, no number', () => {
    show();
    setServers(row(A));
    expect(button().getAttribute('aria-label')).toBe('Open sidebar');
    expect(button().textContent).toBe('');
  });

  it('it opens the menu with its slide; picking the portal in the bar leaves the portal\'s menu open in place', () => {
    show();
    setServers(row(A, { name: 'Lab' }));
    fireEvent.click(button());
    expect(uiStore.get()).toMatchObject({ sidebarOpen: true, sidebarInstant: false });
    act(() => selectServer(A));
    expect(uiStore.get().sidebarOpen).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: OWN }));
    expect(uiStore.get()).toMatchObject({ sidebarOpen: true, sidebarInstant: true });
    expect(selectedStore.get().id).toBeNull();
  });

  // Invariant: only a real switch marks the open menu as one a switch opened, so it closes as the menu button's does.
  it('picking the cc already shown leaves the open menu as the menu button opened it', () => {
    show();
    setServers(row(A, { name: 'Lab', state: 'unreachable' }));
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('button', { name: OWN }));
    expect(uiStore.get()).toMatchObject({ sidebarOpen: true, sidebarInstant: false });
    closeSidebarOnRestore();
    expect(uiStore.get().sidebarOpen, 'a session that opens by itself, as on Back, closes it').toBe(false);
  });
});

it('on a wide screen the bar stands beside the page, so the button is plain and the menu holds none', () => {
  stubMediaFeatures({ width: 1280 });
  stop = startServerPlaces();
  show();
  setServers(row(A, { waiting: 2 }));
  expect(button().getAttribute('aria-label')).toBe('Open sidebar');
  expect(bar()).toBeNull();
});

describe('on a server page', () => {
  const BAR = {
    selected: A, canManage: true, mainWaiting: 1,
    servers: [{ id: A, name: 'Lab', letters: 'La', color: 'teal', state: 'ok', waiting: 1 }, { id: B, name: 'Pi', letters: 'Pi', color: 'pink', state: 'ok', waiting: 2 }],
  };
  const view = (bar: unknown, portal: string | undefined = 'Desk') => ({ cc: 1, type: 'serverView', shown: true, name: 'Lab', portal, menu: false, bar });

  it('its own servers never make a bar: only the host\'s bar is drawn, with the host\'s counts', () => {
    stubMediaFeatures({ width: 390 });
    const host = frameAs('?view=server');
    stop = startServerPage();
    show();
    setServers(row(B, { name: 'Mine', waiting: 9 }));
    expect([bar(), button().getAttribute('aria-label')]).toEqual([null, 'Open sidebar']);
    host.deliver(view(BAR));
    expect(button().getAttribute('aria-label')).toBe('Open sidebar, 4 waiting on you');
    expect(screen.queryByRole('button', { name: /Mine/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Lab, 1 waiting' }).getAttribute('aria-current')).toBe('true');
  });

  it('the house goes by the name the host sent, not this cc\'s own, and by the host\'s address when it sent none', () => {
    stubMediaFeatures({ width: 390 });
    const host = frameAs('?view=server');
    stop = startServerPage();
    show();
    setServers();
    const house = () => screen.getByRole('navigation', { name: 'Servers' }).querySelector('button')!.getAttribute('aria-label');
    host.deliver(view(BAR));
    expect(house()).toBe('Desk, 1 waiting');
    host.deliver(view(BAR, 'Attic'));
    expect(house()).toBe('Attic, 1 waiting');
    const { portal: _, ...older } = view(BAR);
    host.deliver(older);
    expect(house()).toBe(`${location.host}, 1 waiting`);
  });

  it.each([['full', true], ['view', true], ['full', false], ['view', false]] as const)('+ follows the portal, which it leads to: this cc %s, the portal able to manage servers: %s', (mode, canManage) => {
    stubMediaFeatures({ width: 390 });
    const host = frameAs('?view=server');
    stop = startServerPage();
    setUiMode(mode);
    show();
    host.deliver(view({ ...BAR, canManage }));
    expect(screen.queryByRole('button', { name: 'Manage servers' }) !== null).toBe(canManage);
  });

  it('it asks the host: another icon, the portal and + are messages; its own icon is none', () => {
    stubMediaFeatures({ width: 390 });
    const host = frameAs('?view=server');
    stop = startServerPage();
    show();
    host.deliver(view(BAR));
    for (const name of [/^Lab/, /^Pi/, /^Desk/, 'Manage servers']) fireEvent.click(screen.getByRole('button', { name }));
    expect(host.posted.map((p) => p.msg)).toEqual([
      { cc: 1, type: 'serverSelect', server: B }, { cc: 1, type: 'serverSelect', server: null }, { cc: 1, type: 'serverManage' },
    ]);
  });
});
