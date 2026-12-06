// The needs-you strip under a topic scope: it lists only the scope's sessions
// (hand-spawned sessions are Other), and a parked conductor only while waiting.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { conductor, hand, proj, seed, stripSids } from '@/test/sidebarFleet';
import { settle } from '@/test/settle';
import { scopeStore, setScope, setTopicsDoc } from '@/features/topics/store';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('./AppSidebar');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const RUNNING = { status: 'turn' };
const WAITING = { awaitingUser: 'question', awaitingUserSource: 'tool' };
const all = () => ['waiting', 'running', 'finished'].flatMap(stripSids).sort();

beforeEach(() => {
  localStorage.clear();
  uiStore.set({ lens: 'conductors' });
  scopeStore.set({ scope: 'all' });
  seed({
    projects: [proj('p')],
    instances: [conductor('ca', RUNNING), conductor('cb', RUNNING), conductor('co', RUNNING), hand('h', 'p', null, RUNNING)],
  });
  setTopicsDoc({ topics: [A, B], members: { ca: { topic: A.id, parked: false }, cb: { topic: B.id, parked: false } } });
});

describe('the strip under a topic scope', () => {
  it('a topic scope lists only that topic\'s conductors', async () => {
    // Invariant: the mounted strip reads the active scope — a topic scope hides every other topic, Other and hand sessions.
    render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    expect(all()).toEqual(['ca', 'cb', 'co', 'h']);
    act(() => setScope(A.id));
    expect(all()).toEqual(['ca']);
  });

  it('Other lists the conductors in no topic and the hand-spawned sessions', async () => {
    // Invariant: hand-spawned sessions are Other, beside the unfiled conductors.
    setScope('other');
    render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    expect(all()).toEqual(['co', 'h']);
  });

  it('a parked running conductor is absent and a parked waiting one is present', async () => {
    // Invariant: Park hides a conductor from the strip except while it waits on you.
    seed({ projects: [proj('p')], instances: [conductor('pr', RUNNING), conductor('pw', WAITING)] });
    setTopicsDoc({ topics: [A], members: { pr: { topic: A.id, parked: true }, pw: { topic: A.id, parked: true } } });
    render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    expect(stripSids('waiting')).toEqual(['pw']);
    expect(stripSids('running')).toEqual([]);
  });
});
