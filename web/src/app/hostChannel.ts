// The cc ⇄ host message channel (docs/embedding.md): a framed page talks to its parent with `{ cc: 1, type, … }`
// objects. Outgoing posts name the parent's origin explicitly; an incoming message is acted on only from the parent's
// own window and origin with an accepted type and well-formed fields. Imports no controller: handlers register here.
import { focusState, subscribeFocus } from '@shared/focus';
import { isSessionId } from '@shared/sessionId';
import { parseProjectsScope, type ProjectsScope } from '@shared/projectsScope';
import type { FileTarget, LinkKind, LinkVerb } from '@shared/linkKinds';
import { PROJECTS_SCOPE_PARAM, hostOpensKinds, parseEmbedOptions, parseHostOpens, parseServerView, serverPage, setPageEmbed, sidebarPage } from '@/state/embed';
import { uiStore } from '@/app/ui';
import { parseServerPlaceMessage, parseServerViewMessage, type ServerPageMessages, type ServerPlaceMessage, type ServerViewMessage } from '@shared/serverMessages';

/** The messages a host sends cc; the page that accepts each is in `acceptedNow`. */
export type HostMessage =
  | { type: 'activeSession'; sessionId: string | null }
  | { type: 'projectsScope'; scope: ProjectsScope | null }
  | { type: 'showSession'; sessionId: string }
  | { type: 'linkOpenResult'; reqId: string; result: LinkOpenResult }
  | ServerViewMessage
  | ServerPlaceMessage;
export type HostMessageType = HostMessage['type'];

/** A host's answer to `linkOpen`. */
export type LinkOpenResult = 'handled' | 'declined';
const LINK_OPEN_RESULTS: readonly unknown[] = ['handled', 'declined'] satisfies LinkOpenResult[];

/** The `reqId` rule of `linkOpen` / `linkOpenResult`. */
const isLinkReqId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v);

/** What cc sends a host, by type. */
export interface OutgoingMessages extends ServerPageMessages {
  openSession: { sessionId: string; rootSessionId: string };
  openView: { route: string };
  sessionShown: { sessionId: string; rootSessionId: string };
  linkOpen: { reqId: string; verb: LinkVerb; kind: LinkKind; label: string; target: FileTarget };
}

/** Whether this page sits in a frame. */
export const isFramed = (): boolean => window.parent !== window;

/** Reads the page's embed options and framing; main.tsx calls it before the first render, next to readPageFocus. A single-lens sidebar page opens on that lens, in memory only. */
export function readPageEmbed(): void {
  const options = parseEmbedOptions(location.search);
  setPageEmbed(options, isFramed(), parseHostOpens(location.search), parseServerView(location.search));
  const only = options && options.lenses.length === 1 ? options.lenses[0] : null;
  if (only && sidebarPage()) uiStore.set({ lens: only });
  if (options && !options.projectsScope && new URLSearchParams(location.search).has(PROJECTS_SCOPE_PARAM) && sidebarPage()) {
    console.warn('embedding: projectsScope is not a valid scope; the Projects lens is not scoped');
  }
}

/** The parent's origin: what the browser reports (an opaque `null` is unknown, never a reason to look further), else, only where the browser reports no ancestors, the parent's own when it is readable (same-origin), else null. */
export function resolveParentOrigin({ ancestorOrigins, readParentOrigin }: {
  ancestorOrigins: ArrayLike<string> | null | undefined;
  readParentOrigin: () => string;
}): string | null {
  const reported = ancestorOrigins?.[0];
  if (reported) return reported === 'null' ? null : reported;
  try {
    const own = readParentOrigin();
    return own && own !== 'null' ? own : null;
  } catch { return null; }
}

