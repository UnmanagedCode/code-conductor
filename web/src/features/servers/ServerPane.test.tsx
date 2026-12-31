// What stands in for a server whose page cannot show: the message for each state, and what the user can do there.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { setUiMode } from '@shared/viewOnly';
import { held, routeFetch } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { serversDraftStore } from '@/features/settings/serversDraft';
import type { PaneState } from './frames';
import { selectServer, selectedStore, startServerPlaces } from './places';
import { ServerPane } from './ServerPane';
import { serversStore } from './store';
import { A, row, setServers } from './test/servers';

vi.mock('@/features/views/api', () => ({ openSettings: vi.fn() }));
import { openSettings } from '@/features/views/api';

const URL_ = 'http://box.example:8787';
const lab = (over: Parameters<typeof row>[1] = {}) => row(A, { name: 'Lab', url: URL_, ...over });
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent!.trim());
let stop = () => {};

beforeEach(() => { stubMediaFeatures({ width: 1280 }); history.replaceState(null, '', '/'); stop = startServerPlaces(); });
afterEach(() => {
  act(() => stop());
  setUiMode('full');
  serversDraftStore.set({ editing: null });
  serversStore.set({ servers: [], loaded: false });
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('per state: the message names the server and the cause, and offers what can help', () => {
  it.each<[PaneState, Parameters<typeof row>[1], string, RegExp | null, string[]]>([
    ['checking', {}, 'Connecting to Lab…', null, []],
    ['opening', {}, 'Opening Lab…', null, []],
    ['unreachable', { detail: 'connection refused' }, 'Lab is offline', /cannot reach http:\/\/box\.example:8787 \(connection refused\)/, ['Retry']],
    ['login_refused', { hasLogin: true }, 'Lab refused the login', /does not accept the stored/, ['Retry', 'Edit server']],
    ['login_refused', { hasLogin: false }, 'Lab asks for a login', /none is stored/, ['Edit server']],
    ['not_cc', { detail: 'answered 404' }, 'Lab is not a cc', /not a cc \(answered 404\)/, ['Retry', 'Edit server']],
    ['outdated', {}, 'Lab is too old to show here', /Update that cc/, ['Retry']],
    ['self', {}, 'Lab is this cc itself', /leads back to Main/, ['Edit server']],
  ])('%s', (state, over, title, text, actions) => {
    render(<ServerPane server={lab(over)} state={state} />);
    expect(screen.getByRole('heading').textContent).toBe(title);
    if (text) expect(screen.getByRole('main').textContent).toMatch(text);
    expect(buttons()).toEqual(actions);
  });

  it('read-only: the message without its buttons', () => {
    setUiMode('view');
    render(<ServerPane server={lab()} state="not_cc" />);
    expect([screen.getByRole('heading').textContent, buttons()]).toEqual(['Lab is not a cc', []]);
  });
});

describe('Retry', () => {
  it('checks that server and says what it found, once at a time', async () => {
    const answer = held();
    const calls = routeFetch({ 'POST /api/servers/test': () => answer.answer });
    render(<ServerPane server={lab()} state="unreachable" />);
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    expect(screen.getByRole('status').textContent).toBe('Checking…');
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    answer.release({ json: { result: { state: 'ok', detail: null } } });
    await settle();
    expect(screen.getByRole('status').textContent).toBe('It answers. Opening…');
    expect(calls.map((c) => c.body)).toEqual([{ id: A }]);
  });

  it.each([
    ['the cause it found', { json: { result: { state: 'unreachable', detail: 'timed out' } } }, 'timed out'],
    ['the refusal of the check itself', { status: 404, json: { error: 'no such server' } }, 'no such server'],
  ])('still away: it gives %s, and can be tried again', async (_name, answer, cause) => {
    routeFetch({ 'POST /api/servers/test': () => answer });
    render(<ServerPane server={lab()} state="unreachable" />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(screen.getByRole('status').textContent).toContain(cause);
    expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

it('Edit server shows Main\'s servers page with that server in the form', () => {
  setServers(lab({ hasLogin: true }));
  act(() => selectServer(A));
  render(<ServerPane server={lab({ hasLogin: true })} state="not_cc" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit server' }));
  expect(selectedStore.get().id).toBeNull();
  expect(openSettings).toHaveBeenCalledExactlyOnceWith('servers');
  expect(serversDraftStore.get()).toMatchObject({ editing: { id: A, name: 'Lab', hasLogin: true }, form: { name: 'Lab', url: URL_ } });
});
