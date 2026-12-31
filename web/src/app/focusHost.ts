// A framed focus page and its host (docs/embedding.md → Focus page): it reports the session it shows as `sessionShown`,
// and switches in place when the host sends `showSession`. Focus mode stays on throughout: nothing here changes the URL's
// query.
import { focusState, subscribeFocus } from '@shared/focus';
import { appStore, activeInstance } from '@/state/app';
import { serverPage } from '@/state/embed';
import { toast } from '@/ui/feedback';
import { resumeSessionByAnchor, selectInstance } from './controller';
import { isFramed, onHostMessage, postToHost } from './hostChannel';
import { resolveRootSessionId } from './sessionRoot';

const shownSessionId = (): string | null => activeInstance(appStore.get())?.sessionId ?? null;

/** Starts the publisher and the `showSession` handler. An unframed page and a server page do nothing, not even a subscription. Returns the stop. */
export function startFocusHost(): () => void {
  if (!isFramed() || serverPage()) return () => {};
  let announced: string | null = null;
  let latest = 0;

  /** Reports `sessionId` unless it is the one last reported; `force` (the answer to showSession) reports it again. A report overtaken by a later one is dropped. */
  async function announce(sessionId: string, force = false): Promise<void> {
    if (!force && sessionId === announced) return;
    announced = sessionId;
    const mine = ++latest;
    try {
      const rootSessionId = await resolveRootSessionId(sessionId);
      if (mine === latest) postToHost('sessionShown', { sessionId, rootSessionId });
    } catch (e: any) {
      if (mine === latest) toast.error('Could not report the shown session to the host', e?.message);
    }
  }

  const sync = () => {
    if (focusState() === null) return;
    const sid = shownSessionId();
    if (sid === null) announced = null;
    else void announce(sid);
  };
  sync();
  const unsubscribeStore = appStore.subscribe(sync);
  const unsubscribeFocus = subscribeFocus(sync);

  const unregister = onHostMessage('showSession', async ({ sessionId }) => {
    const { instances, pristine } = appStore.get();
    const listed = instances.find((i) => i.sessionId === sessionId) ?? (pristine?.sessionId === sessionId ? pristine : null);
    if (listed) selectInstance(listed.id, { push: true, userGesture: true });
    else if (!(await resumeSessionByAnchor(sessionId, { clearAnchorOnMiss: false, push: true }))) return; // unknown: nothing changes, nothing is sent
    if (shownSessionId() === sessionId) void announce(sessionId, true);
  });

  return () => { unsubscribeStore(); unsubscribeFocus(); unregister(); };
}
