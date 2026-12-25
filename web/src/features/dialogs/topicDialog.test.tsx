// The topic dialog: New topic POSTs a name and a colour (the first unused by default), keeps the scope and toasts a
// Switch button, and files the conductor it was opened from; reopening starts fresh; Edit is prefilled and PATCHes only
// what changed; a refusal shows in the form.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { toast as sonnerToast } from 'sonner';

vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}), selectInstance: vi.fn(), send: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({ performProjectDelete: vi.fn(async () => {}), applySessionTitle: vi.fn(async () => 't') }));

import { DialogsHost } from './DialogsHost';
import { closeDialog, openTopicDialog } from './api';
import { scopeStore, setTopicsDoc, topicsStore } from '@/features/topics/store';
import { ToastHost } from '@/ui/feedback';
import { routeFetch, type Route, type RoutedCall } from '@/test/routeFetch';
import { settle } from '@/test/settle';

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const C = { id: 't_cccc', name: 'Gamma', color: 'violet' };
let calls: RoutedCall[];
let routes: Record<string, Route>;
const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url, c.body]);
const nameField = () => screen.getByLabelText('Topic name') as HTMLInputElement;
const swatch = (id: string) => screen.getByRole('radio', { name: id });
const checkedSwatch = () => screen.getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'true')?.getAttribute('aria-label');
const dialog = () => screen.queryByRole('dialog');
async function submit(label: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })); });
  await settle();
}

beforeEach(() => {
  routes = { 'GET /api/topics': () => ({ json: { topics: [A, B], members: {} } }) };
  calls = routeFetch(routes);
  scopeStore.set({ scope: 'all' });
  setTopicsDoc({ topics: [A, B], members: {} });
});
afterEach(() => { closeDialog('topic'); act(() => { sonnerToast.dismiss(); }); vi.unstubAllGlobals(); });

/** Serves POST /api/topics answering C, after which the document lists it. */
function serveCreate() {
  let created = false;
  routes['POST /api/topics'] = () => { created = true; return { status: 201, json: { topic: C } }; };
  routes['GET /api/topics'] = () => ({ json: { topics: created ? [A, B, C] : [A, B], members: {} } });
  routes['PUT /api/topics/members/'] = () => ({ json: { member: { topic: C.id, parked: false } } });
}
const renderHosts = () => render(<><DialogsHost /><ToastHost /></>);
/** Opens the dialog (from conductor `sid` when given), types `name` and submits. */
async function createFrom(sid?: string, name = 'Gamma') {
  act(() => openTopicDialog(null, sid));
  fireEvent.change(nameField(), { target: { value: name } });
  await submit('Create');
}
const toasts = () => [...document.querySelectorAll<HTMLElement>('[data-sonner-toast]')];
const toastTexts = () => toasts().map((t) => t.textContent ?? '');
const reads = () => calls.filter((c) => c.method === 'GET').length;
async function pressSwitch() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch' })); });
  await settle();
}

