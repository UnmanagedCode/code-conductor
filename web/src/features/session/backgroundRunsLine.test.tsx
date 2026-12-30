// The lines above the composer for a session's background run_code programs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: vi.fn() }));

import { setUiMode } from '@shared/viewOnly';
import { setFocus } from '@shared/focus';
import type { Instance } from '@/state/types';
import { held, routeFetch } from '@/test/routeFetch';
import { BackgroundRunLines } from './SessionPanels';

const run = (runId: string, title: string, state: 'running' | 'ended' = 'running') => ({ runId, title, state, startedAt: Date.now() - 65_000, timeoutMs: 3_600_000 });
const inst = (backgroundRuns?: Instance['backgroundRuns']): Instance => ({
  id: 'A', project: 'demo', status: 'idle', displayStatus: 'idle', sessionId: 'sess-A', mode: 'bypassPermissions', backgroundRuns,
});
const stops = () => screen.queryAllByRole('button', { name: /^Stop / });

beforeEach(() => { routeFetch({}); });
afterEach(() => { cleanup(); setUiMode('full'); setFocus(null); });

describe('background program lines', () => {
  it('lists the running programs with their title and elapsed time, not the ended ones', () => {
    render(<BackgroundRunLines inst={inst([run('run-1', 'Review the docs'), run('run-2', 'Sweep'), run('run-3', 'Over', 'ended')])} />);
    const lines = within(screen.getByRole('list', { name: 'Background programs' })).getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0].textContent).toContain('Review the docs');
    expect(lines[0].textContent).toMatch(/1m/);
    expect(lines[1].textContent).toContain('Sweep');
  });

  it('shows nothing for a session without a running program', () => {
    const r = render(<BackgroundRunLines inst={inst()} />);
    expect(r.container.childElementCount).toBe(0);
    r.rerender(<BackgroundRunLines inst={inst([run('run-3', 'Over', 'ended')])} />);
    expect(r.container.childElementCount).toBe(0);
  });

  it('Stop cancels that program, once', async () => {
    // Invariant: a program can be stopped once: neither a click while the request is out nor one while the program is ending sends another.
    const { answer, release } = held();
    const calls = routeFetch({ 'POST /api/instances/': () => answer });
    const r = render(<BackgroundRunLines inst={inst([run('run-1', 'One'), run('run-2', 'Two')])} />);
    const two = screen.getByRole('button', { name: 'Stop Two' });
    fireEvent.click(two);
    fireEvent.click(two);
    await waitFor(() => expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/instances/A/runs/run-2/cancel']));
    await act(async () => { release({ json: { runId: 'run-2', cancelling: true } }); await new Promise((r) => setTimeout(r, 0)); });
    r.rerender(<BackgroundRunLines inst={inst([run('run-1', 'One'), run('run-2', 'Two')])} />);
    await act(async () => { fireEvent.click(two); await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toHaveLength(1);
    expect(stops().map((b) => b.getAttribute('aria-label'))).toEqual(['Stop One']);
  });

  it('a Stop that failed can be tried again', async () => {
    // Invariant: only an accepted stop takes the button away.
    const calls = routeFetch({ 'POST /api/instances/': () => ({ status: 500, json: { error: 'no' } }) });
    render(<BackgroundRunLines inst={inst([run('run-1', 'One')])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop One' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Stop One' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Stop One' }));
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it('a read-only session keeps the line and has no Stop; the interactive one has it', () => {
    setUiMode('view');
    const r = render(<BackgroundRunLines inst={inst([run('run-1', 'One')])} />);
    expect(screen.getByText('One')).toBeTruthy();
    expect(stops()).toHaveLength(0);
    r.unmount();
    setUiMode('interact');
    setFocus({ sessionId: 'sess-A' });
    render(<BackgroundRunLines inst={inst([run('run-1', 'One')])} />);
    expect(stops()).toHaveLength(1);
  });
});
