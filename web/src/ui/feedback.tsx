// App-wide confirmation dialog and toasts — the designed replacements for the
// browser's confirm() / alert(). `confirmDialog` resolves true/false; toasts
// come from sonner (<ToastHost/> is mounted once in App).
import * as React from 'react';
import { Toaster, toast as sonnerToast, type ToasterProps } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { createStore, useStore } from '@/state/createStore';
import { installToastFocus } from '@/ui/toastFocus';
import { VIEW_ONLY_MESSAGE } from '@shared/viewOnly';

export type ConfirmOptions = {
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
};

export type ToastAction = { label: string; onClick: () => void };

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };
const confirmStore = createStore<{ pending: Pending | null }>({ pending: null });

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    confirmStore.get().pending?.resolve(false);
    confirmStore.set({ pending: { ...opts, resolve } });
  });
}

function settle(ok: boolean) {
  const p = confirmStore.get().pending;
  confirmStore.set({ pending: null });
  p?.resolve(ok);
}

export function ConfirmHost() {
  const pending = useStore(confirmStore, (s) => s.pending);
  return (
    <Dialog open={!!pending} onOpenChange={(o) => { if (!o) settle(false); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          {/* A title can hold a name without spaces. */}
          <DialogTitle className="[overflow-wrap:anywhere]">{pending?.title}</DialogTitle>
          {pending?.description && (
            <DialogDescription asChild={typeof pending.description !== 'string'}>
              {typeof pending.description === 'string'
                ? <span className="whitespace-pre-line">{pending.description}</span>
                : <div>{pending.description}</div>}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => settle(false)}>{pending?.cancelLabel ?? 'Cancel'}</Button>
          <Button variant={pending?.destructive ? 'destructive' : 'default'} onClick={() => settle(true)} autoFocus>
            {pending?.confirmLabel ?? 'Continue'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** sonner's Toaster, with the keyboard focus handling of `installToastFocus`, usable over an open modal. */
export function ToastHost(props: ToasterProps) {
  const ref = React.useRef<HTMLElement>(null);
  React.useEffect(() => installToastFocus(ref.current!), []);
  return (
    // A modal under a toast reads a click on it as a click outside and closes; Radix skips one whose propagation stopped.
    <div className="contents" onClick={(e) => e.stopPropagation()}>
      {/* pointer-events-auto: a modal under the toast sets `pointer-events: none` on <body>. Every toast takes it, or a
          tap on one without it would fall through to a button on the toast stacked behind. */}
      <Toaster ref={ref} {...props} toastOptions={{ classNames: { toast: 'pointer-events-auto', actionButton: 'pointer-coarse:h-9!' } }} />
    </div>
  );
}

/** The one toast every view-only refusal shows (startViewOnlyNotice). */
export const VIEW_ONLY_TOAST_ID = 'view-only';

// A caller's own error toast for a view-only refusal (`toast.error(title, e.message)`) is
// dropped: the refusal's own toast has already fired, synchronously, inside refuse().
export const toast = {
  success: (title: string, description?: string, opts?: { action?: ToastAction }) =>
    // A toast with a button stays long enough to reach it.
    sonnerToast.success(title, { description, action: opts?.action, ...(opts?.action && { duration: 8000 }) }),
  error: (title: string, description?: string, opts?: { action?: ToastAction }) => {
    if (description === VIEW_ONLY_MESSAGE) return;
    sonnerToast.error(title, { description, duration: 8000, action: opts?.action });
  },
  info: (title: string, description?: string) => sonnerToast(title, { description }),
  /** A spinner toast that stays until `dismiss(id)`. */
  loading: (title: string): string | number => sonnerToast.loading(title),
  dismiss: (id: string | number) => { sonnerToast.dismiss(id); },
  warning: (title: string, description?: string, opts?: { id?: string }) => {
    if (description === VIEW_ONLY_MESSAGE && !opts?.id) return;
    sonnerToast.warning(title, { description, duration: 8000, ...opts });
  },
};
