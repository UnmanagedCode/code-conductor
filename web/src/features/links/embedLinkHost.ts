// Fills the link host slot (hostSlot.ts) with the embedding host while the framed page declares `hostOpens`
// (docs/embedding.md → Link opening): a link of a declared kind is posted to the host as `linkOpen`, and its
// `linkOpenResult` answers the slot. An undeclared page leaves the slot empty, so its dispatch is the plugins' alone.
import { onHostMessage, postToHost } from '@/app/hostChannel';
import { hostOpensKinds, subscribeEmbed } from '@/state/embed';
import type { LinkKind } from '@shared/linkKinds';
import { LINK_HOST_TIMEOUT_MS, setLinkHost, type LinkHost } from './hostSlot';

let seq = 0;
/** The unanswered requests: settled by the host's answer or, as a decline, at LINK_HOST_TIMEOUT_MS. */
const pending = new Map<string, (handled: boolean) => void>();

const askEmbeddingHost: LinkHost = (req) => {
  if (!(hostOpensKinds() as readonly string[]).includes(req.kind)) return Promise.resolve(false);
  const reqId = `link-${++seq}`;
  return new Promise<boolean>((resolve) => {
    // The slot's own deadline ends the dispatch's wait; this one drops the entry the losing answer would have settled.
    const timer = setTimeout(() => settle(false), LINK_HOST_TIMEOUT_MS);
    const settle = (handled: boolean) => {
      clearTimeout(timer);
      pending.delete(reqId);
      resolve(handled);
    };
    pending.set(reqId, settle);
    postToHost('linkOpen', { reqId, verb: req.verb, kind: req.kind as LinkKind, label: req.label, target: req.target });
  });
};

/** Keeps the slot filled while hostOpensKinds() is non-empty and empty otherwise; main.tsx calls it before consumeOpenHash. Returns the stop. */
export function startEmbedLinkHost(): () => void {
  const off = onHostMessage('linkOpenResult', (m) => pending.get(m.reqId)?.(m.result === 'handled'));
  let filled = false;
  const sync = () => {
    const want = hostOpensKinds().length > 0;
    if (want === filled) return;
    filled = want;
    setLinkHost(want ? askEmbeddingHost : null);
  };
  sync();
  const unsubscribe = subscribeEmbed(sync);
  return () => {
    unsubscribe();
    off();
    if (filled) setLinkHost(null);
    filled = false;
  };
}
