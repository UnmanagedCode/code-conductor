// A conductor row's ⋮ (Conductor menu): which items each conductor state offers, what Move to topic and Park
// send, that no pick opens the conductor, and that view mode offers no menu.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { setUiMode } from '@shared/viewOnly';
import { CLOSE_TITLES } from '@shared/closeAction';
import { blockOf, conductor, conductorRowOf, sectionLead, seed } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { openConductorMenu, pickConductorMenuItem, rowMenuItemLabel, rowMenuLabels } from '@/test/rowMenu';
import { routeFetch } from '@/test/routeFetch';
import { scopeStore, setTopicsDoc } from '@/features/topics/store';
import { closeDialog, dialogStore } from '@/features/dialogs/api';
import type { TopicsDoc } from '@shared/wireRows';

const selectInstance = vi.fn();
vi.mock('@/app/controller', () => ({ selectInstance: (...a: unknown[]) => selectInstance(...a), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
const resumeSession = vi.fn();
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: (...a: unknown[]) => resumeSession(...a), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppsButton: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');
const { sidebarStore } = await import('./state');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const PERSIST = 'Make persistent';
const NEW_TOPIC = 'New topic…';
const renderSidebar = () => render(<TooltipProvider><AppSidebar /></TooltipProvider>);
const menuOf = (sid: string) => rowMenuLabels(conductorRowOf(sid), 'Conductor menu');

/** Routes the topics API: GET answers `doc`; every write is recorded. */
function serve(doc: TopicsDoc) {
  return routeFetch({ 'GET /api/topics': () => ({ json: doc }), 'PUT /api/topics/members/': () => ({ json: { member: null } }) });
}
/** Opens a conductor's Move to topic submenu and returns it. */
async function openMoveTo(sid: string) {
  const menu = await openConductorMenu(conductorRowOf(sid));
  const trigger = within(menu).getByRole('menuitem', { name: 'Move to topic' });
  await act(async () => { trigger.focus(); fireEvent.keyDown(trigger, { key: 'ArrowRight' }); });
  await settle();
  return screen.getByRole('menuitem', { name: NEW_TOPIC }).closest('[role="menu"]') as HTMLElement;
}
const itemLabels = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].map((i) => rowMenuItemLabel(i)?.trim());
const writes = (calls: ReturnType<typeof routeFetch>) => calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url, c.body]);

beforeEach(() => {
  localStorage.clear();
  selectInstance.mockReset();
  resumeSession.mockReset();
  sidebarStore.set({ expandedConductors: [], openInactive: ['other'], collapsedTopics: [], openParked: [] });
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  setTopicsDoc({ topics: [A, B], members: {} });
  closeDialog('topic');
  seed();
});
afterEach(() => { setUiMode('full'); vi.unstubAllGlobals(); });

