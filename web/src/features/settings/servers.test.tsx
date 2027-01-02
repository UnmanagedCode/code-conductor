// Settings → Servers: an address is tested before it is saved, a stored login is never shown, and a removal is asked for.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ServerRow } from '@shared/wireRows';
import { TOPIC_COLORS } from '@shared/topics';
import { bus } from '@shared/ws';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConfirmHost, ToastHost } from '@/ui/feedback';
import { held, routeFetch, type Route, type RoutedCall } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { frameAs, unframe } from '@/test/embedHost';
import { setPageEmbed } from '@/state/embed';
import { startServerPage } from '@/features/servers/serverPage';
import { serversStore, startServerList } from '@/features/servers/store';
import { manageServers } from '@/features/servers/actions';
import { A, B, OWN, row } from '@/features/servers/test/servers';
import { closeServerForm } from '@/features/servers/serversDraft';
import { serverKeysStore } from '@/features/servers/serverKeys';
import { uplinkStore } from '@/features/servers/uplink';
import { ServersSection } from './ServersSection';

const OK = { result: { state: 'ok', detail: null } };
let calls: RoutedCall[];
let listed: ServerRow[];
let named: string;

/** With what App puts around it. */
const Section = () => <TooltipProvider><ServersSection /><ConfirmHost /></TooltipProvider>;

