// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A7: `activeSession` from the host highlights every row carrying that session id with the active-row style, opens its
// conductor (and section lead, and the Inactive group for an inactive conductor) and scrolls the row into view; a session
// listed later is highlighted once listed; `null` clears; and it selects nothing — activeId stays null, no viewed mark.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { send } from '@shared/ws';
import { appStore } from '@/state/app';
import { conductor, el, rowOf, sectionLeadFleet, stripEntryOf, worker, type Fleet } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { endPage, mountPage, type Page } from './test/sidebarPage';
import { sidebarStore } from './state';

const scrolled = vi.fn();
beforeEach(() => {
  scrolled.mockReset();
  // happy-dom has no layout and no scrollIntoView: record which element the page scrolls.
  (HTMLElement.prototype as any).scrollIntoView = function (this: HTMLElement) { scrolled(this); };
});
afterEach(() => { delete (HTMLElement.prototype as any).scrollIntoView; endPage(); });

const fleet = (): Fleet => {
  const f = sectionLeadFleet();
  f.instances.push(conductor('D', { status: 'exited', title: 'Dead conductor' }), conductor('N', { title: 'Needs you', awaitingUser: 'question', awaitingUserSource: 'tool' }));
  f.conductSessions.push({ sessionId: 'D', firstPrompt: 'dead conductor', lastActivity: 20 });
  return f;
};
const activeSession = async (page: Page, sessionId: string | null) => {
  page.host.deliver({ cc: 1, type: 'activeSession', sessionId });
  await act(async () => {});
  await settle();
};
const isActive = (sid: string) => rowOf(sid)?.getAttribute('data-active') === 'true';
const conductorActive = (sid: string) => document.querySelector(`[data-conductor="${sid}"] > [data-row]`)?.getAttribute('data-active') === 'true';

describe('activeSession (A7)', () => {
  it('highlights a worker, opens its conductor and scrolls its row into view', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    expect(el('[data-conductor="L"] [data-conductor-tree]'), 'precondition: the conductor is collapsed').toBeNull();
    await activeSession(page, 'LW');
    expect(isActive('LW')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toContain('L');
    expect(scrolled.mock.calls.map(([e]) => e)).toContain(rowOf('LW'));
  });

  it('opens a section lead\'s block for a worker it owns', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'SW');
    expect(isActive('SW')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toEqual(expect.arrayContaining(['L', 'SL']));
  });

  it('highlights a conductor row, and a Strip entry that carries the session', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'N');
    expect(conductorActive('N')).toBe(true);
    expect(stripEntryOf('N').getAttribute('data-active')).toBe('true');
    expect(conductorActive('L')).toBe(false);
  });

  it('opens the Inactive group for an inactive conductor', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    expect(sidebarStore.get().inactiveOpen).toBe(false);
    await activeSession(page, 'D');
    expect(sidebarStore.get().inactiveOpen).toBe(true);
    expect(conductorActive('D')).toBe(true);
  });

  it('highlights the row in the Projects lens too', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet(), lens: 'projects' });
    await activeSession(page, 'HS');
    expect(isActive('HS')).toBe(true);
  });

  it('a session listed later is highlighted and revealed once listed', async () => {
    const f = fleet();
    const late = worker('LATE', 'L', 'alpha');
    const page = await mountPage('?view=sidebar', { f });
    await activeSession(page, 'LATE');
    expect(rowOf('LATE'), 'not listed yet').toBeNull();
    await act(async () => { appStore.set({ instances: [...appStore.get().instances, { ...late, lastResponseAt: 1 }] }); });
    await settle();
    expect(isActive('LATE')).toBe(true);
    expect(sidebarStore.get().expandedConductors).toContain('L');
  });

  it('null clears the highlight', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'LW');
    expect(isActive('LW')).toBe(true);
    await activeSession(page, null);
    expect(document.querySelector('[data-active="true"]')).toBeNull();
  });

  it('selects nothing, subscribes to nothing and marks nothing viewed', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    await activeSession(page, 'LW');
    expect(appStore.get().activeId).toBeNull();
    expect(send).not.toHaveBeenCalledWith('subscribe', expect.anything());
    expect(page.calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(location.hash).toBe('');
  });

  it('ignores a message that is not the parent\'s', async () => {
    const page = await mountPage('?view=sidebar', { f: fleet() });
    page.host.deliver({ cc: 1, type: 'activeSession', sessionId: 'LW' }, { origin: 'https://evil.example' });
    await settle();
    expect(document.querySelector('[data-active="true"]')).toBeNull();
  });
});
