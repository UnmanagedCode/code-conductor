import * as React from 'react';
import { CheckIcon, PlusIcon } from 'lucide-react';
import { ALL_SCOPE, OTHER_SCOPE, type Scope } from '@shared/topics';
import { waitingElsewhere, type ScopeCounts } from '@shared/needsYou';
import type { TopicsDoc } from '@shared/wireRows';
import { LogoTile } from '@/components/logo/Logo';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { openTopicDialog } from '@/features/dialogs/api';
import { useMediaQuery, TOUCH_PRIMARY_QUERY } from '@/lib/useMediaQuery';
import { cn } from '@/lib/utils';
import { useViewOnly } from '@/state/viewOnly';
import { setScope } from './store';
import { TopicBadge } from './TopicBadge';

type Props = { topics: TopicsDoc; scope: Scope; counts: Record<Scope, ScopeCounts> };

const countsLine = (c: ScopeCounts | undefined) => `${c?.waiting ?? 0} waiting · ${c?.running ?? 0} running`;

/** The header's scope title and subtitle for a topic or Other scope; null on All, which keeps the app's own. */
export function scopeHeading({ topics, scope, counts }: Props): { title: string; subtitle: string } | null {
  if (scope === ALL_SCOPE) return null;
  const name = scope === OTHER_SCOPE ? 'Other' : topics.topics.find((t) => t.id === scope)?.name ?? 'Other';
  return { title: name, subtitle: countsLine(counts[scope]) };
}

/** The scope rows (All, each topic, Other once a topic exists) and New topic; arrow keys, Home and End move between them. */
function TopicList({ topics, scope, counts, touch, onPick, onNew }: Props & { touch: boolean; onPick: (s: Scope) => void; onNew: (() => void) | null }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = [...ref.current!.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: (i + 1) % items.length, ArrowUp: (i - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    items[to]?.focus();
  };
  const rows: { key: Scope; name: string; face: React.ReactNode }[] = [
    { key: ALL_SCOPE, name: 'All topics', face: <LogoTile className="size-[26px] shrink-0" /> },
    ...topics.topics.map((t) => ({ key: t.id, name: t.name, face: <TopicBadge topic={t} className="size-[26px] rounded-lg text-[10px]" /> })),
    ...(topics.topics.length > 0 ? [{ key: OTHER_SCOPE, name: 'Other', face: <TopicBadge topic="other" className="size-[26px] rounded-lg text-[10px]" /> }] : []),
  ];
  const rowClass = cn('flex w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left outline-none hover:bg-accent focus-visible:bg-accent', touch ? 'min-h-13' : 'min-h-11');
  return (
    <div ref={ref} role="menu" aria-label="Topics" onKeyDown={onKeyDown} className="grid grid-cols-1 gap-0.5">
      {rows.map(({ key, name, face }) => {
        const active = key === scope;
        return (
          <button key={key} type="button" role="menuitemradio" aria-checked={active} data-scope={key} onClick={() => onPick(key)} className={rowClass}>
            {face}
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium break-words">{name}</span>
              <span className="block text-[11px] text-muted-foreground">{countsLine(counts[key])}</span>
            </span>
            {active && <CheckIcon aria-hidden className="size-4 shrink-0 text-primary" />}
          </button>
        );
      })}
      {onNew && (
        <>
          <div role="separator" className="my-1 border-t border-dashed" />
          <button type="button" role="menuitem" onClick={onNew} className={rowClass} data-topic-new>
            <span aria-hidden className="grid size-[26px] shrink-0 place-items-center rounded-lg border border-dashed border-primary text-primary"><PlusIcon className="size-4" /></span>
            <span className="text-sm font-medium text-primary">New topic</span>
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The header's left tile and the topic scope switcher it opens: the logo on All, the topic's badge otherwise, dotted
 * with the waiting count outside the scope. A popover on a pointer-primary device, a bottom sheet on a touch-primary
 * one (TOUCH_PRIMARY_QUERY).
 */
export function TopicSwitcher(props: Props) {
  const { topics, scope, counts } = props;
  const viewOnly = useViewOnly();
  const touch = useMediaQuery(TOUCH_PRIMARY_QUERY);
  const [open, setOpen] = React.useState(false);
  const noteId = React.useId();
  const elsewhere = waitingElsewhere(counts, scope);
  const topic = topics.topics.find((t) => t.id === scope);
  const pick = (s: Scope) => { setScope(s); setOpen(false); };
  const onNew = viewOnly ? null : () => { setOpen(false); openTopicDialog(null); };
  const list = <TopicList {...props} touch={touch} onPick={pick} onNew={onNew} />;
  const trigger = (
    <button
      type="button"
      aria-label="Switch topic"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-describedby={elsewhere > 0 ? noteId : undefined}
      onClick={touch ? () => setOpen(true) : undefined}
      className="relative size-8 shrink-0 rounded-[9px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-topic-switcher
    >
      {scope === ALL_SCOPE ? <LogoTile className="size-8" /> : <TopicBadge topic={topic ?? 'other'} className="size-8 rounded-[9px] text-[11px]" />}
      {elsewhere > 0 && (
        <>
          <span aria-hidden className="absolute -top-1.5 -right-1.5 h-[18px] min-w-[18px] rounded-full bg-warning px-1 text-center text-[10px] leading-[18px] font-bold text-black/75 ring-2 ring-sidebar" data-topic-dot>{elsewhere}</span>
          <span id={noteId} className="sr-only">{elsewhere} waiting in other topics</span>
        </>
      )}
    </button>
  );
  if (touch) {
    return (
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="bottom" className="max-h-[85dvh] gap-1 overflow-y-auto rounded-t-2xl p-2 pb-[max(env(safe-area-inset-bottom,0px),0.5rem)]" data-topic-sheet>
            <SheetTitle className="px-2 pt-1 text-sm">Topics</SheetTitle>
            <SheetDescription className="sr-only">Pick the topic the sidebar shows.</SheetDescription>
            {list}
          </SheetContent>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className="max-h-(--radix-popover-content-available-height) w-[300px] max-w-(--radix-popover-content-available-width) overflow-y-auto p-1"
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).querySelector<HTMLElement>('[aria-checked="true"]')?.focus(); }}
        data-topic-popover
      >
        {list}
      </PopoverContent>
    </Popover>
  );
}
