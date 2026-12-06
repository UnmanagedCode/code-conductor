// The topic dialog: New topic POSTs a name and a colour (the first unused by default) and makes the new topic the
// scope; reopening starts fresh; Edit is prefilled and PATCHes only what changed; a refusal shows in the form.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/app/controller', () => ({ refreshProjects: vi.fn(async () => {}), refreshInstances: vi.fn(async () => {}), selectInstance: vi.fn(), send: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({ performProjectDelete: vi.fn(async () => {}), applySessionTitle: vi.fn(async () => 't') }));

import { DialogsHost } from './DialogsHost';
import { closeDialog, openTopicDialog } from './api';
import { scopeStore, setTopicsDoc } from '@/features/topics/store';
import { routeFetch, type Route, type RoutedCall } from '@/test/routeFetch';
import { settle } from '@/test/settle';

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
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
afterEach(() => { closeDialog('topic'); vi.unstubAllGlobals(); });

describe('New topic', () => {
  it('starts blank on the first unused colour, POSTs the name and picked colour, makes it the scope and closes', async () => {
    // Invariant: create sends {name, color}; the default colour skips those in use; the new topic becomes the active scope.
    const C = { id: 't_cccc', name: 'Gamma', color: 'violet' };
    routes['POST /api/topics'] = () => ({ status: 201, json: { topic: C } });
    routes['GET /api/topics'] = () => ({ json: { topics: [A, B, C], members: {} } });
    render(<DialogsHost />);
    act(() => openTopicDialog(null));
    expect(screen.getByRole('dialog', { name: 'New topic' })).toBeTruthy();
    expect(nameField().value).toBe('');
    expect(checkedSwatch()).toBe('pink');
    fireEvent.change(nameField(), { target: { value: 'Gamma' } });
    fireEvent.click(swatch('violet'));
    await submit('Create');
    expect(writes()).toEqual([['POST', '/api/topics', { name: 'Gamma', color: 'violet' }]]);
    expect(scopeStore.get().scope).toBe(C.id);
    expect(dialog()).toBeNull();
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

