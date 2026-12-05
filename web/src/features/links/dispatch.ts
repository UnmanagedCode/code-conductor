// Dispatches an `#open/<kind>/` link (state/route.ts ccLinkIntent): validated
// here with the shared kind registry, then the host slot (when filled), then
// the server's handler fan-out (/api/links/*): no willing plugin → a toast and
// the label copied; one → opened directly; two or more → the "Open with…"
// picker. A newer dispatch supersedes an older one. Never touches the current
// view except through `follow`. docs/plugin-ui.md → Open links.
import { ApiError, NetworkError, SERVER_UNREACHABLE_MESSAGE, apiFetch } from '@shared/http';
import { linkKind, type LinkKind, type LinkOpenResponse, type LinkQueryResponse, type LinkResolveResponse } from '@shared/linkKinds';
import { viewLinkHash, type LinkIntent } from '@/state/route';
import { toast } from '@/ui/feedback';
import { askLinkHost, hasLinkHost } from './hostSlot';
import { notifyUnopened } from './notice';
import { chooseHandler, closeHandlerPicker } from './OpenWithHost';

/** How long a dispatch's network step may run before a loading toast covers it (a cold-starting backend). */
export const LINK_PENDING_TOAST_MS = 500;

let generation = 0;

/** `step` with a loading toast shown once it has run LINK_PENDING_TOAST_MS, dismissed when it settles. */
async function pending<T>(label: string, step: Promise<T>): Promise<T> {
  let id: string | number | null = null;
  const timer = setTimeout(() => { id = toast.loading(`Opening ${label}…`); }, LINK_PENDING_TOAST_MS);
  try {
    return await step;
  } finally {
    clearTimeout(timer);
    if (id !== null) toast.dismiss(id);
  }
}

const post = <T>(route: string, body: unknown) =>
  apiFetch<T>(`/api/links/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** The raw `path` of a link that never got a target, else its whole fragment (a malformed link's as written). */
function rawLabel(intent: LinkIntent): string {
  if ('error' in intent) return intent.hash;
  return new URLSearchParams(intent.query).get('path') || `#open/${intent.kind}/?${intent.query}`;
}

/** Opens `intent`; `follow` shows a `#plugin/…` hash a handler routed to. Resolves when the dispatch is done or superseded. */
export async function dispatchLink(intent: LinkIntent, { follow }: { follow: (hash: string) => void }): Promise<void> {
  const gen = ++generation;
  closeHandlerPicker();
  const live = () => gen === generation;
  let label = rawLabel(intent);
  if ('error' in intent) return notifyUnopened(label, intent.error);
  const spec = linkKind(intent.kind);
  if (!spec) return notifyUnopened(label, `no plugin opens ${intent.kind} links`);
  const parsed = spec.parse(new URLSearchParams(intent.query));
  if (!parsed.ok) return notifyUnopened(label, parsed.reason);
  label = spec.label(parsed.params);
  const body = { verb: intent.verb, kind: spec.kind as LinkKind, params: Object.fromEntries(new URLSearchParams(intent.query)) };
  try {
    if (hasLinkHost()) {
      const r = await pending(label, post<LinkResolveResponse>('resolve', body));
      if (!live()) return;
      label = r.label;
      if (await askLinkHost({ verb: body.verb, kind: body.kind, target: r.target, label })) return;
      if (!live()) return;
    }
    const q = await pending(label, post<LinkQueryResponse>('query', body));
    if (!live()) return;
    label = q.label;
    if (q.handlers.length === 0) {
      return notifyUnopened(label, q.asked === 0 ? `no plugin opens ${spec.noun} links` : `no plugin can open this ${spec.noun}`);
    }
    const pluginId = q.handlers.length === 1 ? q.handlers[0].id : await chooseHandler({ label, noun: spec.noun, handlers: q.handlers });
    if (pluginId === null || !live()) return;
    const o = await pending(label, post<LinkOpenResponse>('open', { ...body, pluginId }));
    if (!live() || o.result === 'handled') return;
    if (viewLinkHash(o.hash)) follow(o.hash);
    else return notifyUnopened(label, `the plugin answered a route cc will not open: ${o.hash}`);
  } catch (e) {
    if (!live()) return;
    if (e instanceof ApiError) return notifyUnopened(label, e.message);
    if (e instanceof NetworkError) return notifyUnopened(label, SERVER_UNREACHABLE_MESSAGE);
    throw e;
  }
}
