// Stands in the content area for a server whose page cannot show.
import * as React from 'react';
import { LoaderCircleIcon, PencilIcon, RotateCwIcon } from 'lucide-react';
import type { ServerRow } from '@shared/wireRows';
import { Button } from '@/components/ui/button';
import { useViewOnly } from '@/state/viewOnly';
import { editServer } from './actions';
import { testServer } from './api';
import type { PaneState } from './frames';
import { MenuBar } from './MenuBar';
import { paneText } from './texts';

const stillAway = (cause: string | null) => (cause ? `Still not available: ${cause}` : 'Still not available.');

export function ServerPane({ server, state }: { server: ServerRow; state: PaneState }) {
  const viewOnly = useViewOnly();
  const { title, text, retry, edit } = paneText(server, state);
  const [result, setResult] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  // Only tells the user: main checks by itself and the page opens on what it finds.
  async function check() {
    setBusy(true);
    setResult('Checking…');
    try {
      const found = await testServer({ id: server.id });
      setResult(found.state === 'ok' ? 'It answers. Opening…' : stillAway(found.detail));
    } catch (e) {
      setResult(stillAway(e instanceof Error ? e.message : String(e)));
    } finally { setBusy(false); }
  }

  return (
    <div className="absolute inset-0 flex bg-background" data-server-pane={state}>
      {/* No list to open here, so on a phone the bar stands beside the message. */}
      <MenuBar className="md:hidden" />
      <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center">
        {!text && <LoaderCircleIcon aria-hidden className="size-6 animate-spin text-muted-foreground" />}
        <h1 className="max-w-full text-base font-semibold break-words">{title}</h1>
        {text && <p className="max-w-[48ch] text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{text}</p>}
        {!viewOnly && (retry || edit) && (
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            {retry && <Button variant="outline" disabled={busy} onClick={() => void check()}><RotateCwIcon /> Retry</Button>}
            {edit && <Button variant="outline" onClick={() => editServer(server)}><PencilIcon /> Edit server</Button>}
          </div>
        )}
        <p role="status" className="min-h-5 max-w-full text-sm text-muted-foreground [overflow-wrap:anywhere]">{result}</p>
      </main>
    </div>
  );
}
