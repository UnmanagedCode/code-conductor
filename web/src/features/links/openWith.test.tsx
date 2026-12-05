// The "Open with…" picker: lists the given handlers by accessible name; a pick resolves its id; Cancel, Escape and a
// replacing picker resolve null.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { settle } from '@/test/settle';
import { chooseHandler, closeHandlerPicker, OpenWithHost } from './OpenWithHost';

const HANDLERS = [
  { id: 'a', name: 'Alpha Plugin', navLabel: null, icon: null },
  { id: 'b', name: 'Beta Plugin', navLabel: 'Beta', icon: 'package' },
];

afterEach(() => { act(() => closeHandlerPicker()); cleanup(); });

/** Renders the host and opens a picker; `choice` is the picker's promise (wrapped, so awaiting open() does not await it). */
async function open() {
  render(<OpenWithHost />);
  let choice!: Promise<string | null>;
  act(() => { choice = chooseHandler({ label: '/r/a.ts:3', noun: 'file', handlers: HANDLERS }); });
  await settle();
  return { choice };
}

describe('the Open with picker', () => {
  // Pins: the dialog names the noun and the label, and offers exactly the handlers, by their app label.
  it('lists the handlers by accessible name', async () => {
    await open();
    const dialog = await screen.findByRole('dialog', { name: 'Open file with…' });
    expect(dialog.textContent).toContain('/r/a.ts:3');
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names).toEqual(['Alpha Plugin', 'Beta', 'Cancel']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Alpha Plugin' }));
  });

  // Pins: a pick resolves the handler's id and closes the dialog.
  it('a pick resolves the id', async () => {
    const { choice } = await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Beta' }));
    expect(await choice).toBe('b');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Pins: Cancel resolves null.
  it('Cancel resolves null', async () => {
    const { choice } = await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await choice).toBeNull();
  });

  // Pins: Escape resolves null.
  it('Escape resolves null', async () => {
    const { choice } = await open();
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    expect(await choice).toBeNull();
  });

  // Pins: a newer picker, or closeHandlerPicker, resolves the older one null.
  it('a replacing picker or a close resolves null', async () => {
    const { choice: first } = await open();
    let second!: Promise<string | null>;
    act(() => { second = chooseHandler({ label: 'x', noun: 'file', handlers: HANDLERS }); });
    expect(await first).toBeNull();
    act(() => closeHandlerPicker());
    expect(await second).toBeNull();
  });
});
