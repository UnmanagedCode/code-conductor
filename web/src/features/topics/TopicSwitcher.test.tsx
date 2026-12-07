// The header's topic switcher: its face and the header title per scope, the waiting-elsewhere dot, the scope list
// (order, checked row, pick, New topic, keys) and view mode.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { setUiMode } from '@shared/viewOnly';
import { conductor, hand, proj, seed } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { dialogStore } from '@/features/dialogs/api';
import { scopeStore, setScope, setTopicsDoc } from './store';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</> }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('@/features/sidebar/AppSidebar');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const WAITING = { awaitingUser: 'question', awaitingUserSource: 'tool' };
const trigger = () => screen.getByRole('button', { name: 'Switch topic' });
const heading = () => document.querySelector('[data-sidebar] h1') as HTMLElement;
const subtitle = () => heading().nextElementSibling as HTMLElement;
const dot = () => trigger().querySelector('[data-topic-dot]');
const scopeRows = () => screen.getAllByRole('menuitemradio');
async function openSwitcher() {
  await act(async () => { fireEvent.click(trigger()); });
  await settle();
  return screen.getByRole('menu', { name: 'Topics' });
}
const renderSidebar = async () => { render(<TooltipProvider><AppSidebar /></TooltipProvider>); await settle(); };

beforeEach(() => {
  localStorage.clear();
  stubMediaFeatures({ hover: 'hover', pointer: 'fine', 'any-pointer': 'fine', width: 1024 });
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  dialogStore.set({ topic: null });
  // Alpha: one waiting conductor; Beta: one running; Other: a waiting hand session and a running conductor.
  seed({
    projects: [proj('p')],
    instances: [conductor('a', WAITING), conductor('b', { status: 'turn' }), conductor('o', { status: 'turn' }), hand('h', 'p', null, WAITING)],
  });
  setTopicsDoc({ topics: [A, B], members: { a: { topic: A.id, parked: false }, b: { topic: B.id, parked: false } } });
});
afterEach(() => { cleanup(); setUiMode('full'); vi.unstubAllGlobals(); });

describe('the trigger and the header per scope', () => {
  it('on All the trigger shows the logo and the header keeps the wordmark title and live summary, with no dot', async () => {
    // Invariant: All leaves the header as it was before topics; there is nothing "elsewhere" to dot.
    await renderSidebar();
    expect(trigger().querySelector('[data-topic-badge]')).toBeNull();
    expect(heading().textContent).toContain('Code Conductor');
    expect(subtitle().textContent).toMatch(/agents? playing|All quiet/);
    expect(dot()).toBeNull();
  });

  it('a topic scope shows its badge initials, its name as the title and its waiting · running counts', async () => {
    // Invariant: a scoped header names the topic and reads that scope's counts; the badge shows its initials.
    setScope(A.id);
    await renderSidebar();
    expect(trigger().querySelector(`[data-topic-badge="${A.id}"]`)?.textContent).toBe('AL');
    expect(heading().textContent).toBe('Alpha');
    expect(subtitle().textContent).toBe('1 waiting · 0 running');
  });

  it('Other titles the header "Other" with its own counts', async () => {
    // Invariant: Other is a scope like a topic: its name and its counts (hand sessions included).
    setScope('other');
    await renderSidebar();
    expect(trigger().querySelector('[data-topic-badge="other"]')).not.toBeNull();
    expect(heading().textContent).toBe('Other');
    expect(subtitle().textContent).toBe('1 waiting · 1 running');
  });

  it('the dot counts the waiting outside the scope and is absent when there are none', async () => {
    // Invariant: the dot reads waitingElsewhere — under Alpha, the waiting hand session in Other; under Other, Alpha's conductor.
    setScope(A.id);
    await renderSidebar();
    expect(dot()?.textContent).toBe('1');
    expect(trigger().getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(trigger().getAttribute('aria-describedby')!)?.textContent).toBe('1 waiting in other topics');
    act(() => setScope(B.id));
    expect(dot()?.textContent).toBe('2');
    act(() => seed({ projects: [proj('p')], instances: [conductor('b', WAITING)] }));
    expect(dot()).toBeNull();
  });
});

describe('the scope list', () => {
  it('lists All, the topics in order, Other, then New topic, with the active row checked', async () => {
    // Invariant: the switcher offers every scope in display order and marks the active one.
    setScope(B.id);
    await renderSidebar();
    const menu = await openSwitcher();
    expect(scopeRows().map((r) => r.getAttribute('data-scope'))).toEqual(['all', A.id, B.id, 'other']);
    expect(scopeRows().map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true', 'false']);
    expect(within(menu).getByRole('menuitem', { name: 'New topic' })).toBeTruthy();
    expect(within(scopeRows()[1]).getByText('1 waiting · 0 running')).toBeTruthy();
  });

  it('with no topics the list offers All and New topic only, and a saved Other reads as All', async () => {
    // Invariant: Other duplicates All while no topic exists, so it is not offered and not the active scope.
    setTopicsDoc({ topics: [], members: {} });
    scopeStore.set({ scope: 'other' });
    await renderSidebar();
    const menu = await openSwitcher();
    expect(scopeRows().map((r) => r.getAttribute('data-scope'))).toEqual(['all']);
    expect(scopeRows()[0].getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: 'New topic' })).toBeTruthy();
  });

  it('picking a row sets the scope and closes the list', async () => {
    // Invariant: a pick is the scope switch, and the switcher closes behind it.
    await renderSidebar();
    await openSwitcher();
    await act(async () => { fireEvent.click(scopeRows()[1]); });
    await settle();
    expect(scopeStore.get().scope).toBe(A.id);
    expect(screen.queryByRole('menu', { name: 'Topics' })).toBeNull();
  });

  it('New topic closes the list and opens the topic dialog for a new topic', async () => {
    // Invariant: New topic goes through openTopicDialog(null).
    await renderSidebar();
    const menu = await openSwitcher();
    await act(async () => { fireEvent.click(within(menu).getByRole('menuitem', { name: 'New topic' })); });
    await settle();
    expect(dialogStore.get().topic).toEqual({ id: null });
    expect(screen.queryByRole('menu', { name: 'Topics' })).toBeNull();
  });

  it('view mode drops New topic and keeps the scope rows', async () => {
    // Invariant: scoping is local, so it stays in view mode; creating a topic is a mutation, so it goes.
    setUiMode('view');
    await renderSidebar();
    const menu = await openSwitcher();
    expect(scopeRows()).toHaveLength(4);
    expect(within(menu).queryByRole('menuitem', { name: 'New topic' })).toBeNull();
  });

  it('opens on the active row, and ArrowDown, ArrowUp, Home and End move focus through the rows', async () => {
    // Invariant: the list is keyboard-navigable from the active scope.
    setScope(A.id);
    await renderSidebar();
    const menu = await openSwitcher();
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')];
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
  });
});
