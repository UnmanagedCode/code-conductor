import * as React from 'react';
import { ExternalLinkIcon, LoaderCircleIcon, TriangleAlertIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useStore } from '@/state/createStore';
import { json, errText } from './api';
import { LogBox, Status } from './ui';
import { backendLocalOnly, contributions, exitSummary, isUsable, localOnlyParts, repoHref, setupFailed, setupLine, versionLabel, type PluginRow, type PluginSetup } from './pluginLogic';
import { headerActions, isInstalled, mainAction, statuses, type PluginItem, type PluginStatus } from './pluginItems';
import { PENDING_LABEL, pluginsStore, setAutoStart, switchVersion } from './pluginsStore';
import { ActionButton, useRunningOn } from './PluginControls';
import { PluginInfo } from './PluginInfo';
import { PluginTile } from './PluginMark';
import { useArrangement } from './useArrangement';
import { useKeepFocus } from './useKeepFocus';

const BADGE: Record<PluginStatus['tone'], 'success' | 'info' | 'secondary' | 'warning' | 'destructive'> = { success: 'success', info: 'info', muted: 'secondary', warning: 'warning', destructive: 'destructive' };
const WRAP = 'min-w-0 [overflow-wrap:anywhere]';
const OUTPUT = 'cursor-pointer text-xs text-destructive pointer-coarse:py-2';
// What takes the focus is scrolled clear of the strip, whichever element scrolls. Not in the strip: it would scroll away from itself.
const CLEAR_OF_STRIP = '[&_:is(a,button,input,select,summary,[tabindex]):not([data-plugin-strip]_*)]:scroll-mt-[calc(var(--strip-height,0px)+0.5rem)]';

const Pending = ({ text }: { text: string }) => <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><LoaderCircleIcon className="size-3.5 animate-spin" /> {text}</span>;

/** cc runs this plugin's backend, so it has a version to run, a log and an auto-start. */
const hasLocalBackend = (row: PluginRow) => !!row.hasBackend && !backendLocalOnly(row);
const isManaged = (row: PluginRow) => isUsable(row) && !!row.enabled && hasLocalBackend(row);

type LogView = { text: string; exists: boolean } | { error: string } | null;

/** A backend's stdout+stderr file: the current run's tail, or the previous run's, fetched when asked for. */
function BackendLog({ id, column }: { id: string; column: boolean }) {
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState<LogView>(null);
  const seq = React.useRef(0);
  const load = async (file: 'current' | 'previous') => {
    const mine = ++seq.current;
    setView(null);
    let next: LogView;
    try { next = await json<{ text: string; exists: boolean }>(`/api/plugins/${id}/log${file === 'previous' ? '?file=previous' : ''}`); }
    catch (e) { next = { error: errText(e) }; }
    if (mine === seq.current) setView(next);
  };
  return (
    <>
      {/* Wide enough for both buttons: a second line would push Log up as it is pressed. */}
      <div className={cn('flex flex-wrap items-center gap-2 self-end', !column && '@min-[17rem]/details:col-span-2')}>
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => { const next = !open; setOpen(next); if (next) void load('current'); else seq.current++; }}>Log</Button>
        {open && <Button size="sm" variant="outline" onClick={() => void load('previous')}>Previous run</Button>}
      </div>
      {open && view && (
        <div className="col-span-full -mt-2 min-w-0">
          {'error' in view
            ? <Status text={view.error} tone="error" />
            : view.text ? <LogBox text={view.text} /> : <div className="text-xs text-muted-foreground">No output</div>}
        </div>
      )}
    </>
  );
}

/**
 * A setup that is not complete, with its output and the way to run it again. While this page's own re-run of the project
 * is in progress the loaded `setup` may be the previous run's, and the run's output is in the strip above.
 */
