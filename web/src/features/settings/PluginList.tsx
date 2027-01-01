import * as React from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useStore } from '@/state/createStore';
import { cn } from '@/lib/utils';
import { ATTENTION_KEY, mainAction, status, type GroupBy, type PluginGroup, type PluginItem } from './pluginItems';
import { pluginsStore, setQuery } from './pluginsStore';
import { ActionButton, useRunningOn } from './PluginControls';
import { PluginTile, StatusIcon } from './PluginMark';
import { useKeepFocus } from './useKeepFocus';

export const ROW = 'data-plugin-row';
// Where the list has room a row's action shows on hover and focus. Until then it is out of the flow, so the name has the
// whole row, and hidden by opacity, so it can still be focused. Without room it stands under the name and always shows:
// a row that grew on hover would move the ones below it.
const ON_HOVER = [
  '@min-[17rem]/list:absolute @min-[17rem]/list:right-2 @min-[17rem]/list:opacity-0 @min-[17rem]/list:disabled:opacity-0',
  '@min-[17rem]/list:group-hover/row:relative @min-[17rem]/list:group-hover/row:right-0 @min-[17rem]/list:group-hover/row:opacity-100 @min-[17rem]/list:group-hover/row:disabled:opacity-50',
  '@min-[17rem]/list:group-focus-within/row:relative @min-[17rem]/list:group-focus-within/row:right-0 @min-[17rem]/list:group-focus-within/row:opacity-100 @min-[17rem]/list:group-focus-within/row:disabled:opacity-50',
].join(' ');
const nameIn = (li: Element | null | undefined) => li?.querySelector<HTMLElement>('[data-plugin-name]') ?? null;
/** The name button of the row that shows `ident` inside `root`. */
export const rowName = (root: HTMLElement | null, ident: string): HTMLElement | null => nameIn(root?.querySelector(`[${ROW}="${CSS.escape(ident)}"]`));

function Row({ item, selected, tabStop, onSelect }: { item: PluginItem; selected: boolean; tabStop: boolean; onSelect: (item: PluginItem) => void }) {
  const statusId = React.useId();
  const shown = status(item);
  const action = mainAction(item);
  const running = useRunningOn(item);
  const tabIndex = tabStop ? 0 : -1;
  return (
    <li {...{ [ROW]: item.ident }} className={cn('group/row relative flex min-h-11 flex-wrap items-center gap-x-2.5 rounded-lg px-2 hover:bg-muted/60', selected && 'bg-muted hover:bg-muted')}>
      <PluginTile item={item} />
      <div className="relative min-w-0 flex-1 basis-16">
        {/* The button is as tall as the row, with the status lying on it: a finger's tap is scored by the button's own box, not by the ::after that covers the tile. */}
        <button
          type="button"
          data-plugin-name
          tabIndex={tabIndex}
          aria-current={selected || undefined}
          aria-describedby={statusId}
          title={item.name}
          onClick={() => onSelect(item)}
          className="block min-h-11 w-full min-w-0 cursor-pointer pt-1 pb-5 text-left text-sm leading-5 font-medium outline-none after:absolute after:inset-y-0 after:right-0 after:-left-[3.125rem] after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        >
          <span className="block truncate">{item.name}</span>
        </button>
        <div className="pointer-events-none absolute inset-x-0 bottom-1 flex items-center gap-1 text-xs text-muted-foreground" title={shown.label}>
          <StatusIcon status={shown} /><span id={statusId} className="truncate">{shown.label}</span>
        </div>
      </div>
      {action && (
        <ActionButton
          item={item}
          action={action}
          named
          tabIndex={tabIndex}
          variant={action === 'install' ? 'default' : 'outline'}
          onRun={() => onSelect(item)}
          className={cn('relative z-1 my-1', action !== 'install' && 'pointer-coarse:hidden', action !== 'install' && running !== action && ON_HOVER)}
        />
      )}
    </li>
  );
}

