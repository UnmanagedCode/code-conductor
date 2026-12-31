import * as React from 'react';
import { ExternalLinkIcon } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Markdown } from '@/components/Markdown';
import { themeStore } from '@/app/theme';
import { useStore } from '@/state/createStore';
import { appUrl } from '@shared/appUrl';
import { json, errText } from './api';
import { LogBox, Status } from './ui';
import { infoImageName, repoHref, type InfoPage, type LibraryEntry } from './pluginLogic';

type Note = { text: string; error?: boolean } | null;
type Load = { state: 'loading' } | { state: 'page'; page: InfoPage } | { state: 'failed'; message: string };

const infoPath = (id: string) => `/api/plugins/library/${encodeURIComponent(id)}/info`;

// From the desktop widths up a tall screenshot fits the view whole; on a phone it keeps the full width, where it is readable.
const PAGE = 'break-words sm:[&_img]:max-h-[65dvh]';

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
  return <Markdown text={load.page.markdown} imageSrc={imageSrc} className={PAGE} />;
}

function DetailsBody({ entry, actions, log, note, loadError, bodyRef }: { entry: LibraryEntry; bodyRef: React.Ref<HTMLDivElement>; actions: React.ReactNode; log: string; note: Note; loadError: string | null }) {
  // A note from before the dialog opened is about something else.
  const [noteAtOpen] = React.useState(note);
  const href = repoHref(entry.repo);
  return (
    <>
      <DialogHeader className="shrink-0 pr-6">
        <DialogTitle className="line-clamp-2 leading-snug break-words" title={entry.name}>{entry.name}</DialogTitle>
      </DialogHeader>
      {/* The description scrolls with the page: a long one would otherwise leave the page no room on a phone. */}
      <div
        ref={bodyRef}
        role="region"
        aria-label={`About ${entry.name}`}
        tabIndex={0}
        className="-mx-2 min-h-0 flex-1 space-y-4 overflow-y-auto rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        data-details-body
      >
        {entry.description && <DialogDescription className="break-words">{entry.description}</DialogDescription>}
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
        <Status text={loadError} tone="error" className="max-h-24 overflow-y-auto" />
      </div>
    </>
  );
}

/**
 * A library entry's Details: its info page between a fixed header and a footer with the card's own `actions`.
 * `returnFocus` names the control that takes the focus when it closes, unless something else has taken it.
 */
export function PluginDetailsDialog({ entry, onClose, returnFocus, ...body }: { entry: LibraryEntry | null; onClose: () => void; returnFocus: () => HTMLElement | null; actions: React.ReactNode; log: string; note: Note; loadError: string | null }) {
  const bodyRef = React.useRef<HTMLDivElement>(null);
  // The part that scrolls, not the dialog around it: PageDown, Space and the arrows act on what holds the focus.
  const focusBody = (e: Event) => { e.preventDefault(); bodyRef.current?.focus(); };
  const focusReturn = (e: Event) => {
    if (document.activeElement && document.activeElement !== document.body) return;
    e.preventDefault();
    returnFocus()?.focus();
  };
  return (
    <Dialog open={!!entry} onOpenChange={(o) => { if (!o) onClose(); }}>
      {entry && (
        <DialogContent className="flex flex-col overflow-hidden sm:max-w-[min(48rem,calc(100%-2rem))]" data-dialog="plugin-details" onOpenAutoFocus={focusBody} onCloseAutoFocus={focusReturn} {...(entry.description ? {} : { 'aria-describedby': undefined })}>
          <DetailsBody key={entry.id} entry={entry} bodyRef={bodyRef} {...body} />
        </DialogContent>
      )}
    </Dialog>
  );
}
