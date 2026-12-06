import * as React from 'react';
import { MoreVerticalIcon } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { Hint, ROW_ACTION } from './rows';

export const ATTENTION_DOT = 'size-2 rounded-full bg-warning ring-2 ring-sidebar';

/**
 * The ⋮ every sidebar row menu shares, one per row; a menu's items are its children, so a section is appended as more children.
 * It sits in the row's `data-col="act"` slot in one of two modes (index.css → the sidebar tree's ⋮):
 * - `overlay`: over the far-right slot, shown while the row is hovered or holds keyboard focus or its menu is open; the
 *   row's time or roll-up hides under it, so it costs the title no width. On a device without hover it is a column.
 * - `column`: a column of its own after the time or roll-up, always shown. A `notice` puts it here, dots it, and becomes
 *   its tooltip and description.
 * Its tooltip opens to its left, so it never clips at the panel's right edge.
 */
export function RowMenu({ label, notice = null, children }: { label: string; notice?: string | null; children: React.ReactNode }) {
  const noticeId = React.useId();
  return (
    <DropdownMenu modal={false}>
      <span className="z-[4] flex w-6 shrink-0 justify-center" data-col="act" data-kebab-mode={notice ? 'column' : 'overlay'}>
        <Hint label={notice ?? label} side="left">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={label}
              aria-describedby={notice ? noticeId : undefined}
              className={cn(ROW_ACTION, '-my-0.5')}
              onClick={(e) => e.stopPropagation()}
            >
              <MoreVerticalIcon className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </Hint>
        {notice && (
          <>
            <span aria-hidden className={cn('pointer-events-none absolute top-0.5 right-0.5', ATTENTION_DOT)} data-conventions-attention />
            <span id={noticeId} className="sr-only">{notice}</span>
          </>
        )}
      </span>
      {/* A pick's click bubbles through the portal along the React tree: stopped here, so a row's own click never sees it. */}
      <DropdownMenuContent align="end" className="w-52" onClick={(e) => e.stopPropagation()}>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}
