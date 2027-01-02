// What stands in for a server whose page cannot show: the message for each state, and what the user can do there.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { setUiMode } from '@shared/viewOnly';
import { held, routeFetch } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { closeServerForm, serversDraftStore } from './serversDraft';
import type { PaneState } from './frames';
import { selectServer, selectedStore, startServerPlaces } from './places';
import { OPENING_WAIT_MS, ServerPane } from './ServerPane';
import { serversStore } from './store';
import { A, OWN, row, setServers } from './test/servers';

vi.mock('@/features/views/api', () => ({ openSettings: vi.fn() }));
import { openSettings } from '@/features/views/api';

const URL_ = 'http://box.example:8787';
const lab = (over: Parameters<typeof row>[1] = {}) => row(A, { name: 'Lab', url: URL_, ...over });
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent!.trim());
let stop = () => {};

beforeEach(() => { stubMediaFeatures({ width: 1280 }); history.replaceState(null, '', '/'); stop = startServerPlaces(); setServers(); });
afterEach(() => {
  act(() => stop());
  setUiMode('full');
  closeServerForm();
  serversStore.set({ servers: [], loaded: false });
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('per state: the message names the server and the cause, and offers what can help', () => {
  it.each<[PaneState, Parameters<typeof row>[1], string, RegExp | null, string[]]>([
    ['checking', {}, 'Connecting to Lab…', null, []],
    ['opening', {}, 'Opening Lab…', null, []],
    ['unreachable', { detail: 'connection refused' }, 'Lab is offline', /Workbench cannot reach http:\/\/box\.example:8787 \(connection refused\)/, ['Retry']],
    ['login_refused', { hasLogin: true }, 'Lab refused the login', /does not accept the stored/, ['Retry', 'Edit server']],
    ['login_refused', { hasLogin: false }, 'Lab asks for a login', /none is stored/, ['Edit server']],
    ['not_cc', { detail: 'answered 404' }, 'Lab is not a cc', /not a cc \(answered 404\)/, ['Retry', 'Edit server']],
    ['outdated', {}, 'Lab is too old to show here', /Update Lab/, ['Retry']],
    ['self', {}, `Lab leads back to ${OWN}`, /http:\/\/box\.example:8787 is the address of Workbench/, ['Edit server']],
  ])('%s', (state, over, title, text, actions) => {
    render(<ServerPane server={lab(over)} state={state} />);
    expect(screen.getByRole('heading').textContent).toBe(title);
    if (text) expect(screen.getByRole('main').textContent).toMatch(text);
    expect(buttons()).toEqual(actions);
  });

  it.each<[PaneState, string, RegExp | null, string[]]>([
    ['checking', 'Connecting to Lab…', null, []],
    ['unreachable', 'Lab is offline', /Lab is not connected to Workbench\. It opens by itself once it connects\..*on Lab itself.*Settings → Servers/, ['Retry']],
    ['login_refused', 'Lab asks for a login', /Lab wants a user name/, []],
    ['not_cc', 'Lab is not a cc', /Something answers at Lab/, ['Retry']],
    ['outdated', 'Lab is too old to show here', /Update Lab/, ['Retry']],
    ['self', `Lab leads back to ${OWN}`, /Remove this server/, []],
  ])('%s, for a server without an address: it names the server, and offers no Edit', (state, title, text, actions) => {
    render(<ServerPane server={lab({ url: null, detail: 'it is not connected' })} state={state} />);
    expect(screen.getByRole('heading').textContent).toBe(title);
    if (text) expect(screen.getByRole('main').textContent).toMatch(text);
    expect(screen.getByRole('main').textContent).not.toMatch(/null|address/);
    expect(buttons()).toEqual(actions);
  });

  it('read-only: the message without its buttons', () => {
    setUiMode('view');
    render(<ServerPane server={lab()} state="not_cc" />);
    expect([screen.getByRole('heading').textContent, buttons()]).toEqual(['Lab is not a cc', []]);
  });
});

describe('a page that does not open', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  // Invariant: nobody is left on "Opening …" with no way forward, in a read-only UI mode either: opening again writes nothing.
  it.each(['full', 'view'] as const)('offers to open it again after a wait, not before, and waits again after that (%s)', (mode) => {
    setUiMode(mode);
    render(<ServerPane server={lab()} state="opening" />);
    wait(OPENING_WAIT_MS - 1);
    expect(buttons()).toEqual([]);
    wait(1);
    expect([screen.getByRole('heading').textContent, buttons()]).toEqual(['Opening Lab…', ['Open again']]);
    fireEvent.click(screen.getByRole('button', { name: 'Open again' }));
    expect(buttons()).toEqual([]);
    wait(OPENING_WAIT_MS);
    expect(buttons()).toEqual(['Open again']);
  });

  it('the wait is for the page alone: time spent offline does not count', () => {
    const { rerender } = render(<ServerPane server={lab()} state="unreachable" />);
    wait(OPENING_WAIT_MS);
    rerender(<ServerPane server={lab()} state="opening" />);
    expect(buttons()).toEqual([]);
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

it('Edit server shows the portal\'s servers page with that server in the form', () => {
  setServers(lab({ hasLogin: true }));
  act(() => selectServer(A));
  render(<ServerPane server={lab({ hasLogin: true })} state="not_cc" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit server' }));
  expect(selectedStore.get().id).toBeNull();
  expect(openSettings).toHaveBeenCalledExactlyOnceWith('servers');
  expect(serversDraftStore.get()).toMatchObject({ editing: { id: A, name: 'Lab', hasLogin: true }, form: { name: 'Lab', url: URL_ } });
});

it('Edit server while another server is tested: the page opens with that form as it was typed, still under test', () => {
  // Invariant: a running test's form is replaced from nowhere, so its answer finds it and nothing typed is lost.
  setServers(lab());
  act(() => selectServer(A));
  const form = { ...serversDraftStore.get().form, name: 'Being tested' };
  serversDraftStore.set({ form, busy: true });
  render(<ServerPane server={lab()} state="not_cc" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit server' }));
  expect(selectedStore.get().id).toBeNull();
  expect(serversDraftStore.get()).toMatchObject({ editing: null, form: { name: 'Being tested' }, busy: true });
});
