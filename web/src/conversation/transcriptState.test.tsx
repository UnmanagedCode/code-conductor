// What the transcript pane shows while a session's history is not yet (or cannot be) there: a loader until the
// history is delivered, the existing empty copy once it is delivered and holds nothing, an error with Retry when a
// history page failed, and the transcript itself whenever the model holds items. A transcript replaced in place
// (re-select, reconnect, remount) never flashes the loader or the empty copy.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const wire = vi.hoisted(() => ({ sent: [] as { t: string; payload: any }[] }));
vi.mock('@shared/ws', () => {
  const bus = new EventTarget();
  // A subscribe is answered by nothing: each test dispatches the snapshot itself.
  return { bus, connect: () => {}, send: (t: string, payload: any) => { wire.sent.push({ t, payload }); return undefined; } };
});

import { TooltipProvider } from '@/components/ui/tooltip';
import { bus } from '@shared/ws';
import { conversation, lazyHistory, openEndedSession, selectInstance, startController, stopController } from '@/app/controller';
import { appStore } from '@/state/app';
import { held, routeFetch } from '@/test/routeFetch';
import type { Instance } from '@/state/types';
import { ConversationView } from './ConversationView';
import { flush } from './renderModel';

let n = 0;
const inst = (id: string): Instance => ({ id, project: 'p', status: 'idle', sessionId: `s-${id}`, mode: 'default' });
const echo = (text: string) => ({ kind: 'user_echo', text, userIndex: 0 });
const EMPTY_PAGE = { events: [], hasMore: false, nextBefore: null, segment: null };

async function frame(type: string, detail?: object) {
  act(() => { bus.dispatchEvent(new CustomEvent(type, { detail })); });
  for (let i = 0; i < 6; i++) await flush();
}
async function settle() { for (let i = 0; i < 8; i++) await act(async () => { await flush(); }); }

/** Boots the controller over two fresh instances; `lineage` answers every lineage page. */
function boot(lineage: (body: any, url: string) => any = () => ({ json: EMPTY_PAGE })) {
  n += 1;
  const ids = { a: `tA${n}`, b: `tB${n}` };
  wire.sent.length = 0;
  const instances = [inst(ids.a), inst(ids.b)];
  routeFetch({
    'GET /api/instances/': lineage,
    'GET /api/sessions/': lineage,
    'GET /api/instances': () => ({ json: instances }),
    'GET /api/projects': () => ({ json: [] }),
    'GET /api/workspaces': () => ({ json: [] }),
  });
  act(() => { appStore.set({ instances, activeId: null }); });
  startController();
  return ids;
}
function mount() {
  return render(<TooltipProvider><ConversationView empty={<p data-empty-transcript />} /></TooltipProvider>);
}
const state = (c: Element) => c.querySelector('[data-transcript-state]')?.getAttribute('data-transcript-state') ?? null;
const emptyShown = (c: Element) => c.querySelector('[data-empty-transcript]') !== null;
const bubble = (c: Element) => c.querySelector('[data-item="user"]');
const subscribes = () => wire.sent.filter((s) => s.t === 'subscribe').map((s) => s.payload.id);

afterEach(() => {
  stopController();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  act(() => {
    appStore.set({ instances: [], activeId: null, ended: null });
    conversation.clear();
    lazyHistory.reset();
  });
});

