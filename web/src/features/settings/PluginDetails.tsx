import * as React from 'react';
import { ExternalLinkIcon } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Markdown } from '@/components/Markdown';
import { focusContent } from '@/lib/modalFocus';
import { themeStore } from '@/app/theme';
import { useStore } from '@/state/createStore';
import { appUrl } from '@shared/appUrl';
import { json, errText } from './api';
import { LogBox, Status } from './ui';
import { infoImageName, repoHref, type InfoPage, type LibraryEntry } from './pluginLogic';

type Note = { text: string; error?: boolean } | null;
type Load = { state: 'loading' } | { state: 'page'; page: InfoPage } | { state: 'failed'; message: string };

const infoPath = (id: string) => `/api/plugins/library/${encodeURIComponent(id)}/info`;

/** The entry's info page, read from the plugin's repo when it mounts. */
function InfoPageBody({ id }: { id: string }) {
  const [load, setLoad] = React.useState<Load>({ state: 'loading' });
  const theme = useStore(themeStore, (s) => s.resolved);
  React.useEffect(() => {
    let current = true;
    const show = (next: Load) => { if (current) setLoad(next); };
    json<InfoPage>(infoPath(id)).then((page) => show({ state: 'page', page }), (e) => show({ state: 'failed', message: errText(e) }));
    return () => { current = false; };
  }, [id]);
  const page = load.state === 'page' ? load.page : null;
  const imageSrc = React.useCallback((src: string) => {
    const name = page && infoImageName(src, page.images, theme);
    return name ? appUrl(`${infoPath(id)}/images/${encodeURIComponent(name)}?v=${page.commit}`) : null;
  }, [id, page, theme]);
  if (load.state === 'loading') return <Status text="Loading…" />;
  if (load.state === 'failed') return <Status text={load.message} tone="error" />;
  return <Markdown text={load.page.markdown} imageSrc={imageSrc} className="break-words" />;
}

function DetailsBody({ entry, actions, log, note }: { entry: LibraryEntry; actions: React.ReactNode; log: string; note: Note }) {
  // A note from before the dialog opened is about something else.
  const [noteAtOpen] = React.useState(note);
  const href = repoHref(entry.repo);
  return (
    <>
      <DialogHeader className="shrink-0 pr-6">
        <DialogTitle className="leading-snug break-words">{entry.name}</DialogTitle>
        {entry.description && <DialogDescription className="break-words">{entry.description}</DialogDescription>}
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto" data-details-body>
        {entry.infoBranch
          ? <InfoPageBody key={entry.infoBranch} id={entry.id} />
          : <p className="text-sm text-muted-foreground">No info page yet</p>}
      </div>
      <div className="shrink-0 space-y-2 border-t pt-3" data-details-footer>
        {href
          ? <a className="inline-flex max-w-full items-center gap-1 text-xs break-all text-primary hover:underline" href={href} target="_blank" rel="noopener noreferrer">{entry.repo} <ExternalLinkIcon className="size-3 shrink-0" /></a>
          : <div className="font-mono text-xs break-all text-muted-foreground">{entry.repo}</div>}
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
        <LogBox text={log} className="max-h-24" />
        {note !== noteAtOpen && <Status text={note?.text} tone={note?.error ? 'error' : 'muted'} className="max-h-24 overflow-y-auto" />}
      </div>
    </>
  );
}

/** A library entry's Details: its info page between a fixed header and a footer with the card's own `actions`. */
export function PluginDetailsDialog({ entry, onClose, ...body }: { entry: LibraryEntry | null; onClose: () => void; actions: React.ReactNode; log: string; note: Note }) {
  return (
    <Dialog open={!!entry} onOpenChange={(o) => { if (!o) onClose(); }}>
      {entry && (
        <DialogContent className="flex flex-col overflow-hidden sm:max-w-3xl" data-dialog="plugin-details" onOpenAutoFocus={focusContent} {...(entry.description ? {} : { 'aria-describedby': undefined })}>
          <DetailsBody key={entry.id} entry={entry} {...body} />
        </DialogContent>
      )}
    </Dialog>
  );
}
