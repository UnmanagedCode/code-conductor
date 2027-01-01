import * as React from 'react';
import { Markdown } from '@/components/Markdown';
import { themeStore } from '@/app/theme';
import { useStore } from '@/state/createStore';
import { appUrl } from '@shared/appUrl';
import { json, errText } from './api';
import { Status } from './ui';
import { infoImageName, type InfoPage, type LibraryEntry } from './pluginLogic';

type Load = { state: 'loading' } | { state: 'page'; page: InfoPage } | { state: 'failed'; message: string };

const infoPath = (id: string) => `/api/plugins/library/${encodeURIComponent(id)}/info`;

// Beside the list, and alone in a pane with room, a tall screenshot fits the view whole; on a phone it keeps the full
// width, where it is readable.
const PAGE = 'text-sm leading-relaxed break-words @min-[40rem]/details:[&_img]:max-h-[calc(var(--section-height)*0.75)] in-data-plugin-frame:[&_img]:max-h-[calc(var(--section-height)*0.75)]';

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
  return <Markdown text={load.page.markdown} imageSrc={imageSrc} sections className={PAGE} />;
}

/** The plugin's info page, laid out by the width it gets. `entry` is null for a plugin that is not in the library. */
export function PluginInfo({ entry }: { entry: LibraryEntry | null }) {
  return (
    <div className="@container/info min-w-0 max-w-[90rem]">
      {entry?.infoBranch
        ? <InfoPageBody key={entry.infoBranch} id={entry.id} />
        : <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No info page yet</p>}
    </div>
  );
}