describe('the transcript while history loads', () => {
  // Invariant: before the snapshot names the active id, an empty transcript reads as loading, never empty; the snapshot's events replace the loader.
  it('a selected live session shows the loader until its snapshot lands, then its transcript', async () => {
    const ids = boot();
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await settle();
    expect(state(container)).toBe('loading');
    expect(container.querySelector('[role="status"][data-transcript-state]')).not.toBeNull();
    expect(emptyShown(container)).toBe(false);
    await frame('snapshot', { id: ids.a, events: [echo('hello')], tailStartSeq: 5 });
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
    expect(emptyShown(container)).toBe(false);
  });

  // Invariant: the empty copy shows only once history is delivered and the first probe has settled with nothing.
  it('a delivered history with no messages shows the empty placeholder', async () => {
    const probe = held();
    const ids = boot(() => probe.answer);
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [], tailStartSeq: 0 });
    expect(state(container)).toBe('loading');
    expect(emptyShown(container)).toBe(false);
    probe.release({ json: EMPTY_PAGE });
    await settle();
    expect(emptyShown(container)).toBe(true);
    expect(state(container)).toBeNull();
  });

  // Invariant: a failed history fetch with nothing shown reads as failed, not empty; Retry re-runs the fetch through the loader.
  it("an ended session's failed first page shows the error; Retry reloads it and its messages show", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const second = held();
    // The ended pane also reads its spawner; only the lineage page is counted.
    boot((_body, url) => {
      if (!url.includes('lineage-events')) return { json: null };
      calls += 1;
      if (calls === 1) return { status: 500, json: {} };
      return second.answer;
    });
    const { container } = mount();
    await act(async () => { void openEndedSession({ sessionId: 'sE', project: 'p', worktreeName: null }); });
    await settle();
    expect(state(container)).toBe('failed');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(emptyShown(container)).toBe(false);
    expect(screen.queryByRole('button', { name: /Earlier messages/ })).toBeNull();
    expect(warn).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(state(container)).toBe('loading');
    second.release({ json: { ...EMPTY_PAGE, events: [{ kind: 'user_echo', text: 'old', userIndex: 0, _seq: 3 }] } });
    await settle();
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
  });

  // Invariant: an ended pane with undelivered history never spins forever and never claims to be empty.
  it('an instance that leaves the list before its snapshot shows unavailable, with no Retry', async () => {
    const ids = boot();
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await settle();
    const gone = { ...inst(ids.a), ended: { source: 'instance' as const, worktreeName: null } };
    act(() => { appStore.set({ instances: [], ended: gone }); });
    await settle();
    expect(state(container)).toBe('unavailable');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(emptyShown(container)).toBe(false);
  });

  // Invariant: any item in the model shows, whatever the history state is.
  it('live frames during the empty-tail probe render; content is never hidden behind the loader', async () => {
    const probe = held();
    const ids = boot(() => probe.answer);
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [], tailStartSeq: 0 });
    await frame('event', { id: ids.a, ev: echo('live') });
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
    expect(emptyShown(container)).toBe(false);
  });
});

describe('a stale fetch', () => {
  // Invariant: a history fetch that fails after its session was left never marks the current session failed; only the epoch that started it can.
  it("a left session's rejected probe does not show the error over the current session's loaded history", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answers = [held(), held()];
    let calls = 0;
    const ids = boot(() => answers[calls++].answer);
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [], tailStartSeq: 0 });
    act(() => { selectInstance(ids.b); });
    await frame('snapshot', { id: ids.b, events: [], tailStartSeq: 0 });
    expect(calls, 'both probes are in flight').toBe(2);
    answers[0].release(new Error('boom'));
    await settle();
    expect(warn).toHaveBeenCalled();
    answers[1].release({ json: EMPTY_PAGE });
    await settle();
    expect(emptyShown(container)).toBe(true);
    expect(container.querySelector('[data-transcript-state="failed"]')).toBeNull();
  });
});

describe('a transcript replaced in place', () => {
  // Invariant: a same-id selectInstance neither clears the transcript nor drops history readiness; it still re-subscribes.
  it('re-selecting the open session keeps its transcript: no loader and no empty placeholder before the new snapshot', async () => {
    const ids = boot();
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [echo('kept')], tailStartSeq: 5 });
    wire.sent.length = 0;
    act(() => { selectInstance(ids.a, { userGesture: true }); });
    await settle();
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
    expect(emptyShown(container)).toBe(false);
    expect(subscribes()).toEqual([ids.a]);
  });

  // Invariant: a socket drop and re-open never flashes the loader or the empty placeholder.
  it('a reconnect keeps the shown transcript until the new snapshot replaces it', async () => {
    const ids = boot();
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [echo('kept')], tailStartSeq: 5 });
    wire.sent.length = 0;
    await frame('close');
    await frame('open');
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
    expect(emptyShown(container)).toBe(false);
    expect(subscribes()).toContain(ids.a);
  });

  // Invariant: readiness lives with the pager, not the component, so a full-page view closing doesn't flash the loader.
  it('remounting the view over a loaded session shows its transcript at once', async () => {
    const ids = boot();
    const first = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [echo('kept')], tailStartSeq: 5 });
    first.unmount();
    const { container } = mount();
    expect(bubble(container)).not.toBeNull();
    expect(state(container)).toBeNull();
    expect(emptyShown(container)).toBe(false);
  });

  // Invariant: readiness is per active id: A→B→A refetches, because the model holds only one session.
  it('switching to another session shows the loader for it, then back to the first shows the loader until its snapshot', async () => {
    const ids = boot();
    const { container } = mount();
    act(() => { selectInstance(ids.a); });
    await frame('snapshot', { id: ids.a, events: [echo('a')], tailStartSeq: 5 });
    act(() => { selectInstance(ids.b); });
    await settle();
    expect(state(container)).toBe('loading');
    await frame('snapshot', { id: ids.b, events: [echo('b')], tailStartSeq: 5 });
    expect(state(container)).toBeNull();
    act(() => { selectInstance(ids.a); });
    await settle();
    expect(state(container)).toBe('loading');
  });
});
