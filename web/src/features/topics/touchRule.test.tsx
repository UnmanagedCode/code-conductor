// The touch-primary rule (TOUCH_PRIMARY_QUERY): the switcher opens as a bottom sheet only when the device's primary
// pointer is touch, and as a popover otherwise — a touchscreen laptop and a coarse pointer that can hover included.
// No surface shows a key hint.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { settle } from '@/test/settle';
import { stubMediaFeatures, type MediaFeatures } from '@/test/mediaFeatures';
import type { TopicsDoc } from '@shared/wireRows';
import { TopicSwitcher } from './TopicSwitcher';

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
