// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A2 (the `lenses` option): one lens → no lens tabs and `/` cannot switch lens; projects included → the filter bar
// and `/` focusing it work; both → the page opens on the stored lens and a switch is in memory only (never saved).
import '@/test/browserHash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { uiStore } from '@/app/ui';
import { settle } from '@/test/settle';
import { endPage, mountPage } from './test/sidebarPage';

afterEach(endPage);

const LENS_KEY = 'code-conductor:sidebar-lens';
const slash = async () => { await act(async () => { fireEvent.keyDown(window, { key: '/' }); }); await settle(); };
const filterInput = () => document.querySelector('[data-filter-input]') as HTMLInputElement | null;

describe('lenses=conductors', () => {
  it('shows no lens tabs and no filter bar, and / switches nothing and focuses nothing', async () => {
    const save = vi.spyOn(localStorage, 'setItem');
    await mountPage('?view=sidebar&lenses=conductors', { lens: 'projects' });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(uiStore.get().lens, 'the single lens is in effect even over a stored projects choice').toBe('conductors');
    expect(document.querySelector('[data-conductor="cond-a"]'), 'the conductors list shows').not.toBeNull();
    await slash();
    expect(uiStore.get().lens).toBe('conductors');
    expect(filterInput()).toBeNull();
    expect(save.mock.calls.filter(([k]) => k === LENS_KEY)).toEqual([]);
  });
});

describe('lenses=projects', () => {
  it('shows no lens tabs but the filter bar, and / focuses the filter', async () => {
    const save = vi.spyOn(localStorage, 'setItem');
    await mountPage('?view=sidebar&lenses=projects');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(uiStore.get().lens).toBe('projects');
    expect(filterInput(), 'the filter bar shows').not.toBeNull();
    await slash();
    expect(document.activeElement).toBe(filterInput());
    expect(save.mock.calls.filter(([k]) => k === LENS_KEY)).toEqual([]);
  });
});

describe('both lenses (the default)', () => {
  it('opens on the stored lens and switches in memory without saving', async () => {
    const save = vi.spyOn(localStorage, 'setItem');
    await mountPage('?view=sidebar', { lens: 'projects' });
    expect(screen.getByRole('tab', { name: 'Projects' }).getAttribute('data-state')).toBe('active');
    await act(async () => { fireEvent.mouseDown(screen.getByRole('tab', { name: 'Conductors' })); });
    await settle();
    expect(uiStore.get().lens).toBe('conductors');
    expect(screen.getByRole('tab', { name: 'Conductors' }).getAttribute('data-state')).toBe('active');
    await slash();
    expect(uiStore.get().lens, '/ moves to projects').toBe('projects');
    expect(save.mock.calls.filter(([k]) => k === LENS_KEY)).toEqual([]);
  });

  it('control: outside the sidebar page a switch is saved', async () => {
    const save = vi.spyOn(localStorage, 'setItem');
    await mountPage('?view=sidebar', { framed: false });
    await act(async () => { fireEvent.mouseDown(screen.getByRole('tab', { name: 'Projects' })); });
    await settle();
    expect(save).toHaveBeenCalledWith(LENS_KEY, 'projects');
  });
});
