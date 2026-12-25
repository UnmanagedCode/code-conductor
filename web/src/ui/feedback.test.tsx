// Toasts with an action, and a toast clicked while a modal is open underneath.
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast as sonnerToast } from 'sonner';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { ToastHost, toast } from '@/ui/feedback';
import { settle } from '@/test/settle';

afterEach(() => { act(() => { sonnerToast.dismiss(); }); });

const toastEl = () => document.querySelector<HTMLElement>('[data-sonner-toast]');

describe('a toast with an action', () => {
  it('shows the button; a click runs the action once and the toast leaves', async () => {
    // Invariant: the action reaches the rendered toast as a button, and taking it dismisses the toast.
    const onClick = vi.fn();
    render(<ToastHost />);
    act(() => { toast.success('Saved', undefined, { action: { label: 'Switch', onClick } }); });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toastEl()).toBeNull());
  });
});

describe('a click on a toast while a modal is open', () => {
  function Modal() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button data-testid="outside">page</button>
        <Sheet open={open} onOpenChange={setOpen}><SheetContent><SheetTitle>Navigation</SheetTitle></SheetContent></Sheet>
        <ToastHost />
      </>
    );
  }
  /** A pointer press and its click, as Radix's outside-click detection reads them. */
  async function press(el: HTMLElement) {
    await act(async () => { fireEvent.pointerDown(el); });
    await act(async () => { fireEvent.click(el); });
    await settle();
  }
  const sheet = () => document.querySelector('[data-slot="sheet-content"]');

  it('leaves the sheet open, while the same gesture elsewhere closes it', async () => {
    // Invariant: a toast lies above the modal, so a click on it is not a click outside the modal.
    render(<Modal />);
    act(() => { toast.info('Saved'); });
    await settle();
    expect(toastEl(), 'fixture: the toast shows').not.toBeNull();
    await press(toastEl()!);
    expect(sheet()).not.toBeNull();
    await press(document.querySelector<HTMLElement>('[data-testid="outside"]')!);
    expect(sheet(), 'positive control: an outside click closes the sheet').toBeNull();
  });
});
