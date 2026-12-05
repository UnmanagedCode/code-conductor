// The "Open with…" picker an `#open` link shows when two or more plugins are
// willing: a store-backed promise like confirmDialog. Mounted always in App, so
// it exists in focus mode and on a first click.
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { createStore, useStore } from '@/state/createStore';
import { PluginIcon } from '@/features/views/PluginIcon';
import { appLabel } from '@/features/views/plugins';
import type { LinkHandlerInfo } from '@shared/linkKinds';

export type ChooseHandlerOptions = { label: string; noun: string; handlers: LinkHandlerInfo[] };
type Pending = ChooseHandlerOptions & { resolve: (id: string | null) => void };
const pickerStore = createStore<{ pending: Pending | null }>({ pending: null });

function settle(id: string | null) {
  const p = pickerStore.get().pending;
  pickerStore.set({ pending: null });
  p?.resolve(id);
}

/** The picked handler's id, or null when the picker is cancelled or replaced. */
export function chooseHandler(opts: ChooseHandlerOptions): Promise<string | null> {
  return new Promise((resolve) => {
    settle(null);
    pickerStore.set({ pending: { ...opts, resolve } });
  });
}

/** Closes an open picker, which resolves null. */
export function closeHandlerPicker(): void {
  settle(null);
}

export function OpenWithHost() {
  const pending = useStore(pickerStore, (s) => s.pending);
  return (
    <Dialog open={!!pending} onOpenChange={(o) => { if (!o) settle(null); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Open {pending?.noun} with…</DialogTitle>
          <DialogDescription className="break-all">{pending?.label}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          {pending?.handlers.map((h, i) => (
            <Button key={h.id} variant="ghost" className="justify-start" autoFocus={i === 0} onClick={() => settle(h.id)}>
              <PluginIcon icon={h.icon} />
              {appLabel(h)}
            </Button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => settle(null)}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