function SetupNotice({ item, setup, libraryLoaded }: { item: PluginItem; setup: PluginSetup; libraryLoaded: boolean }) {
  const running = useRunningOn(item) === 'setup';
  const inProgress = running || setup.state === 'running';
  // Only a loaded 'running' record carries the command and start time of the run under way.
  const text = running && setup.state !== 'running' ? 'Setup is running' : setupLine(setup)!;
  return (
    <div className={`space-y-2 ${WRAP}`} data-setup={inProgress ? 'running' : setup.state}>
      {inProgress
        ? <div className="text-sm text-muted-foreground">{text}</div>
        : <Status text={text} tone="error" />}
      {!inProgress && setup.tail && (
        <details><summary className={OUTPUT}>Setup output</summary><LogBox text={setup.tail} className="mt-1" /></details>
      )}
      {item.owner && (running || setup.state !== 'running') && (item.setup
        ? <ActionButton item={item} action="setup" />
        : libraryLoaded && <div className="text-xs text-muted-foreground">The library no longer has a setup command for this plugin, so you can't run it here.</div>)}
    </div>
  );
}

function Notices({ item, libraryLoaded }: { item: PluginItem; libraryLoaded: boolean }) {
  const { row, entry } = item;
  if (!row) {
    if (!entry?.installed || item.rowsUnknown) return null;
    return <Status className={WRAP} tone="error" text={`cc found no plugin in the project ${entry.installedAs}.`} />;
  }
  const localOnly = Array.isArray(row.localOnly) ? row.localOnly : [];
  const parts = [
    !!row.errors?.length && <Status key="errors" text={row.errors.join('; ')} tone="error" />,
    !!row.warnings?.length && <Status key="warnings" text={row.warnings.join('; ')} tone="muted" />,
    row.enabled && localOnly.length > 0 && (
      <div key="local" className="flex items-start gap-1.5 text-sm" title="These parts only work on the machine cc runs on" data-local-only>
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <span className="min-w-0">This plugin's project is on {row.system}, so these don't work: {localOnlyParts(localOnly).join(', ')}</span>
      </div>
    ),
    row.setup && (setupFailed(row) || row.setup.state === 'running') && <SetupNotice key="setup" item={item} setup={row.setup} libraryLoaded={libraryLoaded} />,
    row.crashTail && (
      <details key="crash"><summary className={OUTPUT}>Crash output</summary><LogBox text={row.crashTail} className="mt-1" /></details>
    ),
  ].filter(Boolean);
  return parts.length ? <div className={`space-y-3 ${WRAP}`} data-plugin-notices>{parts}</div> : null;
}

/** The progress or the result of an action on this plugin, kept in view while the page under it scrolls. */
function Strip({ item }: { item: PluginItem }) {
  const { running, outcomes, live } = useStore(pluginsStore, (s) => s);
  const key = item.keys.find((k) => k === running?.key) ?? item.keys.find((k) => outcomes[k]);
  const ref = React.useRef<HTMLDivElement>(null);
  const shown = key !== undefined;
  // Its height grows with the output, and CLEAR_OF_STRIP needs it on an element around what it covers.
  React.useLayoutEffect(() => {
    const strip = ref.current;
    const around = strip?.parentElement;
    if (!strip || !around) return;
    const measure = () => around.style.setProperty('--strip-height', `${strip.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => { observer.disconnect(); around.style.removeProperty('--strip-height'); };
  }, [shown]);
  if (!shown) return null;
  const inProgress = key === running?.key;
  const outcome = outcomes[key];
  return (
    <div ref={ref} className="sticky top-0 z-10 mb-4 space-y-2 border-b bg-background pb-4 pt-1" data-plugin-strip>
      <Status className={WRAP} text={inProgress ? `${running!.what}…` : outcome.text} tone={inProgress ? 'muted' : outcome.tone} />
      {inProgress
        ? <LogBox text={live[key] ?? ''} className="max-h-40" />
        : outcome.tail && (
          <details open className="rounded-lg border"><summary className="cursor-pointer px-3 py-2 text-xs font-medium">Install output</summary><LogBox text={outcome.tail} className="max-h-40 rounded-none" /></details>
        )}
    </div>
  );
}

function AutoStart({ row, item }: { row: PluginRow; item: PluginItem }) {
  const busy = useStore(pluginsStore, (s) => s.busy);
  const saving = useRunningOn(item) === 'autostart';
  return (
    <>
      {/* Under the buttons where they wrap, so that none of them is left alone on a line. */}
      <Label className="min-h-8 text-xs @max-[40rem]/details:order-1 font-normal text-muted-foreground" title="Start this plugin when cc starts">
        <Switch checked={row.autoStart === true} disabled={busy} aria-label={`Auto-start ${row.name}`} onCheckedChange={(on) => setAutoStart(row, on)} />
        Auto-start
      </Label>
      {saving && <span className="@max-[40rem]/details:order-1"><Pending text={PENDING_LABEL.autostart} /></span>}
    </>
  );
}

const MAIN = 'main';
function Actions({ item }: { item: PluginItem }) {
  const main = mainAction(item);
  return headerActions(item).map((action) => (
    <ActionButton
      // One element whatever the main action is, so the focus stays on it when the action changes what it offers.
      key={action === main ? MAIN : action}
      data-main-action={action === main || undefined}
      item={item}
      action={action}
      variant={action === 'disable' ? 'ghost' : action === main && action !== 'stop' ? 'default' : 'outline'}
      className={action === 'disable' ? 'text-muted-foreground' : undefined}
    />
  ));
}

/** `long` takes two columns where there are any. */
const Fact = ({ name, long = false, className, children }: { name: string; long?: boolean; className?: string; children: React.ReactNode }) => (
  <div className={cn('min-w-0', long && '@min-[17rem]/details:col-span-2', className)}><dt className="text-xs text-muted-foreground">{name}</dt><dd className="text-sm [overflow-wrap:anywhere]">{children}</dd></div>
);
const Under = ({ children }: { children: React.ReactNode }) => <div className="text-xs text-muted-foreground">{children}</div>;

/** The repo, broken after a slash where it does not fit. */
const RepoText = ({ repo }: { repo: string }) => repo.split(/(?<=\/)(?=[^/])/).map((part, i) => <React.Fragment key={i}>{i > 0 && <wbr />}{part}</React.Fragment>);

/** What the plugin runs from: the choice for one cc runs, and what runs now. */
function RunsFrom({ row, item }: { row: PluginRow; item: PluginItem }) {
  const busy = useStore(pluginsStore, (s) => s.busy);
  const worktrees = useStore(pluginsStore, (s) => s.worktrees[row.project]) ?? [];
  const switching = useRunningOn(item) === 'version';
  const active = row.activeVersion?.type === 'worktree' && worktrees.includes(row.activeVersion.name) ? row.activeVersion.name : null;
  return (
    <div className="space-y-1">
      {isManaged(row) ? (
        <NativeSelect
          size="sm"
          className="pointer-coarse:h-9"
          aria-label={`Active version of ${row.name}`}
          title={`Runs from ${active === null ? 'main' : `worktree ${active}`}. Choose main or one of the project's worktrees.`}
          disabled={busy}
          value={active === null ? 'main' : `worktree:${active}`}
          onChange={(e) => switchVersion(row, e.target.value === 'main' ? null : e.target.value.slice('worktree:'.length))}
        >
          <option value="main">main</option>
          {worktrees.map((w) => <option key={w} value={`worktree:${w}`}>worktree {w}</option>)}
        </NativeSelect>
      ) : versionLabel(row)}
      {switching && <Pending text={PENDING_LABEL.version} />}
      {row.state === 'ready' && <Under>running {versionLabel(row)}{row.gitHead ? ` @ ${row.gitHead.slice(0, 7)}` : ''}</Under>}
    </div>
  );
}

/** `column`: they have a narrow one of their own; else they use the width they get, so that what follows starts soon. */
function Facts({ item, column }: { item: PluginItem; column: boolean }) {
  const { row, entry } = item;
  const contribs = row ? contributions(row) : [];
  const href = entry && repoHref(entry.repo);
  const project = row?.project ?? (entry?.installed ? entry.installedAs : null);
  // A setup that is not complete offers its run in its own notice.
  const setupHere = item.setup && !(row && (setupFailed(row) || row.setup?.state === 'running'));
  const version = isInstalled(item) && (
    <Fact key="version" name="Version">{row?.version || 'unknown'}{entry?.installed && !entry.updateAvailable && <Under>Up to date</Under>}</Fact>
  );
  const runsFrom = row && <Fact key="runs-from" name="Runs from" long={!column}><RunsFrom row={row} item={item} /></Fact>;
  const projectFact = project && (
    <Fact key="project" name="Project">{project}{row?.manifestSource?.type === 'worktree' && <Under>found in worktree {row.manifestSource.name}</Under>}</Fact>
  );
  const port = row?.state === 'ready' && !!row.port && <Fact key="port" name="Port">{row.port}</Fact>;
  return (
    <aside className="min-w-0 space-y-6" aria-label={`Facts about ${item.name}`}>
      {(contribs.length > 0 || !!row?.conventions?.length) && (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold">Adds to your sessions</h4>
          <div className="flex flex-wrap gap-1.5">{contribs.map((c) => <Badge key={c} variant="outline" className="max-w-full min-w-0 shrink text-left font-normal whitespace-normal [overflow-wrap:anywhere]">{c}</Badge>)}</div>
          {!!row?.conventions?.length && (
            <ul className="space-y-2 text-sm">
              {row.conventions.map((c) => (
                <li key={c.name} className={WRAP}><div>{c.hasScaffold ? `${c.name} · setup steps` : c.name}</div><Under>{c.description}</Under></li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="space-y-3">
        <h4 className="text-sm font-semibold">Technical</h4>
        {/* The log's buttons are cells of the facts' grid, beside the last fact where there is room. */}
        <div className={cn('grid grid-cols-1 gap-3', !column && '@min-[17rem]/details:grid-cols-2 @min-[29rem]/details:grid-cols-3 @min-[42rem]/details:grid-cols-4')}>
          <dl className="contents">
            {/* Stacked, the order is one in which facts of one and of two columns fill the lines of two, three and four. */}
            {column ? [version, runsFrom, projectFact, port] : [runsFrom, version, projectFact]}
            {entry && (
              <Fact name="Repository" long={!column}>
                {href
                  ? <a className="inline-flex max-w-full items-start gap-1 text-primary hover:underline pointer-coarse:py-1.5" href={href} target="_blank" rel="noopener noreferrer"><span className={WRAP}><RepoText repo={entry.repo} /></span> <ExternalLinkIcon className="mt-1 size-3 shrink-0" /></a>
                  : <RepoText repo={entry.repo} />}
              </Fact>
            )}
            {row && hasLocalBackend(row) && !!row.exits?.length && <Fact name="Last exit" long={!column}>{exitSummary(row.exits[0])}</Fact>}
            {!column && port}
            {setupHere && <Fact name="Setup" className={column ? undefined : '@min-[17rem]/details:@max-[21rem]/details:col-span-2'}><ActionButton item={item} action="setup" variant="outline" className="mt-1" /></Fact>}
          </dl>
          {row && hasLocalBackend(row) && isUsable(row) && <BackendLog id={row.id} column={column} />}
        </div>
      </div>
    </aside>
  );
}

/**
 * One plugin's details, laid out by the width of the `@container/details` around it. `missing` says why the library's
 * part is not there.
 */
export function PluginPane({ item, missing }: { item: PluginItem; missing: string[] }) {
  const headingId = React.useId();
  const ref = React.useRef<HTMLElement>(null);
  const libraryLoaded = useStore(pluginsStore, (s) => !!s.library);
  const { row, entry } = item;
  const keep = useKeepFocus(
    () => true,
    () => ref.current?.querySelector<HTMLElement>('[data-main-action]') ?? ref.current?.querySelector<HTMLElement>('[data-plugin-heading]'),
  );
  const known = libraryLoaded || !!entry;
  const arrangement = useArrangement(ref, isInstalled(item));
  const column = arrangement === 'column';
  // Keyed, so that a change of order moves them and nothing in them is lost.
  const info = known ? <PluginInfo key="info" entry={entry} /> : column && <div key="info" />;
  const facts = <Facts key="facts" item={item} column={column} />;
  return (
    <article ref={ref} aria-labelledby={headingId} className={cn('min-w-0 @4xl/details:px-3 @4xl/details:py-2', CLEAR_OF_STRIP)} data-plugin-details {...keep}>
      <header className="pb-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <PluginTile item={item} large />
          <div className="min-w-0 flex-1 basis-40 space-y-1">
            <h3 id={headingId} tabIndex={-1} data-plugin-heading className={`text-xl leading-tight font-semibold tracking-tight outline-none ${WRAP}`}>{item.name}</h3>
            <div className="flex flex-wrap gap-1.5">{statuses(item).map((s) => <Badge key={s.label} variant={BADGE[s.tone]}>{s.label}</Badge>)}</div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {row && isManaged(row) && <AutoStart row={row} item={item} />}
            <Actions item={item} />
          </div>
        </div>
      </header>
      <Strip item={item} />
      <div className="space-y-4 border-b pb-5">
        {(entry?.description || known) && <p className={`max-w-prose pt-1 text-sm text-muted-foreground ${WRAP}`}>{entry?.description || 'No description yet.'}</p>}
        {!isInstalled(item) && <p className="text-sm text-muted-foreground">It is enabled as soon as it is installed.</p>}
        {missing.map((text) => <Status key={text} className={WRAP} text={text} tone="error" />)}
        <Notices item={item} libraryLoaded={libraryLoaded} />
      </div>
      <div className={cn('grid gap-8 pt-6', column ? 'grid-cols-[minmax(0,1fr)_18rem]' : 'grid-cols-1')}>
        {arrangement === 'facts-first' ? [facts, info] : [info, facts]}
      </div>
    </article>
  );
}
