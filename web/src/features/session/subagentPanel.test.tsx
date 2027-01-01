import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

const selectInstance = vi.fn();
vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: () => {} }));
vi.mock('@/app/controller', async (orig) => ({ ...(await orig<typeof import('@/app/controller')>()), selectInstance: (...a: unknown[]) => selectInstance(...a) }));

import { appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import { SubagentPanel } from './SessionPanels';
import { buildForwardFrame } from '@shared/forwardFrame';
import { firstPromptHead } from '@shared/promptPreview';

const CONDUCTOR = 'cond-41';
const conductor = { id: CONDUCTOR, project: 'demo', status: 'idle', displayStatus: 'idle' } as Instance;
const worker = (id: string, extra: Partial<Instance> = {}): Instance => ({
  id, project: 'demo', status: 'idle', displayStatus: 'idle', callerInstanceId: CONDUCTOR, title: `job ${id}`, ...extra,
} as Instance);

function mount(workers: Instance[]) {
  act(() => appStore.set({ instances: [conductor, ...workers] }));
  return render(<SubagentPanel inst={conductor} />);
}
const row = (name: string | RegExp) => screen.getByRole('button', { name });

afterEach(() => {
  selectInstance.mockReset();
  act(() => appStore.set({ instances: [] }));
});

describe('workers panel', () => {
  it('a worker bound to a playbook stage shows both names; an unbound one, or one with only a playbook, shows no label', () => {
    // Invariant: the playbook/stage label appears only when both are set, and carries those values.
    mount([
      worker('w-bound', { playbook: 'gatelab', stage: 'draft' }),
      worker('w-free'),
      worker('w-half', { playbook: 'solo-pb', stage: null }),
    ]);
    expect(row(/job w-bound/).textContent).toContain('gatelab');
    expect(row(/job w-bound/).textContent).toContain('draft');
    expect(row(/job w-free/).querySelector('[title^="playbook"]')).toBeNull();
    expect(row(/job w-half/).querySelector('[title^="playbook"]')).toBeNull();
    expect(row(/job w-half/).textContent).not.toContain('solo-pb');
  });

  it('the pill shows an equal playbook and stage once and an unequal pair in full', () => {
    // Invariant: the binding pill reads `section-lead` for an equal pair and `relay · review` for an unequal one.
    mount([
      worker('w-same', { playbook: 'section-lead', stage: 'section-lead' }),
      worker('w-diff', { playbook: 'relay', stage: 'review' }),
    ]);
    expect(row(/job w-same/).querySelector('[title^="playbook"]')?.textContent).toBe('section-lead');
    expect(row(/job w-diff/).querySelector('[title^="playbook"]')?.textContent).toBe('relay · review');
  });

  it('a stage change updates the label in place with no duplicate', () => {
    // Invariant: the row shows the current stage only, one label per worker.
    const r = mount([worker('w1', { playbook: 'gatelab', stage: 'draft' })]);
    act(() => appStore.set({ instances: [conductor, worker('w1', { playbook: 'gatelab', stage: 'build' })] }));
    r.rerender(<SubagentPanel inst={conductor} />);
    const b = row(/job w1/);
    expect(b.querySelectorAll('[title^="playbook"]')).toHaveLength(1);
    expect(b.textContent).toContain('build');
    expect(b.textContent).not.toContain('draft');
  });

  it('tapping a worker row or its playbook label selects that worker with a pushed user gesture', () => {
    // Invariant: a tap navigates to that worker (and only it), as a user gesture that pushes history.
    mount([worker('w-a', { playbook: 'gatelab', stage: 'draft' }), worker('w-b')]);
    fireEvent.click(row(/job w-b/));
    expect(selectInstance).toHaveBeenLastCalledWith('w-b', { push: true, userGesture: true });
    fireEvent.click(row(/job w-a/).querySelector('[title^="playbook"]')!);
    expect(selectInstance).toHaveBeenLastCalledWith('w-a', { push: true, userGesture: true });
    expect(selectInstance).toHaveBeenCalledTimes(2);
  });

  it('only workers of this conductor are listed', () => {
    // Invariant: control: the strip lists the conductor's own workers.
    mount([worker('w-mine'), worker('w-other', { callerInstanceId: 'cond-other' })]);
    expect(screen.queryByRole('button', { name: /job w-mine/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /job w-other/ })).toBeNull();
    expect(within(document.body).getByText('1')).toBeTruthy();
  });

  it('a worker whose row changes to this conductor\'s instance appears without a remount', () => {
    // Invariant: the list follows the live rows, so a resumed conductor's worker shows as soon as its row names the new instance.
    mount([worker('w-back', { callerInstanceId: 'cond-before-restart' })]);
    expect(screen.queryByRole('button', { name: /job w-back/ })).toBeNull();
    act(() => appStore.set({ instances: [conductor, worker('w-back')] }));
    expect(screen.queryByRole('button', { name: /job w-back/ })).toBeTruthy();
  });

  it('an idle worker waiting on a worker or a job is marked, with different hints; plain idle and running rows are unmarked', () => {
    // Invariant: only an idle worker that is awaiting a wake or on a job is marked (hint on the row, distinct for worker vs job); a running worker with a job stays plain.
    mount([
      worker('w-wake', { displayStatus: 'idle', awaitingWake: true }),
      worker('w-jobwait', { displayStatus: 'idle', waitingOnJob: true }),
      worker('w-program', { displayStatus: 'idle', awaitingWake: true, backgroundRuns: [{ runId: 'run-1', title: 'Nightly digest', startedAt: 1, timeoutMs: 60_000, state: 'running' }] }),
      worker('w-plain', { displayStatus: 'idle' }),
      worker('w-turn', { displayStatus: 'turn', awaitingWake: true }),
      worker('w-runjob', { displayStatus: 'running', waitingOnJob: true }),
    ]);
    const hint = (n: RegExp) => row(n).getAttribute('title');
    expect(hint(/job w-wake/)).toBeTruthy();
    expect(hint(/job w-jobwait/)).toBeTruthy();
    expect(hint(/job w-wake/)).not.toBe(hint(/job w-jobwait/));
    expect(hint(/job w-program/)).toBeTruthy();
    expect(hint(/job w-program/)).not.toBe(hint(/job w-wake/));
    expect(hint(/job w-plain/)).toBeNull();
    expect(hint(/job w-turn/)).toBeNull();
    expect(hint(/job w-runjob/)).toBeNull();
  });

  it('a relay worker whose first prompt is a forward frame reads its instruction\'s first line, not the frame', () => {
    // Invariant: an untitled worker's label renders the forward frame (as the server stores it, by firstPromptHead) by its instruction, in its text and accessible name.
    const frame = firstPromptHead(buildForwardFrame({ messages: ['FWD-PANEL body'], instruction: 'FWD-PANEL instruction' }));
    mount([worker('w-relay', { title: null, firstPrompt: frame })]);
    expect(row('FWD-PANEL instruction')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /FORWARDED WORKER OUTPUT|\[\[cc:/ })).toHaveLength(0);
  });

  it('a relay worker whose forward was stored before its tail was kept reads Forwarded worker output', () => {
    // Invariant: a head cut inside the forward header renders by name, not as the header.
    const frame = buildForwardFrame({ messages: ['FWD-PANEL body'], instruction: 'FWD-PANEL instruction' }).slice(0, 200);
    mount([worker('w-relay-old', { title: null, firstPrompt: frame })]);
    expect(row('Forwarded worker output')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /FORWARDED WORKER OUTPUT|\[\[cc:/ })).toHaveLength(0);
  });

  it('an untitled worker with a person\'s first prompt shows that prompt unchanged, and a titled one its title', () => {
    // Invariant (negative control): a human first prompt keeps its whitespace-collapsed label, and a title still wins over any first prompt.
    mount([
      worker('w-human', { title: null, firstPrompt: 'review   the\n parser change' }),
      worker('w-titled', { firstPrompt: 'review the parser change' }),
    ]);
    expect(row('review the parser change')).toBeTruthy();
    expect(row('job w-titled')).toBeTruthy();
  });
});
