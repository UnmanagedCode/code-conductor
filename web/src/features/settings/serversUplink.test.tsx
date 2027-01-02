// Settings → Servers, "Show … in": the connection this cc opens to another one. What is typed is sent once and kept
// until then, each status offers what resolves it, and nothing is accepted or cut without the user.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { UplinkRow, UplinkStatus } from '@shared/wireRows';
import { bus } from '@shared/ws';
import { ConfirmHost } from '@/ui/feedback';
import { held, routeFetch, type Route, type RoutedCall } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { serversStore } from '@/features/servers/store';
import { ATTEMPT_SHOWN_MS, closeUplinkForm, uplinkStore } from '@/features/servers/uplink';
import { OWN } from '@/features/servers/test/servers';
import { ServersSection } from './ServersSection';

const PUT = 'PUT /api/servers/uplink';
const ACCEPT = 'PUT /api/servers/uplink/certificate';
const KEY = `cck_${'k'.repeat(43)}`;
const [OLD_PRINT, NEW_PRINT] = ['AA', 'BB'].map((b) => Array(32).fill(b).join(':')) as [string, string];

let calls: RoutedCall[];
let stored: UplinkRow | null;
const uplink = (status: Partial<UplinkStatus> = {}, over: Partial<Omit<UplinkRow, 'status'>> = {}): UplinkRow =>
  ({ url: 'http://desk.example:8787', hasLogin: false, certificate: null, ...over, status: { state: 'connected', name: null, detail: null, fingerprint: null, ...status } });

async function mount(row: UplinkRow | null, routes: Record<string, Route> = {}) {
  stored = row;
  // A route is found by prefix, so the order counts; a test's own route replaces one in its place.
  calls = routeFetch({
    [ACCEPT]: () => ({ json: { uplink: stored } }),
    [PUT]: () => { stored ??= uplink({ state: 'connecting' }); return { json: { uplink: stored } }; },
    'DELETE /api/servers/uplink': () => { stored = null; return { json: { ok: true } }; },
    'GET /api/servers/uplink': () => ({ json: { uplink: stored } }),
    'GET /api/servers': () => ({ json: { name: OWN, servers: [] } }),
    ...routes,
  });
  serversStore.set({ name: OWN, servers: [], loaded: true });
  const view = render(<><ServersSection /><ConfirmHost /></>);
  await settle();
  return view;
}
/** The server says something changed, and this is what it now answers. */
async function hint(row: UplinkRow | null) {
  stored = row;
  act(() => { bus.dispatchEvent(new CustomEvent('servers')); });
  await settle();
}

const card = () => screen.getByRole('note').closest<HTMLElement>('[data-slot="card"]')!;
const ui = () => within(card());
const said = () => card().textContent!;
const button = (name: string) => ui().queryByRole('button', { name });
const press = async (name: string) => { fireEvent.click(ui().getByRole('button', { name })); await settle(); };
const confirm = async (name: string) => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name })); await settle(); };
const form = () => ui().queryByRole('form', { name: `Show ${OWN} in` });
const field = (label: string | RegExp) => within(form()!).getByLabelText(label) as HTMLInputElement;
const type = (label: string | RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
/** Lets the time pass for which an attempt the user started shows at least. */
const shownLongEnough = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(ATTEMPT_SHOWN_MS); }); await settle(); };
const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => [`${c.method} ${c.url}`, c.body]);

beforeEach(() => { vi.useFakeTimers(); history.replaceState(null, '', '/'); });
afterEach(async () => {
  await shownLongEnough();
  vi.useRealTimers();
  closeUplinkForm();
  uplinkStore.set({ row: null, loaded: false });
  serversStore.set({ servers: [], loaded: false });
  vi.unstubAllGlobals();
});

it('the warning about full control stands in every state: with nothing stored, in the form, and once connected', async () => {
  await mount(null);
  const warned = () => expect(screen.getByRole('note').textContent).toContain(`full control of ${OWN}`);
  warned();
  expect([form(), !!button('Set up'), button('Remove')]).toEqual([null, true, null]);
  await press('Set up');
  warned();
  expect(document.activeElement, 'the form takes the focus').toBe(form());
  await hint(uplink());
  warned();
});

