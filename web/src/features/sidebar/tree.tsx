// The sidebar tree's grid: one indent step and one row grammar for every row in both lenses (docs/features/sessions.md →
// The tree grid). A row is drawn as chevron · gap · slot · gap · text · gutter · ⋮; hit areas are positioned over that
// drawing, never part of it.
import * as React from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { conductorColor } from '@shared/conductorColor';
import { cn } from '@/lib/utils';
import { formatAgo } from '@/lib/time';
import { FOCUS_GLYPH, Hint, UnreadPill } from './rows';
import { placeParts, rollupTitle, type RollPart, type Rollup } from './derive';
import { useAgoTick } from './state';

/** The chevron column's width. */
export const CHEV = 16;
/** The gap between the chevron column and the slot. */
export const GAP1 = 4;
/** The slot's width: a folder or branch icon, or a status dot. */
export const SLOT = 16;
/** The gap between the slot and the text. */
export const GAP2 = 4;
/** One indent level: a child's slot starts at its parent's text edge. */
export const STEP = SLOT + GAP2;

/** A depth-`d` row's slot x, from the list's content edge. */
export const slotX = (d: number) => CHEV + GAP1 + d * STEP;
/** A depth-`d` row's text x. */
export const textX = (d: number) => slotX(d) + SLOT + GAP2;
/** Where a depth-`d` row's children hang: on its chevron/slot boundary. */
export const railX = (d: number) => slotX(d) - GAP1;
/** A depth-`d` row's chevron hit box left edge: 8px left of the chevron column. */
export const chevX = (d: number) => slotX(d) - GAP1 - CHEV - 8;

/**
 * A row's fold control: a 24px box whose own box is its hit area, over the chevron column; 32px tall on touch, and 32px
 * wide too below depth 0 (at depth 0 the column starts at the list's edge, so a wider box would leave the sidebar or
 * reach into the slot). No tooltip.
 */
export function Chevron({ depth, open, onToggle, label }: { depth: number; open: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={label}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
      style={{ left: chevX(depth) }}
      className={cn(
        'absolute top-1 z-[3] flex size-6 items-center justify-center pl-2 text-muted-foreground transition-colors hover:text-foreground',
        // Chromium's touch adjustment weighs an element's own box, so the box itself grows on touch.
        'pointer-coarse:top-0 pointer-coarse:h-8',
        depth > 0 && 'pointer-coarse:-ml-2 pointer-coarse:w-8 pointer-coarse:pl-4',
        FOCUS_GLYPH,
      )}
      data-chevron
    >
      <ChevronRightIcon className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
    </button>
  );
}

/** A button filling the slot: a 24px box reaching into both gaps (32px tall on touch), its tooltip opening to its right. */
export function SlotButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Hint label={label} side="right">
      <button
        type="button"
        aria-label={label}
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className={cn(
          'absolute -top-0.5 -left-1 z-[3] flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground pointer-coarse:-top-1.5 pointer-coarse:h-8',
          FOCUS_GLYPH,
        )}
      >
        {children}
      </button>
    </Hint>
  );
}

/** The gutter's last column: the time, right-aligned so it lines up on every row. */
export function TimeCell({ ms }: { ms?: number | null }) {
  useAgoTick();
  return (
    <span className="ml-1 min-w-11 shrink-0 text-right text-[11px] font-normal whitespace-nowrap text-muted-foreground tabular-nums" data-col="time" data-ago>
      {formatAgo(ms ?? 0)}
    </span>
  );
}

/** A leaf row's gutter: an unread badge in its own column just left of the time, then the time. */
export function TimeBadge({ ms, unread }: { ms?: number | null; unread: number }) {
  return (
    <>
      {unread > 0 && <span className="ml-1 flex w-[18px] shrink-0 justify-center" data-col="badge"><UnreadPill n={unread} /></span>}
      <TimeCell ms={ms} />
    </>
  );
}

const PART_TONE: Record<RollPart['kind'], string | undefined> = { total: undefined, running: 'text-success', waiting: 'text-warning' };

