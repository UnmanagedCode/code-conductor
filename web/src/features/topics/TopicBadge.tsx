import { topicColor, topicInitials } from '@shared/topics';
import type { Topic } from '@shared/wireRows';
import { cn } from '@/lib/utils';

/** A topic's tile: its initials in white on its colour. Other is a muted `··` tile; All is the caller's LogoTile. */
export function TopicBadge({ topic, className }: { topic: Topic | 'other'; className?: string }) {
  const other = topic === 'other';
  return (
    <span
      aria-hidden
      data-topic-badge={other ? 'other' : topic.id}
      className={cn('grid shrink-0 place-items-center rounded-md font-bold', other ? 'bg-muted text-muted-foreground' : 'text-white', className)}
      style={other ? undefined : { backgroundColor: topicColor(topic.color) }}
    >
      {other ? '··' : topicInitials(topic.name)}
    </span>
  );
}