describe('items per conductor state', () => {
  it('a live normal conductor offers Move to topic, Park and Make persistent, and no close', async () => {
    // Invariant: the menu folds the old inline ↑ under its condition (live and normal) beside Move to topic and Park.
    seed({ instances: [conductor('L')] });
    renderSidebar();
    await settle();
    expect(await menuOf('L')).toEqual(['Move to topic', 'Park', PERSIST]);
  });

  it('a live persistent conductor has no Make persistent', async () => {
    // Invariant: Make persistent needs a normal conductor.
    seed({ instances: [conductor('P', { persistent: true })] });
    renderSidebar();
    await settle();
    expect(await menuOf('P')).toEqual(['Move to topic', 'Park']);
  });

  it('an inactive conductor offers the archive and no Make persistent', async () => {
    // Invariant: the menu folds the old inline × under its condition (not live), as the CLOSE_TITLES item.
    seed({ conductSessions: [{ sessionId: 'D', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    expect(await menuOf('D')).toEqual(['Move to topic', 'Park', CLOSE_TITLES.archive]);
  });

  it('a parked conductor offers Unpark', async () => {
    // Invariant: Park toggles to Unpark for a parked conductor.
    setTopicsDoc({ topics: [A], members: { L: { topic: A.id, parked: true } } });
    sidebarStore.set({ openParked: [A.id] });
    seed({ instances: [conductor('L', { persistent: true })] });
    renderSidebar();
    await settle();
    expect(await menuOf('L')).toEqual(['Move to topic', 'Unpark']);
  });

  it('with no topics Move to topic offers only New topic…', async () => {
    // Invariant: Move to topic is offered without a topic too, and then holds New topic… and no radio item.
    setTopicsDoc({ topics: [], members: {} });
    serve({ topics: [], members: {} });
    seed({ instances: [conductor('L', { persistent: true })] });
    renderSidebar();
    await settle();
    expect(await menuOf('L')).toEqual(['Move to topic', 'Park']);
    const sub = await openMoveTo('L');
    expect(itemLabels(sub)).toEqual([NEW_TOPIC]);
    expect(screen.queryAllByRole('menuitemradio')).toEqual([]);
  });

  it('a nested section lead offers neither Move to topic nor Park', async () => {
    // Invariant: only a top-level conductor can be filed or parked; a section lead keeps only its persist item.
    seed({ instances: [conductor('A', { persistent: true }), sectionLead('S', 'A')] });
    sidebarStore.set({ expandedConductors: ['A'] });
    renderSidebar();
    await settle();
    const leadRow = blockOf('A').querySelector('[data-conductor="S"] > [data-row]') as HTMLElement;
    expect(await rowMenuLabels(leadRow, 'Conductor menu')).toEqual([PERSIST]);
  });
});

describe('what the items send', () => {
  it('Move to topic lists the topics then Other, checks the current one, and a pick PUTs the member\'s topic', async () => {
    // Invariant: the submenu is a radio group over the topics in order plus Other, checked at the conductor's scope; a pick sends {topic}.
    setTopicsDoc({ topics: [A, B], members: { L: { topic: A.id, parked: false } } });
    const calls = serve({ topics: [A, B], members: { L: { topic: A.id, parked: false } } });
    seed({ instances: [conductor('L', { persistent: true })] });
    renderSidebar();
    await settle();
    const menu = await openConductorMenu(conductorRowOf('L'));
    const sub = within(menu).getByRole('menuitem', { name: 'Move to topic' });
    await act(async () => { sub.focus(); fireEvent.keyDown(sub, { key: 'ArrowRight' }); });
    await settle();
    const radios = screen.getAllByRole('menuitemradio');
    expect(radios.map((r) => rowMenuItemLabel(r)?.trim())).toEqual(['Alpha', 'Beta', 'Other']);
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(itemLabels(radios[0].closest('[role="menu"]') as HTMLElement), 'New topic… comes last').toEqual(['Alpha', 'Beta', 'Other', NEW_TOPIC]);
    await act(async () => { fireEvent.click(radios[1]); });
    await settle();
    expect(writes(calls)).toEqual([['PUT', '/api/topics/members/L', { topic: B.id }]]);
    expect(selectInstance).not.toHaveBeenCalled();
  });

  it('Move to topic → Other PUTs a null topic', async () => {
    // Invariant: Other is no topic, sent as null.
    setTopicsDoc({ topics: [A], members: { L: { topic: A.id, parked: false } } });
    const calls = serve({ topics: [A], members: {} });
    seed({ instances: [conductor('L', { persistent: true })] });
    renderSidebar();
    await settle();
    const menu = await openConductorMenu(conductorRowOf('L'));
    const sub = within(menu).getByRole('menuitem', { name: 'Move to topic' });
    await act(async () => { sub.focus(); fireEvent.keyDown(sub, { key: 'ArrowRight' }); });
    await settle();
    await act(async () => { fireEvent.click(screen.getByRole('menuitemradio', { name: /Other/ })); });
    await settle();
    expect(writes(calls)).toEqual([['PUT', '/api/topics/members/L', { topic: null }]]);
  });

  it('New topic… opens the topic dialog for that conductor, writing nothing and opening nothing', async () => {
    // Invariant: the pick hands the conductor to the New topic dialog; it sends no request and selects no conductor.
    const calls = serve({ topics: [A, B], members: {} });
    seed({ instances: [conductor('L', { persistent: true })] });
    renderSidebar();
    await settle();
    await openMoveTo('L');
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: NEW_TOPIC })); });
    await settle();
    expect(dialogStore.get().topic).toEqual({ id: null, conductor: 'L' });
    expect(writes(calls)).toEqual([]);
    expect(selectInstance).not.toHaveBeenCalled();
  });

  it('Park sends parked: true and Unpark parked: false, and neither opens the conductor', async () => {
    // Invariant: Park and Unpark write the member's parked flag only; no pick selects or resumes the row.
    const calls = serve({ topics: [A, B], members: {} });
    seed({ instances: [conductor('L', { persistent: true })], conductSessions: [{ sessionId: 'D', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    await pickConductorMenuItem(conductorRowOf('L'), 'Park');
    act(() => setTopicsDoc({ topics: [A, B], members: { D: { topic: null, parked: true } } }));
    sidebarStore.set({ openParked: ['other'] });
    await settle();
    await pickConductorMenuItem(conductorRowOf('D'), 'Unpark');
    expect(writes(calls)).toEqual([
      ['PUT', '/api/topics/members/L', { parked: true }],
      ['PUT', '/api/topics/members/D', { parked: false }],
    ]);
    expect(selectInstance).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });
});

describe('view mode', () => {
  it('offers no Conductor menu', async () => {
    // Invariant: `--ui view` removes the conductor ⋮ from the DOM, as the session header's ⋮ is.
    setUiMode('view');
    seed({ instances: [conductor('L')], conductSessions: [{ sessionId: 'D', lastActivity: 1 }] });
    renderSidebar();
    await settle();
    for (const sid of ['L', 'D']) expect(within(conductorRowOf(sid)).queryByRole('button', { name: 'Conductor menu' }), sid).toBeNull();
  });
});