/** A container row's gutter: its roll-up's non-zero parts, ending on the time column's right edge. Nothing when all are zero. */
export function RollUp({ parts, title, ...data }: { parts: RollPart[]; title?: string } & Record<`data-${string}`, unknown>) {
  if (parts.length === 0) return null;
  return (
    <span
      className="ml-2 shrink-0 text-right text-[11px] whitespace-nowrap text-muted-foreground tabular-nums"
      title={title ?? parts.map((p) => p.text).join(', ')}
      data-col="rollup"
      data-rollup
      {...data}
    >
      {parts.map((p, i) => (
        <React.Fragment key={p.kind}>
          {i > 0 && ' · '}
          <span className={PART_TONE[p.kind]}>{p.text}</span>
        </React.Fragment>
      ))}
    </span>
  );
}

/** A place's roll-up: `N · R running · W waiting`, its long form on hover. */
export const PlaceRollUp = ({ r }: { r: Rollup }) => <RollUp parts={placeParts(r)} title={rollupTitle(r)} />;

/**
 * One tree row. `depth` places its slot on the grid; `chevron`, `lead` (the slot's content), `text`, `gutter`, `menu` (its
 * ⋮) and `sub` (lines under the first) fill the grammar. With `onOpen` the slot, text and gutter are one open button
 * (Enter and Space click it, and the click bubbles to the row's handler); the ⋮ stays beside it, never inside.
 */
export function TreeRow({
  depth, kind, chevron, lead, text, gutter, menu, sub, active = false, onOpen, openLabel, openTitle, sticky = false, dim = false,
  className, style, rowProps,
}: {
  depth: number; kind: string; chevron?: React.ReactNode; lead?: React.ReactNode; text: React.ReactNode; gutter?: React.ReactNode;
  menu?: React.ReactNode; sub?: React.ReactNode; active?: boolean; onOpen?: () => void; openLabel?: string; openTitle?: string;
  /** Pinned under its band while its children scroll. */
  sticky?: boolean; dim?: boolean; className?: string; style?: React.CSSProperties;
  /** Extra props on the row element: drag handlers, data hooks, a tooltip. */
  rowProps?: React.HTMLAttributes<HTMLElement> | (Record<`data-${string}`, unknown> & { title?: string });
}) {
  const body = (
    <>
      <span className="relative flex h-5 w-4 shrink-0 items-center justify-center" data-lead>{lead}</span>
      <span className="ml-1 flex min-w-0 flex-1 items-center gap-1.5" data-text>{text}</span>
      {gutter}
    </>
  );
  return (
    <div
      {...rowProps}
      onClick={onOpen}
      style={{ ...style, paddingLeft: slotX(depth) }}
      data-row
      data-tree-row
      data-active={active || undefined}
      data-depth={depth}
      data-kind={kind}
      className={cn(
        'group/row relative py-1.5 pr-1',
        onOpen && 'cursor-pointer',
        sticky && 'sticky z-[5] bg-sidebar shadow-[0_1px_0_var(--sidebar-border)]',
        dim && 'opacity-70',
        className,
      )}
    >
      {/* The hover and selection fill starts right of the parent's rail. */}
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 right-0 rounded-md transition-colors group-hover/row:bg-sidebar-accent',
          active && 'bg-sidebar-accent ring-1 ring-border',
          'group-has-[[data-row-open]:focus-visible]/row:ring-2 group-has-[[data-row-open]:focus-visible]/row:ring-ring',
        )}
        style={{ left: railX(depth - 1) + 2 }}
        data-row-bg
      />
      {chevron}
      <div className="relative flex h-5 items-center" data-line>
        {onOpen ? (
          // No handler of its own: Enter and Space click it, and the click bubbles to the row's.
          <button type="button" title={openTitle} aria-label={openLabel} className="flex min-w-0 flex-1 cursor-pointer items-center text-left outline-none" data-row-open>
            {body}
          </button>
        ) : body}
        {menu || <ActSpacer />}
      </div>
      {sub && <div className="relative pl-5">{sub}</div>}
    </div>
  );
}

/**
 * A depth-0 header over a list of rows (a topic section, Other, Inactive, Parked): one toggle spanning the caret in the
 * chevron column, `mark` in the slot and `label` in the text area, `rollup` in the gutter and `menu` in the ⋮ column.
 */
