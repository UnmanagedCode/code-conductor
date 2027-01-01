import { cn } from '@/lib/utils';

/** The count on a corner of the control it sits in, which carries the count in its own name. */
export function WaitingBadge({ count, className }: { count: number; className?: string }) {
  return (
    <span aria-hidden data-waiting-badge className={cn('pointer-events-none absolute -top-[5px] -right-[5px] h-[17px] min-w-[17px] rounded-full bg-warning px-1 text-center text-[10.5px] leading-[17px] font-bold text-black/85 tabular-nums', className)}>
      {count}
    </span>
  );
}
