// An `#open/` link opened in a new tab (a Ctrl- or middle-click on a transcript
// link) loads cc's page at that hash. Consumed once at boot: the hash is replaced
// away with no history entry and the link dispatched as a transcript click would.
// A hash typed into a tab that is already open is not consumed.
import { ccLinkIntent, syncRoute } from '@/state/route';
import { followTranscriptHash } from '@/components/viewLinks';
import { dispatchLink } from './dispatch';

export function consumeOpenHash(): void {
  const intent = ccLinkIntent(location.href);
  if (!intent) return;
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  syncRoute();
  void dispatchLink(intent, { follow: followTranscriptHash });
}