describe('setting it up', () => {
  it('Connect sends the address, the key without what a paste brought around it, and the login; then the form closes and the status shows', async () => {
    await mount(null);
    await press('Set up');
    type('Address', 'http://desk.example:8787');
    type('Key', `  ${KEY}\n`);
    type(/^User/, 'tester');
    type(/^Password/, 'pw-1');
    await press('Connect');
    expect(writes()).toEqual([[PUT, { url: 'http://desk.example:8787', key: KEY, login: { user: 'tester', password: 'pw-1' } }]]);
    expect(form()).toBeNull();
    expect(said()).toContain('desk.example:8787');
  });

  it.each([
    ['UPLINK_KEY_INVALID', 'Enter the whole key'],
    ['SERVER_URL_INVALID', 'starting with http:// or https://'],
    ['SERVER_LOGIN_INVALID', 'Enter a user name'],
  ])('refused with %s, it says so in the user\'s words and keeps what was typed', async (code, words) => {
    await mount(null, { [PUT]: () => ({ status: 400, json: { error: 'raw text', code } }) });
    await press('Set up');
    type('Address', 'http://desk.example');
    type('Key', 'cck_half');
    await press('Connect');
    expect(said()).toContain(words);
    expect([field('Address').value, field('Key').value]).toEqual(['http://desk.example', 'cck_half']);
  });

  it('while it saves the form takes no change, no second save and no Cancel, and keeps the focus', async () => {
    const save = held();
    await mount(null, { [PUT]: () => save.answer });
    await press('Set up');
    type('Key', KEY);
    field('Key').focus();
    await press('Connect');
    type('Key', 'other');
    fireEvent.submit(form()!);
    await press('Cancel');
    expect([field('Key').value, writes().length, document.activeElement]).toEqual([KEY, 1, field('Key')]);
    save.release({ status: 400, json: { error: 'x', code: 'SERVER_URL_INVALID' } });
    await settle();
    type('Key', 'other');
    expect(field('Key').value, 'and it takes changes again').toBe('other');
  });

  it.each([['http://desk.example', true], ['HTTP://desk.example', true], ['https://desk.example', false], ['', false]])('address "%s": told that the way there is not encrypted: %s', async (url, told) => {
    await mount(null);
    await press('Set up');
    type('Address', url);
    expect(said().includes('not encrypted')).toBe(told);
  });
});

describe('editing', () => {
  it('the form holds the address and never the key; a key left empty is not sent', async () => {
    await mount(uplink());
    await press('Edit');
    expect([field('Address').value, field('Key').value]).toEqual(['http://desk.example:8787', '']);
    type('Address', 'http://desk.example:9000');
    await press('Save and connect');
    expect(writes()).toEqual([[PUT, { url: 'http://desk.example:9000' }]]);
  });

  it.each([
    ['Keep the stored login', {}],
    ['Replace it', { login: { user: 'new', password: 'pw-2' } }],
    ['Remove it', { login: null }],
  ])('a stored login: "%s" sends %j', async (choice, login) => {
    await mount(uplink({}, { hasLogin: true }));
    await press('Edit');
    fireEvent.click(within(form()!).getByRole('radio', { name: choice }));
    if (choice === 'Replace it') { type(/^User/, 'new'); type(/^Password/, 'pw-2'); }
    await press('Save and connect');
    expect(writes()).toEqual([[PUT, { url: 'http://desk.example:8787', ...login }]]);
  });

  // Invariant: nothing but the user changes what is typed.
  it('a half-filled form survives a status that changes, Edit pressed again, and leaving the section', async () => {
    const view = await mount(uplink({ state: 'key_refused' }));
    await press('Edit');
    type('Address', 'http://half');
    type('Key', 'cck_ha');
    await hint(uplink({ state: 'unreachable', detail: 'no answer in 5 s' }));
    expect(said()).toContain('no answer in 5 s');
    await press('Edit');
    const typed = () => [field('Address').value, field('Key').value];
    expect(typed()).toEqual(['http://half', 'cck_ha']);
    view.unmount();
    render(<ServersSection />);
    await settle();
    expect(typed()).toEqual(['http://half', 'cck_ha']);
    expect(writes()).toEqual([]);
  });

  it('Cancel drops what was typed', async () => {
    await mount(uplink());
    await press('Edit');
    type('Address', 'http://half');
    await press('Cancel');
    expect(form()).toBeNull();
    await press('Edit');
    expect(field('Address').value).toBe('http://desk.example:8787');
    expect(writes()).toEqual([]);
  });
});

