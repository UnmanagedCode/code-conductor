// The servers' pages, over this cc's own: one iframe per server opened, kept
// mounted while hidden, and a message where the selected one cannot show.
import * as React from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import { useStore } from '@/state/createStore';
import { cn } from '@/lib/utils';
import { frameLoaded, framesStore, keyOf, paneOf, setFrameElement } from './frames';
import { selectedStore } from './places';
import { ServerPane } from './ServerPane';
import { serversStore } from './store';

/** Hidden, a page keeps its layout, scroll and focus, and nothing in it can be reached. `display: none` would report its content as zero-sized. */
export const HIDDEN_PAGE = 'invisible';

export function ServerFrames() {
  const selected = useStore(selectedStore, (s) => s.id);
  const servers = useStore(serversStore, (s) => s.servers);
  const { frames, ready } = useStore(framesStore, (s) => s);
  const server = servers.find((s) => s.id === selected) ?? null;
  const pane = server && paneOf(server, ready);

  // This cc's window-level keys (Settings' Escape, `/`, Alt+↑) act on a page the user cannot see now. React's own handlers sit below document.
  React.useEffect(() => {
    if (selected === null) return;
    const stop = (e: KeyboardEvent) => e.stopPropagation();
    document.addEventListener('keydown', stop);
    return () => document.removeEventListener('keydown', stop);
  }, [selected]);

  return (
    <>
      {/* In the order they were opened: moving an iframe in the DOM reloads it. */}
      {frames.map((f) => {
        const shown = server !== null && pane === null && f.key === keyOf(server);
        return (
          <iframe
            key={`${f.key} ${f.load}`}
            ref={(el) => { setFrameElement(f.key, el); }}
            src={f.src}
            title={servers.find((s) => s.id === f.id)?.name}
            onLoad={() => frameLoaded(f.key)}
            inert={!shown}
            className={cn('absolute inset-0 size-full border-0 bg-background', !shown && HIDDEN_PAGE)}
            data-server-frame={f.id}
          />
        );
      })}
      {server && pane && <ServerPane key={server.id} server={server} state={pane} />}
      {selected !== null && !server && (
        <div className="absolute inset-0 flex items-center justify-center bg-background text-muted-foreground"><LoaderCircleIcon className="size-5 animate-spin" /></div>
      )}
    </>
  );
}