function mount(servers: ServerRow[], routes: Record<string, Route> = {}) {
  listed = servers;
  named = OWN;
  calls = routeFetch({
    'POST /api/servers/test': () => ({ json: OK }),
    'PUT /api/servers/order': ({ ids }) => { listed = ids.map((id: string) => listed.find((s) => s.id === id)!); return { json: { servers: listed } }; },
    'PUT /api/servers/name': ({ name }) => { named = name.trim() || OWN; return { json: { name: named } }; },
    ...routes,
    'GET /api/servers/uplink': () => ({ json: { uplink: null } }),
    'GET /api/servers': () => ({ json: { name: named, servers: listed } }),
  });
  serversStore.set({ name: named, servers, loaded: true });
  return render(<Section />);
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url}`);
const bodyOf = (call: string) => calls.find((c) => `${c.method} ${c.url}` === call)?.body;
const statuses = () => screen.queryAllByRole('status').map((s) => s.textContent).join(' ');

beforeEach(() => { history.replaceState(null, '', '/'); });
afterEach(() => {
  closeServerForm();
  serverKeysStore.set({ keys: {} });
  uplinkStore.set({ row: null, loaded: false });
  setPageEmbed(null, false, []);
  serversStore.set({ servers: [], loaded: false });
  vi.unstubAllGlobals();
});

function fill() {
  type('Name', 'Work station');
  type('Address', 'http://box.example:8787');
}

describe('adding', () => {
  it('tests the address first, then saves; an empty icon takes the name\'s initials and the first unused colour', async () => {
    mount([row(A, { color: TOPIC_COLORS[0].id })]);
    fill();
    await press('Test and add');
    expect(writes()).toEqual(['POST /api/servers/test', 'POST /api/servers']);
    expect(bodyOf('POST /api/servers/test')).toEqual({ url: 'http://box.example:8787' });
    expect(bodyOf('POST /api/servers')).toEqual({ name: 'Work station', letters: 'WS', url: 'http://box.example:8787', color: TOPIC_COLORS[1].id });
    expect((screen.getByLabelText('Name') as HTMLInputElement).value, 'the form is empty again').toBe('');
  });

  it('a typed login goes with the test and the save', async () => {
    mount([]);
    fill();
    type(/^User/, 'tester');
    type(/^Password/, 'pw-1');
    await press('Test and add');
    for (const call of ['POST /api/servers/test', 'POST /api/servers']) expect(bodyOf(call).login).toEqual({ user: 'tester', password: 'pw-1' });
  });

  it('a failed test saves nothing and says why; "Add anyway" then saves without another test', async () => {
    mount([], { 'POST /api/servers/test': () => ({ json: { result: { state: 'unreachable', detail: 'timed out' } } }) });
    fill();
    await press('Test and add');
    expect(writes()).toEqual(['POST /api/servers/test']);
    expect(statuses()).toContain('timed out');
    await press('Add anyway');
    expect(writes()).toEqual(['POST /api/servers/test', 'POST /api/servers']);
  });

  it('a change to the form makes the finding out of date, and with it "Add anyway"', async () => {
    mount([], { 'POST /api/servers/test': () => ({ json: { result: { state: 'not_cc', detail: null } } }) });
    fill();
    await press('Test and add');
    expect(screen.getByRole('button', { name: 'Add anyway' })).toBeTruthy();
    type('Address', 'http://other.example');
    expect(screen.queryByRole('button', { name: 'Add anyway' })).toBeNull();
  });

  it('an address the browser would refuse still reaches the server, whose refusal says what is needed', async () => {
    mount([], { 'POST /api/servers/test': () => ({ status: 400, json: { error: 'raw text', code: 'SERVER_URL_INVALID' } }) });
    type('Address', 'workstation');
    await press('Test and add');
    expect(statuses()).toContain('starting with http:// or https://');
  });

  it('a refused save keeps what was typed, and says it in the user\'s words', async () => {
    mount([], { 'POST /api/servers': (_b, url) => (url.endsWith('/test') ? { json: OK } : { status: 409, json: { error: 'raw text', code: 'SERVER_URL_TAKEN' } }) });
    fill();
    await press('Test and add');
    expect(statuses()).toContain('already has this address');
    expect((screen.getByLabelText('Address') as HTMLInputElement).value).toBe('http://box.example:8787');
  });
});

const KEY = `cck_${'k'.repeat(43)}`;
const dialsIn = (id: string, name: string) => row(id, { name, url: null, state: 'unreachable', detail: 'it is not connected' });
/** POST answers with a key and puts the server on the list. */
const addsWithKey: Record<string, Route> = {
  'POST /api/servers': (body, url) => {
    if (url !== '/api/servers') return { json: OK };
    const server = dialsIn(B, body.name);
    listed = [...listed, server];
    return { status: 201, json: { server, key: KEY } };
  },
};
const answers = () => within(screen.getByRole('radiogroup', { name: 'Who opens the connection?' })).getAllByRole('radio');
const choose = (i: 0 | 1) => fireEvent.click(answers()[i]!);
const itemOf = (id: string) => document.querySelector<HTMLElement>(`[data-server="${id}"]`);
const keyIn = (id: string, name: string) => (within(itemOf(id)!).queryByRole('textbox', { name: `Key for ${name}` }) as HTMLInputElement | null)?.value;
const confirm = async (name: string) => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name })); await settle(); };

describe('a server that opens the connection itself', () => {
  it('adding one sends its name, letters and colour alone, without a test, whatever was typed as address and login before', async () => {
    mount([row(A, { color: TOPIC_COLORS[0].id })], addsWithKey);
    fill();
    type(/^User/, 'tester');
    type(/^Password/, 'pw-1');
    choose(1);
    expect([screen.queryByLabelText('Address'), screen.queryByLabelText(/^User/)]).toEqual([null, null]);
    await press('Add and get a key');
    expect(writes()).toEqual(['POST /api/servers']);
    expect(bodyOf('POST /api/servers')).toEqual({ name: 'Work station', letters: 'WS', color: TOPIC_COLORS[1].id, dialsIn: true });
    expect((screen.getByLabelText('Name') as HTMLInputElement).value, 'the form is empty again').toBe('');
  });

  it('this cc opens the connection unless chosen otherwise; the other answer is "The new server" until it has a name, then that name', () => {
    mount([]);
    const names = () => answers().map((a) => a.closest('label')!.textContent!.trim());
    expect(answers().map((a) => a.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(names()).toEqual([OWN, 'The new server']);
    type('Name', 'Laptop');
    expect(names()).toEqual([OWN, 'Laptop']);
  });

  it('a refused one keeps what was typed and the answer chosen, and shows no key', async () => {
    mount([], { 'POST /api/servers': () => ({ status: 400, json: { error: 'raw text', code: 'SERVER_NAME_INVALID' } }) });
    type('Name', 'Laptop');
    choose(1);
    await press('Add and get a key');
    expect(statuses()).toContain('Enter a name');
    expect([(screen.getByLabelText('Name') as HTMLInputElement).value, answers()[1]!.getAttribute('aria-checked')]).toEqual(['Laptop', 'true']);
    expect(serverKeysStore.get().keys).toEqual({});
  });

  it('its key shows in its own row and takes the focus, is still there after leaving the section, and is gone after Done', async () => {
    const view = mount([row(A, { name: 'Lab' })], addsWithKey);
    type('Name', 'Laptop');
    choose(1);
    await press('Add and get a key');
    expect([keyIn(B, 'Laptop'), screen.getAllByRole('textbox', { name: /^Key for/ })]).toEqual([KEY, [expect.anything()]]);
    expect(itemOf(B)!.contains(document.activeElement)).toBe(true);
    expect(itemOf(B)!.textContent, 'the steps fit a computer with a connection and one without').toMatch(/On Laptop.*"Set up".*"Edit" if it is already set up.*opens Workbench in a browser on Laptop.*"Connect" or "Save and connect"/);
    view.unmount();
    render(<Section />);
    expect(keyIn(B, 'Laptop')).toBe(KEY);
    screen.getByRole('button', { name: 'Done' }).focus();
    await press('Done');
    expect(document.activeElement, 'the focus stays in the row').toBe(screen.getByRole('button', { name: 'New key for Laptop' }));
    expect(screen.queryByRole('textbox', { name: /^Key for/ })).toBeNull();
    expect(serverKeysStore.get().keys).toEqual({});
  });

  it('removing it forgets a key still shown; the question says that its computer keeps trying, which one with an address does not', async () => {
    mount([row(A, { name: 'Lab' })], { ...addsWithKey, [`DELETE /api/servers/${B}`]: () => { listed = listed.filter((s) => s.id !== B); return { json: { ok: true } }; } });
    type('Name', 'Laptop');
    choose(1);
    await press('Add and get a key');
    await press('Remove Lab');
    expect(screen.getByRole('dialog').textContent).not.toContain('keeps trying');
    await confirm('Cancel');
    await press('Remove Laptop');
    expect(screen.getByRole('dialog').textContent).toContain('keeps trying to connect');
    await confirm('Remove');
    expect([itemOf(B), serverKeysStore.get().keys]).toEqual([null, {}]);
  });

  it('a new key is asked for first: Cancel sends nothing; then the new one replaces the one shown', async () => {
    const NEW = `cck_${'n'.repeat(43)}`;
    mount([], { [`POST /api/servers/${B}/key`]: () => ({ json: { key: NEW } }), ...addsWithKey });
    type('Name', 'Laptop');
    choose(1);
    await press('Add and get a key');
    const before = writes().length;
    await press('New key for Laptop');
    await confirm('Cancel');
    expect(writes()).toHaveLength(before);
    expect(keyIn(B, 'Laptop')).toBe(KEY);
    await press('New key for Laptop');
    await confirm('Make a new key');
    expect(writes().slice(before)).toEqual([`POST /api/servers/${B}/key`]);
    expect(keyIn(B, 'Laptop')).toBe(NEW);
  });

  it('a refused new key says so and shows none', async () => {
    mount([dialsIn(B, 'Laptop')], { [`POST /api/servers/${B}/key`]: () => { listed = []; return { status: 404, json: { error: 'x', code: 'SERVER_NOT_FOUND' } }; } });
    await press('New key for Laptop');
    await confirm('Make a new key');
    expect(statuses()).toContain('no longer on the list');
    expect([itemOf(B), serverKeysStore.get().keys]).toEqual([null, {}]);
  });

  it('editing it offers no question, address or login, and saves without them or a test', async () => {
    mount([dialsIn(B, 'Laptop')]);
    await press('Edit Laptop');
    const form = within(screen.getByRole('form', { name: 'Edit server' }));
    expect([form.queryByRole('radiogroup', { name: 'Who opens the connection?' }), form.queryByLabelText('Address'), form.queryByLabelText(/^User/)]).toEqual([null, null, null]);
    type('Name', 'Notebook');
    fireEvent.click(form.getByRole('button', { name: 'Save' }));
    await settle();
    expect(writes()).toEqual([`PATCH /api/servers/${B}`]);
    expect(bodyOf(`PATCH /api/servers/${B}`)).toEqual({ name: 'Notebook', letters: B.slice(2, 4), color: 'teal' });
    expect(screen.getByRole('form', { name: 'Add server' })).toBeTruthy();
  });
});

describe('editing', () => {
  const lab = row(A, { name: 'Lab', hasLogin: true });

  it.each([
    ['Keep the stored login', undefined],
    ['Remove it', null],
    ['Replace it', { user: 'new', password: 'pw-2' }],
  ])('a stored login: "%s" sends %j', async (choice, login) => {
    mount([lab]);
    await press('Edit Lab');
    fireEvent.click(screen.getByRole('radio', { name: choice }));
    if (login) { type(/^User/, 'new'); type(/^Password/, 'pw-2'); }
    await press('Test and save');
    for (const call of ['POST /api/servers/test', `PATCH /api/servers/${A}`]) {
      const body = bodyOf(call);
      expect('login' in body, call).toBe(login !== undefined);
      expect(body.login).toEqual(login);
    }
    expect(bodyOf('POST /api/servers/test').id).toBe(A);
  });

  it('keeping the stored login is the default, and no field ever holds it', async () => {
    mount([lab]);
    await press('Edit Lab');
    expect(screen.getByRole('radio', { name: 'Keep the stored login' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Replace it' }));
    expect((screen.getByLabelText(/^Password/) as HTMLInputElement).value).toBe('');
  });

  it('the edit in progress survives leaving the section', async () => {
    const view = mount([lab]);
    await press('Edit Lab');
    type('Name', 'Lab two');
    view.unmount();
    render(<ServersSection />);
    expect(screen.getByRole('form', { name: 'Edit server' })).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Lab two');
  });

  it('Edit moves to the form, which is below the list; adding takes no focus by itself', async () => {
    mount([lab]);
    expect(document.activeElement).toBe(document.body);
    await press('Edit Lab');
    expect(document.activeElement).toBe(screen.getByRole('form', { name: 'Edit server' }));
  });

  it('while a test runs the form takes no change, no second test and no Cancel, and keeps the focus', async () => {
    const test = held();
    mount([lab], { 'POST /api/servers/test': () => test.answer });
    await press('Edit Lab');
    screen.getByLabelText('Name').focus();
    await press('Test and save');
    type('Name', 'Changed');
    fireEvent.submit(screen.getByRole('form', { name: 'Edit server' }));
    await press('Cancel');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Lab');
    expect(writes()).toEqual(['POST /api/servers/test']);
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    test.release({ json: { result: { state: 'unreachable', detail: null } } });
    await settle();
    expect(statuses()).toContain('Nothing answers');
    type('Name', 'Changed');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value, 'and it takes changes again').toBe('Changed');
  });

  it('a second test that connects drops the finding of the first, also when the save is then refused', async () => {
    const answers = ['unreachable', 'ok'];
    mount([lab], {
      'POST /api/servers/test': () => ({ json: { result: { state: answers.shift(), detail: null } } }),
      [`PATCH /api/servers/${A}`]: () => ({ status: 400, json: { error: 'raw text', code: 'SERVER_NAME_INVALID' } }),
    });
    await press('Edit Lab');
    await press('Test and save');
    expect(screen.getByRole('button', { name: 'Save anyway' })).toBeTruthy();
    await press('Test and save');
    expect(statuses()).toContain('Enter a name');
    expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();
  });

  it('a save moves the focus from the form to Edit on that server\'s row', async () => {
    mount([lab, row(B, { name: 'Pi' })]);
    await press('Edit Lab');
    screen.getByLabelText('Name').focus();
    await press('Test and save');
    expect(screen.getByRole('form', { name: 'Add server' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit Lab' }));
  });

  it('Cancel drops the edit and brings the empty form back, with the focus on Edit on that server\'s row', async () => {
    mount([lab]);
    await press('Edit Lab');
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await press('Cancel');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit Lab' }));
    expect(screen.getByRole('form', { name: 'Add server' })).toBeTruthy();
    expect(writes()).toEqual([]);
  });
});

// Invariant: the answer to a test or a save only ever affects the form it was asked for, and nothing typed is lost to it.
describe('while a test or a save runs', () => {
  const lab = row(A, { name: 'Lab' });
  const pi = row(B, { name: 'Pi' });
  const AWAY = { json: { result: { state: 'unreachable', detail: null } } };
  const name = () => (screen.getByLabelText('Name') as HTMLInputElement).value;

  it('Edit on another server is refused: the form under test stays as typed and gets its own answer, and then Edit works', async () => {
    const test = held();
    mount([lab, pi], { 'POST /api/servers/test': () => test.answer });
    render(<ToastHost />);
    await press('Edit Lab');
    type('Name', 'Lab two');
    await press('Test and save');
    await press('Edit Pi');
    expect(name()).toBe('Lab two');
    expect(await screen.findByText(/^A test or save is still running/)).toBeTruthy();
    test.release(AWAY);
    await settle();
    expect([name(), statuses()]).toEqual(['Lab two', expect.stringContaining('Nothing answers')]);
    await press('Edit Pi');
    expect(name()).toBe('Pi');
    expect(statuses()).not.toContain('Nothing answers');
  });

  it.each([
    ['nothing answers', AWAY],
    ['a cc answers', { json: OK }],
    ['the test is refused', { status: 400, json: { error: 'x', code: 'SERVER_URL_INVALID' } }],
  ])('the server under test is removed: its late answer (%s) saves nothing and leaves the form opened after it alone, also while that one is tested', async (_name, answer) => {
    const tests = [held(), held()];
    let asked = 0;
    mount([lab, pi], { 'POST /api/servers/test': () => tests[asked++].answer, [`DELETE /api/servers/${A}`]: () => { listed = [pi]; return { json: { ok: true } }; } });
    await press('Edit Lab');
    await press('Test and save');
    await press('Remove Lab');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await settle();
    fill();
    await press('Test and add');
    tests[0].release(answer);
    await settle();
    expect([name(), statuses()], 'still the new form, still under its own test').toEqual(['Work station', 'Checking…']);
    expect(writes()).toEqual(['POST /api/servers/test', `DELETE /api/servers/${A}`, 'POST /api/servers/test']);
    tests[1].release(AWAY);
    await settle();
    expect([name(), statuses()]).toEqual(['Work station', expect.stringContaining('Nothing answers')]);
  });

  it('a save answered after its form is gone still updates the list and leaves the new form open as typed', async () => {
    const save = held();
    mount([lab, pi], { [`PATCH /api/servers/${A}`]: () => save.answer, [`DELETE /api/servers/${A}`]: () => { listed = [pi]; return { json: { ok: true } }; } });
    await press('Edit Lab');
    await press('Test and save');
    await press('Remove Lab');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await settle();
    fill();
    listed = [row(B, { name: 'Pi renamed' })];
    save.release({ json: { ok: true } });
    await settle();
    expect(name()).toBe('Work station');
    expect(screen.getByRole('button', { name: 'Edit Pi renamed' })).toBeTruthy();
  });

  it.each([
    ['nothing answers', AWAY, ['Lab two', 'Nothing answers']],
    ['it is saved', { json: OK }, ['', '']],
  ] as const)('Settings left and opened again: the form is as typed and still under test, and gets the answer (%s)', async (_name, answer, [left, said]) => {
    const test = held();
    const view = mount([lab], { 'POST /api/servers/test': () => test.answer, [`PATCH /api/servers/${A}`]: ({ name: n }) => { listed = [row(A, { name: n })]; return { json: { ok: true } }; } });
    await press('Edit Lab');
    type('Name', 'Lab two');
    await press('Test and save');
    view.unmount();
    act(() => manageServers());
    render(<ServersSection />);
    expect([name(), statuses()]).toEqual(['Lab two', 'Checking…']);
    test.release(answer);
    await settle();
    expect(name()).toBe(left);
    expect(statuses()).toContain(said);
    if (!left) expect(screen.getByRole('button', { name: 'Edit Lab two' }), 'the list has the saved name').toBeTruthy();
  });
});

describe('the list', () => {
  const rows = () => within(screen.getByRole('list', { name: 'Servers' })).getAllByRole('listitem');

  it('a row tells the address, the live state, and only that a login is stored', () => {
    mount([row(A, { name: 'Lab', hasLogin: true, state: 'outdated' }), row(B, { name: 'Pi' })]);
    expect(rows()[0].textContent).toContain('Lab');
    expect(rows()[0].textContent).toContain(`http://${A}.example`);
    expect(rows()[0].textContent).toMatch(/Too old.*Login stored/);
    expect(rows()[1].textContent).toContain('Connected');
    expect(rows()[1].textContent).not.toContain('Login stored');
  });

  it('a server without an address has its name and state, and can be moved, edited, given a new key and removed; one with an address has no key', () => {
    mount([dialsIn(A, 'Lab'), row(B, { name: 'Pi' })]);
    const item = within(screen.getAllByRole('listitem')[0]!);
    expect(item.getByText('Lab')).toBeTruthy();
    expect(item.getByText('Offline')).toBeTruthy();
    expect(screen.getAllByRole('listitem')[0]!.textContent).not.toMatch(/null|http/);
    expect(item.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Move Lab up', 'Move Lab down', 'Edit Lab', 'New key for Lab', 'Remove Lab']);
    expect(screen.getByRole('button', { name: 'Edit Pi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New key for Pi' })).toBeNull();
  });

  it('order: a move sends the whole new order; the ends go no further', async () => {
    mount([row(A, { name: 'Lab' }), row(B, { name: 'Pi' })]);
    const off = (name: string) => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
    expect([off('Move Lab up'), off('Move Lab down'), off('Move Pi up'), off('Move Pi down')]).toEqual([true, false, false, true]);
    await press('Move Lab down');
    expect(bodyOf('PUT /api/servers/order')).toEqual({ ids: [B, A] });
    expect(rows().map((r) => r.getAttribute('data-server'))).toEqual([B, A]);
  });

  it('order: refused because the list changed, it says so and shows the list as it is', async () => {
    mount([row(A, { name: 'Lab' }), row(B, { name: 'Pi' })], { 'PUT /api/servers/order': () => { listed = [row(B, { name: 'Pi' })]; return { status: 409, json: { error: 'x', code: 'SERVER_ORDER_MISMATCH' } }; } });
    await press('Move Lab down');
    expect(statuses()).toContain('The list changed');
    expect(rows()).toHaveLength(1);
  });

  it('remove: asked first; "Cancel" keeps the server, "Remove" deletes it', async () => {
    mount([row(A, { name: 'Lab' })], { [`DELETE /api/servers/${A}`]: () => { listed = []; return { json: { ok: true } }; } });
    await press('Remove Lab');
    expect(screen.getByRole('dialog').textContent).toContain('unsent text');
    await press('Cancel');
    expect(writes()).toEqual([]);
    await press('Remove Lab');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await settle();
    expect(writes()).toEqual([`DELETE /api/servers/${A}`]);
    expect(screen.queryByRole('list', { name: 'Servers' })).toBeNull();
  });

  it('remove: a refusal is shown and the server stays', async () => {
    mount([row(A, { name: 'Lab' })], { [`DELETE /api/servers/${A}`]: () => ({ status: 500, json: { error: 'disk full' } }) });
    await press('Remove Lab');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await settle();
    expect(statuses()).toContain('disk full');
    expect(rows()).toHaveLength(1);
  });

  it('an address that leads back here is said so by this cc\'s name, on its row and when it is tested', async () => {
    mount([row(A, { name: 'Loop', state: 'self' })], { 'POST /api/servers/test': () => ({ status: 409, json: { error: 'raw text', code: 'SERVER_IS_SELF' } }) });
    expect(rows()[0].textContent).toContain(`Leads back to ${OWN}`);
    fill();
    await press('Test and add');
    expect(statuses()).toContain(`leads back to ${OWN}`);
  });
});

