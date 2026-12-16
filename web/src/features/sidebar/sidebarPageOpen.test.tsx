// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A5: activating any session row of the sidebar page hands it to the host as `openSession {sessionId, rootSessionId}`
// and does nothing here — no selection, no subscribe, no resume POST, no hash change. One test per row kind, each asserting
// the exact root; plus a failed root lookup (one toast, nothing sent), hand-off ordering, and a notification click.
import '@/test/browserHash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { send } from '@shared/ws';
import { setFocus } from '@shared/focus';
import { appStore } from '@/state/app';
import { handleNotificationClick } from '@/app/controller';
import { toast } from '@/ui/feedback';
import { conductor, conductorOpenOf, openOf, sectionLeadFleet, stripEntryOf, type Fleet } from '@/test/sidebarFleet';
import { held } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { endPage, mountPage, type Page } from './test/sidebarPage';

afterEach(endPage);

const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); await settle(); };
const opened = (page: Page) => page.host.of('openSession').map((m) => ({ sessionId: m.sessionId, rootSessionId: m.rootSessionId }));
/** Nothing happened in this page: no selection, no subscribe, no POST /api/instances, no hash. */
function expectNoLocalEffect(page: Page) {
  expect(appStore.get().activeId, 'nothing selected').toBeNull();
  expect(appStore.get().ended, 'no ended pane').toBeNull();
  expect(send).not.toHaveBeenCalledWith('subscribe', expect.anything());
  expect(page.calls.filter((c) => c.method === 'POST' && c.url === '/api/instances'), 'no resume').toEqual([]);
  expect(location.hash).toBe('');
}
const spawner = (sid: string, body: unknown) => ({ [`GET /api/sessions/${sid}/spawner`]: () => ({ json: body }) });
const spawnerCalls = (page: Page) => page.calls.filter((c) => c.url.endsWith('/spawner')).map((c) => c.url);

/** The section-lead fleet plus an inactive conductor with a dead instance (D), one with a disk row only (X) and one awaiting an answer (N). */
function fleetWithExtras(): Fleet {
  const f = sectionLeadFleet();
  f.instances.push(
    conductor('D', { status: 'exited', title: 'Dead conductor' }),
    conductor('N', { title: 'Needs you', awaitingUser: 'question', awaitingUserSource: 'tool' }),
  );
  f.conductSessions.push(
    { sessionId: 'D', firstPrompt: 'dead conductor', lastActivity: 20 },
    { sessionId: 'X', firstPrompt: 'disk-only conductor', lastActivity: 10 },
  );
  return f;
}
const open = (search = '?view=sidebar', over: Parameters<typeof mountPage>[1] = {}) => mountPage(search, { f: fleetWithExtras(), ...over });