export function SectionHeader({ open, onToggle, mark, label, rollup, menu, highlight = false, rowProps }: {
  open: boolean; onToggle: () => void; mark?: React.ReactNode; label: React.ReactNode; rollup?: React.ReactNode; menu?: React.ReactNode;
  /** A drop target's highlight, while something is dragged over it. */
  highlight?: boolean;
  /** Extra props on the row element: drop handlers, data hooks. */
  rowProps?: React.HTMLAttributes<HTMLElement> | Record<`data-${string}`, unknown>;
}) {
  return (
    <div {...rowProps} data-tree-row data-depth={0} data-kind="section" className="group/row relative py-1.5 pr-1">
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 right-0 rounded-md transition-colors group-hover/row:bg-sidebar-accent',
          'group-has-[[data-section-toggle]:focus-visible]/row:ring-2 group-has-[[data-section-toggle]:focus-visible]/row:ring-ring',
          highlight && 'bg-sidebar-accent ring-2 ring-primary/60',
        )}
        style={{ left: railX(-1) + 2 }}
        data-row-bg
      />
      <div className="relative flex h-5 items-center" data-line>
        <button type="button" aria-expanded={open} onClick={onToggle} className="flex min-w-0 flex-1 items-center text-left outline-none" data-section-toggle>
          <span className="flex w-4 shrink-0 justify-center" aria-hidden>
            <ChevronRightIcon className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
          </span>
          <span className="relative ml-1 flex h-5 w-4 shrink-0 items-center justify-center" data-lead>{mark}</span>
          <span className="ml-1 flex min-w-0 flex-1 items-center gap-1.5" data-text>{label}</span>
          {rollup}
        </button>
        {menu || <ActSpacer />}
      </div>
    </div>
  );
}

/** Where a row without a ⋮ keeps the ⋮ column on touch, so its time still lines up; its margin is the ⋮'s (index.css). */
const ActSpacer = () => <span aria-hidden className="hidden w-6 shrink-0 [@media(hover:none)]:block" data-act-spacer />;

export type TreeKid = {
  key: string; node: React.ReactNode;
  /** The owner whose bar the child hangs on instead of the grey rail. */ bar?: string | null;
  /** Fades the bar of a conductor that is not live, fainter than its block, so its colour reads as clearly muted. */ dim?: boolean;
};

/**
 * The children of a depth-`depth` row, each hanging on its rail: a grey line, or, for a child with `bar`, a bar in that
 * owner's colour, unbroken across same-owner neighbours.
 */
export function TreeKids({ depth, items, className, ...data }: { depth: number; items: TreeKid[]; className?: string } & Record<`data-${string}`, unknown>) {
  const x = railX(depth);
  return (
    <ul className={className} {...data}>
      {items.map((it, i) => {
        const own = it.bar ?? null;
        const prev = !!own && i > 0 && items[i - 1].bar === own;
        const next = !!own && i < items.length - 1 && items[i + 1].bar === own;
        return (
          <li key={it.key} className="relative">
            {own ? (
              <span
                aria-hidden
                className={cn('pointer-events-none absolute z-[2] w-[3px] rounded-full', it.dim && 'opacity-40')}
                style={{ left: x - 1.5, top: prev ? 0 : 4, bottom: next ? 0 : 4, backgroundColor: conductorColor(own) }}
                data-tree-bar
                data-dim={it.dim || undefined}
              />
            ) : (
              <span aria-hidden className="pointer-events-none absolute inset-y-0 z-[2] w-px bg-sidebar-border" style={{ left: x - 0.5 }} data-tree-rail />
            )}
            {it.node}
          </li>
        );
      })}
    </ul>
  );
}

/** A child row with no chevron and no ⋮: loading, empty, or an error (one truncated line, the full message on hover). */
export function NoteRow({ depth, tone = 'muted', icon, text, title, ...data }: {
  depth: number; tone?: 'muted' | 'error'; icon?: React.ReactNode; text: React.ReactNode; title?: string;
} & Record<`data-${string}`, unknown>) {
  return (
    <div className="relative py-1.5 pr-1" style={{ paddingLeft: slotX(depth) }} data-depth={depth} data-kind="note" data-note={tone} {...data}>
      <div className="flex h-5 items-center">
        <span className={cn('flex h-5 w-4 shrink-0 items-center justify-center', tone === 'error' ? 'text-destructive' : 'text-muted-foreground')} data-lead>{icon}</span>
        <span
          className={cn('ml-1 min-w-0 flex-1 truncate text-xs', tone === 'error' ? 'text-destructive' : 'text-muted-foreground italic')}
          title={title}
          data-text
        >
          {text}
        </span>
      </div>
    </div>
  );
}