describe('the own name', () => {
  const field = () => screen.getByRole('textbox', { name: 'Own name' }) as HTMLInputElement;
  const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
  const write = (value: string) => fireEvent.change(field(), { target: { value } });

  it('the field holds the name; Save sends what was typed, and waits for a change', async () => {
    mount([]);
    expect([field().value, save().disabled]).toEqual([OWN, true]);
    write('Desk');
    await press('Save');
    expect(bodyOf('PUT /api/servers/name')).toEqual({ name: 'Desk' });
    expect([field().value, save().disabled, serversStore.get().name]).toEqual(['Desk', true, 'Desk']);
  });

  it('emptied, it is saved as empty and comes back as the name it started with', async () => {
    mount([]);
    write('Desk');
    await press('Save');
    write('');
    await press('Save');
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ name: 'Desk' }, { name: '' }]);
    expect(field().value).toBe(OWN);
  });

  it('a change from another browser shows at once, but never over what is being typed', async () => {
    mount([]);
    const stop = startServerList();
    await settle();
    const elsewhere = async (name: string) => { named = name; act(() => { bus.dispatchEvent(new CustomEvent('servers')); }); await settle(); };
    await elsewhere('Attic');
    expect(field().value).toBe('Attic');
    write('Des');
    await elsewhere('Cellar');
    expect(field().value).toBe('Des');
    stop();
  });

  it('while it saves the field takes no change and keeps the focus; a refusal keeps the text and says why', async () => {
    const answer = held();
    mount([], { 'PUT /api/servers/name': () => answer.answer });
    write('Desk');
    field().focus();
    await press('Save');
    fireEvent.submit(screen.getByRole('form', { name: 'Own name' }));
    expect([field().readOnly, document.activeElement, writes()]).toEqual([true, field(), ['PUT /api/servers/name']]);
    answer.release({ status: 400, json: { error: 'raw text', code: 'SERVER_NAME_INVALID' } });
    await settle();
    expect([field().value, field().readOnly, save().disabled]).toEqual(['Desk', false, false]);
    expect(statuses()).toContain('Enter a name');
  });

  it('nothing to fill in before the list is read', () => {
    serversStore.set({ servers: [], loaded: false });
    render(<ServersSection />);
    expect(screen.queryByRole('textbox', { name: 'Own name' })).toBeNull();
  });

  it('inside another cc\'s page it is this cc\'s own name, and the text names both: the bar is the other\'s', async () => {
    const view = mount([]);
    const intro = () => screen.getByText(/one of your other ccs/).textContent;
    expect(intro()).toContain(`opened from ${OWN}`);
    expect(intro()).not.toContain('not this list');
    view.unmount();
    const host = frameAs('?view=server');
    const stop = startServerPage();
    host.deliver({ cc: 1, type: 'serverView', shown: true, name: 'Lab', portal: 'Desk', menu: false, bar: null });
    render(<ServersSection />);
    expect(intro()).toMatch(new RegExp(`servers of Desk, not this list. Open ${OWN} `));
    expect(field().value).toBe(OWN);
    write('Attic');
    await press('Save');
    expect(writes()).toEqual(['PUT /api/servers/name']);
    act(() => stop());
    unframe();
  });
});