describe('the status', () => {
  it('a first certificate shows its fingerprint; nothing is sent until it is accepted, and then exactly that one', async () => {
    await mount(uplink({ state: 'certificate', fingerprint: NEW_PRINT }));
    expect(said()).toContain(NEW_PRINT);
    expect(writes()).toEqual([]);
    await press('Accept this certificate');
    expect(writes()).toEqual([[ACCEPT, { fingerprint: NEW_PRINT }]]);
  });

  it('a changed certificate shows both fingerprints, each under what it is, and accepting sends the new one', async () => {
    await mount(uplink({ state: 'certificate', fingerprint: NEW_PRINT }, { certificate: OLD_PRINT }));
    const under = (label: string) => ui().getByText(label).nextElementSibling!.textContent;
    expect([under('Accepted before'), under('Now')]).toEqual([OLD_PRINT, NEW_PRINT]);
    expect(button('Accept this certificate')).toBeNull();
    await press('Accept the new certificate');
    expect(writes()).toEqual([[ACCEPT, { fingerprint: NEW_PRINT }]]);
  });

  it('a certificate accepted earlier offers nothing to accept in another state', async () => {
    await mount(uplink({ state: 'unreachable' }, { certificate: OLD_PRINT }));
    expect(said()).not.toContain(OLD_PRINT);
    expect(ui().queryByRole('button', { name: /^Accept/ })).toBeNull();
  });

  it('Try again changes nothing stored, keeps the focus while it connects, and the status follows; connected, it is not offered', async () => {
    await mount(uplink({ state: 'key_refused' }), { [PUT]: () => { stored = uplink({ state: 'connecting' }); return { json: { uplink: stored } }; } });
    button('Try again')!.focus();
    await press('Try again');
    expect(writes()).toEqual([[PUT, {}]]);
    expect(said()).toContain('Connecting…');
    expect(document.activeElement).toBe(button('Try again'));
    await hint(uplink({ state: 'connected', name: 'Desk' }));
    await shownLongEnough();
    expect(said()).toContain('Shown in Desk');
    expect(button('Try again')).toBeNull();
    expect(document.activeElement, 'the focus stays in the card').toBe(button('Edit'));
  });

  // Invariant: a user who starts an attempt sees it, however soon its result is back.
  it.each<[string, () => Promise<void>, UplinkRow]>([
    ['Try again', () => press('Try again'), uplink({ state: 'key_refused' })],
    ['Accept', () => press('Accept this certificate'), uplink({ state: 'certificate', fingerprint: NEW_PRINT })],
    ['a save', async () => { await press('Edit'); await press('Save and connect'); }, uplink({ state: 'key_refused' })],
  ])('%s: the attempt shows for a while although the refusal is there at once, hints included, and then the refusal', async (_name, start, before) => {
    const attempt = () => ({ json: { uplink: uplink({ state: 'connecting' }) } });
    await mount(before, { [PUT]: attempt, [ACCEPT]: attempt });
    stored = uplink({ state: 'key_refused' });
    await start();
    await hint(stored);
    const shows = () => [said().includes('Connecting…'), said().includes('Key refused')];
    expect([form(), shows()]).toEqual([null, [true, false]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(ATTEMPT_SHOWN_MS - 1); });
    expect(shows()).toEqual([true, false]);
    await shownLongEnough();
    expect(shows()).toEqual([false, true]);
  });

  it('a second press during an attempt shows that one as long again', async () => {
    await mount(uplink({ state: 'key_refused' }), { [PUT]: () => ({ json: { uplink: uplink({ state: 'connecting' }) } }) });
    await press('Try again');
    await act(async () => { await vi.advanceTimersByTimeAsync(ATTEMPT_SHOWN_MS - 1); });
    await press('Try again');
    await act(async () => { await vi.advanceTimersByTimeAsync(ATTEMPT_SHOWN_MS - 1); });
    expect(said()).toContain('Connecting…');
    await shownLongEnough();
    expect(said()).toContain('Key refused');
  });

  it('a retry of this cc itself shows its result at once', async () => {
    await mount(uplink({ state: 'unreachable' }));
    await hint(uplink({ state: 'connected', name: 'Desk' }));
    expect(said()).toContain('Shown in Desk');
  });

  it('a refused press says why, also when the connection is gone by then', async () => {
    await mount(uplink({ state: 'certificate', fingerprint: NEW_PRINT }), { [ACCEPT]: () => { stored = null; return { status: 404, json: { error: 'raw text', code: 'UPLINK_NOT_SET' } }; } });
    await press('Accept this certificate');
    expect(said()).toContain('removed meanwhile');
    await press('Set up');
    type('Address', 'http://desk.example:8787');
    type('Key', KEY);
    await press('Connect');
    expect([form(), said().includes('removed meanwhile')], 'a save that works takes the old refusal away').toEqual([null, false]);
  });

  it('Remove asks first, naming both ccs: Cancel sends nothing; Remove deletes it and closes the form', async () => {
    await mount(uplink({ name: 'Desk' }));
    await press('Edit');
    await press('Remove');
    expect(screen.getByRole('dialog').textContent).toContain(`Stop showing ${OWN} in "Desk"?`);
    await confirm('Cancel');
    expect([writes(), !!form()]).toEqual([[], true]);
    await press('Remove');
    await confirm('Remove');
    expect(writes()).toEqual([['DELETE /api/servers/uplink', null]]);
    expect([form(), !!button('Set up')]).toEqual([null, true]);
  });
});