const parentOrigin = (): string | null => resolveParentOrigin({
  ancestorOrigins: (location as Location & { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins,
  readParentOrigin: () => window.parent.location.origin,
});

let warnedUnknownOrigin = false;

/** Posts `{ cc: 1, type, …fields }` to the parent, named by its origin. Nothing is sent when the page is unframed, in none of the framed modes, or the origin is unknown (one warning). */
export function postToHost<T extends keyof OutgoingMessages>(type: T, fields: OutgoingMessages[T]): void {
  // Async callers post after a lookup: the type is re-checked against the page's mode as it is now.
  if (!isFramed() || !outgoingNow().includes(type)) return;
  const origin = parentOrigin();
  if (!origin) {
    if (!warnedUnknownOrigin) {
      warnedUnknownOrigin = true;
      console.warn('embedding: the parent frame\'s origin is unknown (opaque, or the browser does not report it); nothing is sent to it');
    }
    return;
  }
  window.parent.postMessage({ cc: 1, type, ...fields }, origin);
}

/** The typed message in `data` when it is the cc:1 envelope of one of `accepted` with well-formed fields, else null. */
export function parseHostMessage(data: unknown, accepted: readonly HostMessageType[]): HostMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { cc?: unknown; type?: unknown; sessionId?: unknown; reqId?: unknown; result?: unknown; scope?: unknown };
  if (d.cc !== 1 || !accepted.includes(d.type as HostMessageType)) return null;
  if (d.type === 'activeSession') return d.sessionId === null || isSessionId(d.sessionId) ? { type: 'activeSession', sessionId: d.sessionId } : null;
  if (d.type === 'projectsScope') {
    if (d.scope === null) return { type: 'projectsScope', scope: null };
    const scope = parseProjectsScope(d.scope);
    return scope ? { type: 'projectsScope', scope } : null;
  }
  if (d.type === 'showSession') return isSessionId(d.sessionId) ? { type: 'showSession', sessionId: d.sessionId } : null;
  if (d.type === 'serverView') return parseServerViewMessage(d as Record<string, unknown>);
  if (d.type === 'serverPlace') return parseServerPlaceMessage(d as Record<string, unknown>);
  if (d.type === 'linkOpenResult') {
    return isLinkReqId(d.reqId) && LINK_OPEN_RESULTS.includes(d.result) ? { type: 'linkOpenResult', reqId: d.reqId, result: d.result as LinkOpenResult } : null;
  }
  return null;
}

type Handler<T extends HostMessageType> = (msg: Extract<HostMessage, { type: T }>) => void;
const handlers: { [T in HostMessageType]: Set<Handler<T>> } = { activeSession: new Set(), projectsScope: new Set(), showSession: new Set(), linkOpenResult: new Set(), serverView: new Set(), serverPlace: new Set() };

/** Registers `fn` for a host message type; returns the unregister. */
export function onHostMessage<T extends HostMessageType>(type: T, fn: Handler<T>): () => void {
  (handlers[type] as Set<Handler<T>>).add(fn);
  return () => { (handlers[type] as Set<Handler<T>>).delete(fn); };
}

/** The types the page in its current mode sends: the sidebar page's, a server page's, a focus page's, none otherwise; plus `linkOpen` while the page declares `hostOpens`. */
function outgoingNow(): readonly (keyof OutgoingMessages)[] {
  const links: (keyof OutgoingMessages)[] = hostOpensKinds().length > 0 ? ['linkOpen'] : [];
  if (sidebarPage()) return ['openSession', 'openView', ...links];
  if (serverPage()) return ['serverReady', 'serverMoved', 'serverBack', 'serverSelect', 'serverManage', 'serverShow'];
  return focusState() !== null ? ['sessionShown', ...links] : [];
}

/** The types the page in its current mode accepts: the sidebar page's, a server page's, a focus page's, none otherwise; plus `linkOpenResult` while the page declares `hostOpens`. */
function acceptedNow(): readonly HostMessageType[] {
  const links: HostMessageType[] = hostOpensKinds().length > 0 ? ['linkOpenResult'] : [];
  if (sidebarPage()) return ['activeSession', 'projectsScope', ...links];
  if (serverPage()) return ['serverView', 'serverPlace'];
  return focusState() !== null ? ['showSession', ...links] : [];
}

function onMessage(e: MessageEvent): void {
  // A same-origin script can dispatch a message event with any source and origin; only the browser's own delivery is trusted.
  if (!e.isTrusted) return;
  if (e.source !== window.parent) return;
  const origin = parentOrigin();
  if (!origin || e.origin !== origin) return;
  const msg = parseHostMessage(e.data, acceptedNow());
  if (!msg) return;
  for (const fn of [...handlers[msg.type]] as Handler<typeof msg.type>[]) fn(msg as never);
}

/**
 * Starts listening to the host while the page is the sidebar page, a server page or in focus mode. An unframed page does
 * nothing, not even a subscription; a framed page in none of them only watches for a focus the server names later. Returns the stop.
 */
export function startHostChannel(): () => void {
  if (!isFramed()) return () => {};
  let listening = false;
  const sync = () => {
    const want = acceptedNow().length > 0;
    if (want === listening) return;
    listening = want;
    if (want) window.addEventListener('message', onMessage);
    else window.removeEventListener('message', onMessage);
  };
  sync();
  const unsubscribe = subscribeFocus(sync);
  return () => {
    unsubscribe();
    if (listening) window.removeEventListener('message', onMessage);
    listening = false;
  };
}