describe('New topic', () => {
  it('starts blank on the first unused colour, POSTs the name and picked colour, keeps the scope and closes', async () => {
    // Invariant: create sends {name, color}; the default colour skips those in use; creating does not change the scope.
    serveCreate();
    render(<DialogsHost />);
    act(() => openTopicDialog(null));
    expect(screen.getByRole('dialog', { name: 'New topic' })).toBeTruthy();
    expect(nameField().value).toBe('');
    expect(checkedSwatch()).toBe('pink');
    fireEvent.change(nameField(), { target: { value: 'Gamma' } });
    fireEvent.click(swatch('violet'));
    await submit('Create');
    expect(writes()).toEqual([['POST', '/api/topics', { name: 'Gamma', color: 'violet' }]]);
    expect(scopeStore.get().scope).toBe('all');
    expect(dialog()).toBeNull();
  });

  it.each(['all', 'other', A.id])('creating under scope %s leaves the scope as it was', async (scope) => {
    // Invariant: whichever scope was active stays active after a create.
    scopeStore.set({ scope });
    serveCreate();
    renderHosts();
    await createFrom();
    expect(writes().map((w) => w[0])).toEqual(['POST']);
    expect(scopeStore.get().scope).toBe(scope);
  });

  it('toasts the created topic by the name the server gave it, and Switch makes it the scope', async () => {
    // Invariant: the success toast names the stored topic (not the typed text) and its Switch action scopes to it.
    serveCreate();
    renderHosts();
    await createFrom(undefined, '  gamma  ');
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].getAttribute('data-type')).toBe('success');
    expect(toastTexts()[0]).toContain('"Gamma"');
    expect(scopeStore.get().scope).toBe('all');
    const before = reads();
    await pressSwitch();
    expect(scopeStore.get().scope).toBe(C.id);
    expect(reads(), 'a listed topic needs no refetch').toBe(before);
  });

  it('Switch on a topic deleted meanwhile refetches, keeps the scope and says it no longer exists', async () => {
    // Invariant: a topic the store does not list is reported gone only after a fetched document lacks it too.
    scopeStore.set({ scope: A.id });
    serveCreate();
    renderHosts();
    await createFrom();
    routes['GET /api/topics'] = () => ({ json: { topics: [A, B], members: {} } });
    act(() => setTopicsDoc({ topics: [A, B], members: {} }));
    const before = reads();
    await pressSwitch();
    expect(reads()).toBe(before + 1);
    expect(scopeStore.get().scope).toBe(A.id);
    expect(toastTexts().some((t) => t.includes('"Gamma" no longer exists'))).toBe(true);
  });

  it('Switch after the refresh that followed the create failed refetches and scopes to the topic', async () => {
    // Invariant: a store that missed the new topic is not proof of a deletion; the fetched document decides.
    serveCreate();
    const listing = routes['GET /api/topics'];
    routes['GET /api/topics'] = () => new Error('down');
    renderHosts();
    await createFrom();
    expect(topicsStore.get().doc.topics.map((t) => t.id), 'fixture: the store missed the topic').not.toContain(C.id);
    routes['GET /api/topics'] = listing;
    await pressSwitch();
    expect(scopeStore.get().scope).toBe(C.id);
    expect(topicsStore.get().doc.topics.map((t) => t.id), 'the fetched document reaches the store the sidebar reads').toContain(C.id);
    expect(toastTexts().some((t) => t.includes('no longer exists'))).toBe(false);
  });

  it('Switch whose refetch fails keeps the scope and says the topics could not be loaded', async () => {
    // Invariant: with no document to decide from, the scope stays and the error is the load, not a deletion.
    scopeStore.set({ scope: A.id });
    serveCreate();
    routes['GET /api/topics'] = () => new Error('down');
    renderHosts();
    await createFrom();
    await pressSwitch();
    expect(scopeStore.get().scope).toBe(A.id);
    const errors = toasts().filter((t) => t.getAttribute('data-type') === 'error');
    expect(errors.map((t) => t.querySelector('[data-title]')?.textContent)).toEqual(['Loading the topics failed']);
    expect(toastTexts().some((t) => t.includes('no longer exists'))).toBe(false);
  });

  it('opened from a conductor, Create files that conductor under the new topic and keeps the scope', async () => {
    // Invariant: the writes are exactly the create then that conductor's membership; the scope stays; the same toast.
    serveCreate();
    renderHosts();
    await createFrom('L');
    expect(writes()).toEqual([
      ['POST', '/api/topics', { name: 'Gamma', color: 'pink' }],
      ['PUT', '/api/topics/members/L', { topic: C.id }],
    ]);
    expect(dialog()).toBeNull();
    expect(scopeStore.get().scope).toBe('all');
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].getAttribute('data-type')).toBe('success');
    await pressSwitch();
    expect(scopeStore.get().scope).toBe(C.id);
  });

  it.each(['session not found', 'session not found.'])('a refused move (%s) closes the dialog and toasts the reason with the created topic, still switchable', async (reason) => {
    // Invariant: a failed move shows one error toast with the server's message (no doubled full stop) and the topic's
    // name; the topic is kept, not deleted, and Switch still works.
    serveCreate();
    routes['PUT /api/topics/members/'] = () => ({ status: 404, json: { error: reason, code: 'SESSION_NOT_FOUND' } });
    renderHosts();
    await createFrom('L');
    expect(dialog()).toBeNull();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].getAttribute('data-type')).toBe('error');
    expect(toasts()[0].querySelector('[data-title]')?.textContent).toBe('Moving the conductor failed');
    const description = toasts()[0].querySelector('[data-description]')?.textContent;
    expect(description).toContain('session not found. ');
    expect(description).not.toContain('..');
    expect(description).toContain('Topic "Gamma" was created.');
    expect(writes().map((w) => w[0])).toEqual(['POST', 'PUT']);
    expect(topicsStore.get().doc.topics.map((t) => t.id)).toContain(C.id);
    expect(scopeStore.get().scope).toBe('all');
    await pressSwitch();
    expect(scopeStore.get().scope).toBe(C.id);
  });

  it('a refused create from a conductor shows in the form and files nobody', async () => {
    // Guard (holds without the conductor argument too): a refused create moves nobody, toasts nothing and keeps the
    // dialog and the scope.
    serveCreate();
    routes['POST /api/topics'] = () => ({ status: 409, json: { error: 'a topic named "alpha" already exists', code: 'TOPIC_NAME_TAKEN' } });
    renderHosts();
    await createFrom('L', 'alpha');
    expect(screen.getByRole('alert').textContent).toContain('a topic named "alpha" already exists');
    expect(writes().map((w) => w[0])).toEqual(['POST']);
    expect(dialog()).not.toBeNull();
    expect(scopeStore.get().scope).toBe('all');
    expect(toasts()).toEqual([]);
  });

  it('a conductor from a cancelled dialog is not carried into the next one', async () => {
    // Invariant: the conductor belongs to one opening; a later open from the switcher moves nobody.
    serveCreate();
    renderHosts();
    act(() => openTopicDialog(null, 'L'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await createFrom();
    expect(writes().map((w) => w[0])).toEqual(['POST']);
    expect(scopeStore.get().scope).toBe('all');
  });

  it('reopening after a cancel starts from blank again', async () => {
    // Invariant: each open is a fresh form; nothing typed into a cancelled dialog survives.
    render(<DialogsHost />);
    act(() => openTopicDialog(null));
    fireEvent.change(nameField(), { target: { value: 'Draft' } });
    fireEvent.click(swatch('slate'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog()).toBeNull();
    act(() => openTopicDialog(null));
    expect(nameField().value).toBe('');
    expect(checkedSwatch()).toBe('pink');
    expect(writes()).toEqual([]);
  });

  it('a taken name shows the server\'s refusal in the form and keeps the dialog and the scope', async () => {
    // Invariant: a TOPIC_NAME_TAKEN refusal is shown to the user, not swallowed, and nothing else changes.
    routes['POST /api/topics'] = () => ({ status: 409, json: { error: 'a topic named "alpha" already exists', code: 'TOPIC_NAME_TAKEN' } });
    render(<DialogsHost />);
    act(() => openTopicDialog(null));
    fireEvent.change(nameField(), { target: { value: 'alpha' } });
    await submit('Create');
    expect(screen.getByRole('alert').textContent).toContain('a topic named "alpha" already exists');
    expect(dialog()).not.toBeNull();
    expect(scopeStore.get().scope).toBe('all');
  });
});

describe('Edit topic', () => {
  it('is prefilled from the topic and PATCHes only the changed field', async () => {
    // Invariant: edit opens on the topic's name and colour; a colour-only change sends {color} alone.
    routes['PATCH /api/topics/'] = () => ({ json: { topic: { ...A, color: 'blue' } } });
    render(<DialogsHost />);
    act(() => openTopicDialog(A.id));
    expect(screen.getByRole('dialog', { name: 'Edit topic Alpha' })).toBeTruthy();
    expect(nameField().value).toBe('Alpha');
    expect(checkedSwatch()).toBe('orange');
    fireEvent.click(swatch('blue'));
    await submit('Save');
    expect(writes()).toEqual([['PATCH', `/api/topics/${A.id}`, { color: 'blue' }]]);
    expect(dialog()).toBeNull();
  });

  it('a rename sends only the name, and saving with no change sends nothing', async () => {
    // Invariant: the PATCH carries exactly the edited fields; an untouched form closes without a request.
    routes['PATCH /api/topics/'] = () => ({ json: { topic: { ...B, name: 'Bravo' } } });
    render(<DialogsHost />);
    act(() => openTopicDialog(B.id));
    await submit('Save');
    expect(writes()).toEqual([]);
    expect(dialog()).toBeNull();
    act(() => openTopicDialog(B.id));
    fireEvent.change(nameField(), { target: { value: 'Bravo' } });
    await submit('Save');
    expect(writes()).toEqual([['PATCH', `/api/topics/${B.id}`, { name: 'Bravo' }]]);
  });
});