// Invariant: the keyboard keeps its place in the card when the control it was on goes.
describe('the focus, when its control goes, moves to the button that opens the form', () => {
  const pressFocused = async (name: string) => { ui().getByRole('button', { name }).focus(); await press(name); };

  it('after Cancel: Set up with nothing stored, else Edit', async () => {
    await mount(null);
    await press('Set up');
    await pressFocused('Cancel');
    expect(document.activeElement).toBe(button('Set up'));
    await hint(uplink());
    await press('Edit');
    await pressFocused('Cancel');
    expect(document.activeElement).toBe(button('Edit'));
  });

  it('after a save, also one with Enter in a field', async () => {
    await mount(null);
    await press('Set up');
    field('Key').focus();
    fireEvent.submit(form()!);
    await settle();
    expect([form(), document.activeElement]).toEqual([null, button('Edit')]);
  });

  it('after Accept', async () => {
    await mount(uplink({ state: 'certificate', fingerprint: NEW_PRINT }), { [ACCEPT]: () => ({ json: { uplink: uplink({ state: 'connecting' }) } }) });
    await pressFocused('Accept this certificate');
    expect(document.activeElement).toBe(button('Edit'));
  });
});

it('an answer that an older request brings late does not replace a newer one', async () => {
  const late = held();
  const asked: (() => ReturnType<Route>)[] = [() => ({ json: { uplink: uplink({ state: 'connecting' }) } }), () => late.answer, () => ({ json: { uplink: uplink({ name: 'Desk' }) } })];
  await mount(null, { 'GET /api/servers/uplink': () => asked.shift()!() });
  await hint(null);
  await hint(null);
  expect(said()).toContain('Shown in Desk');
  late.release({ json: { uplink: uplink({ state: 'unreachable' }) } });
  await settle();
  expect(said()).toContain('Shown in Desk');
});
