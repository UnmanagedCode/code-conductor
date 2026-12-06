// Drag a top-level conductor row onto a topic section's header to file it there: the row's drag source and the
// header's drop target. Pointer-primary devices only (TOUCH_PRIMARY_QUERY): the Conductor menu's Move to topic is the
// one way on touch.
import * as React from 'react';
import { conductorScope, type Scope } from '@shared/topics';
import { moveToTopic, topicForScope } from '@/features/topics';
import { topicsStore } from '@/features/topics/store';

/** The drag payload's type: a conductor's session id. Its presence in `types` is how a header knows the drag is ours. */
export const CONDUCTOR_MIME = 'application/x-cc-conductor';

/** The row props that make conductor `sid` draggable; none when `enabled` is false. */
export function conductorDragProps(sid: string, enabled: boolean): React.HTMLAttributes<HTMLElement> & { draggable?: boolean } {
  if (!enabled) return {};
  return {
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.setData(CONDUCTOR_MIME, sid);
      e.dataTransfer.effectAllowed = 'move';
    },
  };
}

/**
 * A topic section header's drop target for `key`: highlighted (`over`) while a conductor drag is over it; a drop files
 * the conductor under `key`, and sends nothing when it is already there.
 */
export function useTopicDrop(key: Scope) {
  const [over, setOver] = React.useState(false);
  const props: React.HTMLAttributes<HTMLElement> = {
    onDragOver: (e) => {
      if (!e.dataTransfer.types.includes(CONDUCTOR_MIME)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setOver(true);
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e) => {
      setOver(false);
      const sid = e.dataTransfer.getData(CONDUCTOR_MIME);
      if (!sid) return;
      e.preventDefault();
      if (conductorScope(topicsStore.get().doc, sid) === key) return;
      void moveToTopic(sid, topicForScope(key));
    },
  };
  return { over, props };
}