function GroupByButtons({ by, onChange }: { by: GroupBy; onChange: (by: GroupBy) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span aria-hidden className="text-sm text-muted-foreground">Group by</span>
      <div role="group" aria-label="Group by" className="inline-flex max-w-full flex-wrap rounded-lg bg-muted p-[3px]">
        {(['category', 'status'] as const).map((value) => (
          <Button key={value} size="sm" variant="ghost" aria-pressed={by === value} onClick={() => onChange(value)} className={cn('h-7 px-2.5 pointer-coarse:h-8', by === value ? 'bg-background shadow-sm hover:bg-background dark:bg-input/50 dark:hover:bg-input/50' : 'text-muted-foreground')}>
            {value === 'category' ? 'Category' : 'Status'}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** The plugins in groups, with the search and the grouping above them. `framed`: a pane of its own, which scrolls. */
export function PluginList({ groups, selected, by, framed, empty, onBy, onSelect }: {
  groups: PluginGroup[]; selected: string | null; by: GroupBy; framed: boolean;
  /** There are no plugins at all, so nothing was searched for. */
  empty: boolean;
  onBy: (by: GroupBy) => void; onSelect: (item: PluginItem) => void;
}) {
  const query = useStore(pluginsStore, (s) => s.query);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const [current, setCurrent] = React.useState<string | null>(null);
  const order = groups.flatMap((g) => g.items);
  const stop = (order.find((i) => i.ident === (current ?? selected)) ?? order[0])?.ident;
  const rowOf = (el: Element) => el.closest(`[${ROW}]`);
  const keep = useKeepFocus(
    (el) => { const ident = rowOf(el)?.getAttribute(ROW); return ident ? { ident, name: el.hasAttribute('data-plugin-name') } : null; },
    ({ ident, name }) => {
      const found = rowName(listRef.current, ident);
      return (name ? null : found && rowOf(found)?.querySelector<HTMLElement>('button:not([data-plugin-name])')) ?? found;
    },
  );
  const onKeyDown = (e: React.KeyboardEvent) => {
    const from = rowOf(e.target as Element);
    if (!from || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const rows = Array.from(listRef.current!.querySelectorAll(`[${ROW}]`));
    const at = rows.indexOf(from);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    nameIn(rows[to])?.focus();
  };
  const select = (item: PluginItem) => { setCurrent(item.ident); onSelect(item); };
  const searched = query.trim();
  return (
    <section aria-label="Plugins" className={cn('grid min-w-0 grid-cols-1', framed ? 'min-h-0 grid-rows-[auto_minmax(0,1fr)] border-r' : 'gap-4')}>
      <div className={cn('flex flex-wrap items-center gap-3', framed && 'border-b p-3')}>
        <Input ref={searchRef} type="search" aria-label="Search plugins" placeholder="Search plugins" className="h-8 min-w-0 flex-1 basis-56 pointer-coarse:h-9" value={query} onChange={(e) => setQuery(e.target.value)} />
        <GroupByButtons by={by} onChange={onBy} />
      </div>
      <div
        ref={listRef}
        data-plugin-list
        className={cn('@container/list space-y-4', framed && 'min-h-0 overflow-y-auto p-3')}
        onKeyDown={onKeyDown}
        onFocus={(e) => { keep.onFocus(e); const ident = rowOf(e.target)?.getAttribute(ROW); if (ident) setCurrent(ident); }}
        onBlur={keep.onBlur}
      >
        {!order.length && !empty && searched && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed px-4 py-3 text-sm text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">No plugins match "{searched}".</span>
            <Button size="sm" variant="outline" onClick={() => { setQuery(''); searchRef.current?.focus(); }}>Clear search</Button>
          </div>
        )}
        {groups.map((g) => (
          <div key={g.key}>
            <h3 className={cn('flex flex-wrap items-baseline gap-x-2 px-2 pb-1 text-xs font-semibold text-muted-foreground', g.key === ATTENTION_KEY && 'text-foreground')}>
              <span className="min-w-0 [overflow-wrap:anywhere]">{g.key === ATTENTION_KEY && <TriangleAlertIcon aria-hidden className="mr-1 inline size-3.5 -translate-y-px text-warning" />}{g.label}</span>
              <span className="font-normal tabular-nums">{g.items.length}</span>
              {g.note && <span className="font-normal">{g.note}</span>}
            </h3>
            <ul>
              {g.items.map((item) => <Row key={item.ident} item={item} selected={item.ident === selected} tabStop={item.ident === stop} onSelect={select} />)}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
