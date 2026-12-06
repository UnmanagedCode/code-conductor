// The touch-primary rule (TOUCH_PRIMARY_QUERY): the switcher opens as a bottom sheet only when the device's primary
// pointer is touch, and as a popover otherwise — a touchscreen laptop and a coarse pointer that can hover included.
// No surface shows a key hint; conductor rows are draggable only off touch.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { settle } from '@/test/settle';
import { stubMediaFeatures, type MediaFeatures } from '@/test/mediaFeatures';
import type { TopicsDoc } from '@shared/wireRows';
import { TooltipProvider } from '@/components/ui/tooltip';
import { uiStore } from '@/app/ui';
import { conductor, conductorRowOf, seed } from '@/test/sidebarFleet';
import { TopicSwitcher } from './TopicSwitcher';
import { scopeStore, setTopicsDoc } from './store';

vi.mock('@/app/controller', () => ({ selectInstance: vi.fn(), send: vi.fn(), refreshProjects: vi.fn(), refreshInstances: vi.fn() }));
vi.mock('@/app/sessionActions', () => ({
  loadSessions: vi.fn(async () => []), closeSession: vi.fn(), resumeSession: vi.fn(), persistSession: vi.fn(), removeWorktree: vi.fn(),
}));
vi.mock('@/features/views/AppSwitcher', () => ({ AppSwitcher: () => null }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

const { AppSidebar } = await import('@/features/sidebar/AppSidebar');

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const DOC: TopicsDoc = { topics: [A], members: {} };
const COUNTS = { all: { waiting: 0, running: 0 }, other: { waiting: 0, running: 0 }, [A.id]: { waiting: 0, running: 0 } };

const LAPTOP_TOUCHSCREEN: MediaFeatures = { hover: 'hover', pointer: 'fine', 'any-pointer': 'coarse', width: 1280 };
const PHONE: MediaFeatures = { hover: 'none', pointer: 'coarse', 'any-pointer': 'coarse', width: 390 };
const COARSE_HOVER: MediaFeatures = { hover: 'hover', pointer: 'coarse', 'any-pointer': 'coarse', width: 1024 };

async function openOn(features: MediaFeatures) {
  stubMediaFeatures(features);
  render(<TopicSwitcher topics={DOC} scope="all" counts={COUNTS} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch topic' })); });
  await settle();
  return screen.getByRole('menu', { name: 'Topics' });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('switcher surface by primary input', () => {
  it('a touchscreen laptop (fine primary pointer, coarse secondary) gets the popover and no key hints', async () => {
    // Invariant: any-pointer is not the rule — a laptop whose primary pointer is a trackpad keeps the desktop popover.
    const menu = await openOn(LAPTOP_TOUCHSCREEN);
    expect(menu.closest('[data-topic-popover]')).not.toBeNull();
    expect(document.querySelector('[data-topic-sheet]')).toBeNull();
    expect(document.querySelector('kbd')).toBeNull();
  });

  it('a phone (no hover, coarse primary pointer) gets the bottom sheet and no key hints', async () => {
    // Invariant: touch-primary means hover: none and pointer: coarse, and that opens the sheet.
    const menu = await openOn(PHONE);
    expect(menu.closest('[data-topic-sheet]')).not.toBeNull();
    expect(document.querySelector('[data-topic-popover]')).toBeNull();
    expect(document.querySelector('kbd')).toBeNull();
  });

  it('a coarse primary pointer that can hover gets the popover', async () => {
    // Invariant: both clauses are required — a coarse pointer alone does not make a device touch-primary.
    const menu = await openOn(COARSE_HOVER);
    expect(menu.closest('[data-topic-popover]')).not.toBeNull();
    expect(document.querySelector('[data-topic-sheet]')).toBeNull();
  });
});

describe('conductor row drag by primary input', () => {
  async function rowOn(features: MediaFeatures) {
    stubMediaFeatures(features);
    uiStore.set({ lens: 'conductors' });
    scopeStore.set({ scope: 'all' });
    setTopicsDoc(DOC);
    seed({ instances: [conductor('c')] });
    render(<TooltipProvider><AppSidebar /></TooltipProvider>);
    await settle();
    return conductorRowOf('c');
  }

  it('a touchscreen laptop keeps rows draggable', async () => {
    // Invariant: a secondary touch input does not take drag away from a pointer-primary device.
    expect((await rowOn(LAPTOP_TOUCHSCREEN)).getAttribute('draggable')).toBe('true');
  });

  it('a phone has no draggable rows', async () => {
    // Invariant: on a touch-primary device a press scrolls or opens; filing goes through the Conductor menu.
    expect((await rowOn(PHONE)).hasAttribute('draggable')).toBe(false);
  });
});