describe('a conductors-lens row (A5)', () => {
  it('a live top-level conductor opens as its own root', async () => {
    const page = await open();
    await click(conductorOpenOf('L'));
    expect(opened(page)).toEqual([{ sessionId: 'L', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a section lead opens with its conductor as the root', async () => {
    const page = await open('?view=sidebar', { ui: { expandedConductors: ['L'] } });
    await click(conductorOpenOf('SL'));
    expect(opened(page)).toEqual([{ sessionId: 'SL', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a worker opens with its conductor as the root', async () => {
    const page = await open('?view=sidebar', { ui: { expandedConductors: ['L'] } });
    await click(openOf('LW'));
    expect(opened(page)).toEqual([{ sessionId: 'LW', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a worker of a section lead reports the top-level conductor, not the section lead', async () => {
    const page = await open('?view=sidebar', { ui: { expandedConductors: ['L', 'SL'] } });
    await click(openOf('SW'));
    expect(opened(page)).toEqual([{ sessionId: 'SW', rootSessionId: 'L' }]);
  });

  it('an inactive conductor with a dead listed instance opens as its own root', async () => {
    const page = await open('?view=sidebar', { ui: { openInactive: ['other'] } });
    await click(conductorOpenOf('D'));
    expect(opened(page)).toEqual([{ sessionId: 'D', rootSessionId: 'D' }]);
    expectNoLocalEffect(page);
  });

  it('an inactive disk-only conductor opens as its own root, resuming nothing', async () => {
    const page = await open('?view=sidebar', { ui: { openInactive: ['other'] }, routes: spawner('X', { conducted: false, parentSessionId: null, rootSessionId: null }) });
    await click(conductorOpenOf('X'));
    expect(opened(page)).toEqual([{ sessionId: 'X', rootSessionId: 'X' }]);
    expect(spawnerCalls(page)).toEqual(['/api/sessions/X/spawner']);
    expectNoLocalEffect(page);
  });
});

describe('the Strip (A5)', () => {
  it('an entry opens its session', async () => {
    const page = await open();
    await click(stripEntryOf('N'));
    expect(opened(page)).toEqual([{ sessionId: 'N', rootSessionId: 'N' }]);
    expectNoLocalEffect(page);
  });
});

describe('a projects-lens row (A5)', () => {
  const disk = [{ sessionId: 'DW', firstPrompt: 'disk worker', lastActivity: 1, conducted: true }];
  const diskRoute = { 'GET /api/projects/alpha/sessions': () => ({ json: disk }) };

  it('a non-conducted project session opens as its own root', async () => {
    const page = await open('?view=sidebar', { lens: 'projects' });
    await click(openOf('HS'));
    expect(opened(page)).toEqual([{ sessionId: 'HS', rootSessionId: 'HS' }]);
    expectNoLocalEffect(page);
  });

  it('a live conducted worker opens with its conductor as the root', async () => {
    const page = await open('?view=sidebar', { lens: 'projects' });
    await click(openOf('LW'));
    expect(opened(page)).toEqual([{ sessionId: 'LW', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a disk-only conducted row takes its root from the server', async () => {
    const page = await open('?view=sidebar', { lens: 'projects', routes: { ...diskRoute, ...spawner('DW', { conducted: true, parentSessionId: 'L', rootSessionId: 'L' }) } });
    await click(openOf('DW'));
    expect(opened(page)).toEqual([{ sessionId: 'DW', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a broken lineage reports the session itself', async () => {
    const page = await open('?view=sidebar', { lens: 'projects', routes: { ...diskRoute, ...spawner('DW', { conducted: true, parentSessionId: 'gone', rootSessionId: null }) } });
    await click(openOf('DW'));
    expect(opened(page)).toEqual([{ sessionId: 'DW', rootSessionId: 'DW' }]);
  });

  it('a failed root lookup toasts once and sends nothing', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '' as never);
    const page = await open('?view=sidebar', { lens: 'projects', routes: { ...diskRoute, 'GET /api/sessions/DW/spawner': () => ({ status: 500, json: { error: 'boom' } }) } });
    await click(openOf('DW'));
    expect(opened(page)).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expectNoLocalEffect(page);
  });
});

describe('hand-off ordering and notifications (A5)', () => {
  it('a slow lookup overtaken by a later click posts only the later one', async () => {
    const slow = held<{ json: unknown }>();
    const page = await open('?view=sidebar', {
      lens: 'projects',
      routes: {
        'GET /api/projects/alpha/sessions': () => ({ json: [{ sessionId: 'DW', firstPrompt: 'disk worker', lastActivity: 1, conducted: true }] }),
        'GET /api/sessions/DW/spawner': () => slow.answer,
      },
    });
    await click(openOf('DW'));
    await click(openOf('HS'));
    slow.release({ json: { conducted: true, parentSessionId: 'L', rootSessionId: 'L' } });
    await settle();
    expect(opened(page)).toEqual([{ sessionId: 'HS', rootSessionId: 'HS' }]);
  });

  it('a lookup that resolves after the page became a focus page posts nothing (C3)', async () => {
    const slow = held<{ json: unknown }>();
    const page = await open('?view=sidebar', {
      lens: 'projects',
      routes: {
        'GET /api/projects/alpha/sessions': () => ({ json: [{ sessionId: 'DW', firstPrompt: 'disk worker', lastActivity: 1, conducted: true }] }),
        'GET /api/sessions/DW/spawner': () => slow.answer,
      },
    });
    await click(openOf('DW'));
    await act(async () => { setFocus({ sessionId: 'L' }); });
    slow.release({ json: { conducted: true, parentSessionId: 'L', rootSessionId: 'L' } });
    await settle();
    expect(page.host.posted).toEqual([]);
  });

  it('a notification click on a live session hands it over', async () => {
    const page = await open();
    await act(async () => { await handleNotificationClick({ instanceId: 'i-LW' }); });
    expect(opened(page)).toEqual([{ sessionId: 'LW', rootSessionId: 'L' }]);
    expectNoLocalEffect(page);
  });

  it('a notification click on a session with no live instance hands it over too', async () => {
    const page = await open('?view=sidebar', { routes: spawner('X', { conducted: false, parentSessionId: null, rootSessionId: null }) });
    await act(async () => { await handleNotificationClick({ sessionId: 'X' }); });
    await settle();
    expect(opened(page)).toEqual([{ sessionId: 'X', rootSessionId: 'X' }]);
    expectNoLocalEffect(page);
  });

  it('control: unframed, the same click selects the session here and posts nothing', async () => {
    const page = await open('?view=sidebar', { framed: false });
    await click(conductorOpenOf('L'));
    expect(appStore.get().activeId).toBe('i-L');
    expect(page.host.posted).toEqual([]);
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy();
  });
});
