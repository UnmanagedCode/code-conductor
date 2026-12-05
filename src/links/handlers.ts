// The fan-out to the plugins that declared a link kind (manifest `handles`):
// queryHandlers asks every one, in parallel, whether it will open a resolved
// target; openWithHandler tells the chosen one to open it. Each exchange is one
// POST to the plugin backend's declared endpoint, after the same lazy start the
// proxy and the MCP bridge use. The wire contract is docs/plugins/manifest.md →
// `handles`; the REST surface over this is src/routes/links.ts.
import { isRecord, errMsg } from '../../shared/basics.ts';
import type { FileTarget, LinkHandlerInfo, LinkKind, LinkOpenResponse, LinkVerb } from '../../shared/linkKinds.ts';
import { httpError } from '../httpError.ts';
import { humanizeDuration } from '../duration.ts';

/** Per handler, for the query's HTTP exchange once the backend is ready. */
export const LINK_QUERY_TIMEOUT_MS = 2000;
/** For the open's HTTP exchange once the backend is ready. */
export const LINK_OPEN_TIMEOUT_MS = 10000;
/** The longest `route` an open reply may carry. */
export const LINK_ROUTE_MAX = 2000;

export type LinkHandlerEntry = LinkHandlerInfo & { endpoint: string };

export interface LinkHandlerDeps {
  /** Enabled + `ok` plugins declaring `kind`, in catalog order. */
  linkHandlers: (kind: LinkKind) => LinkHandlerEntry[];
  ensureStarted: (id: string) => Promise<void>;
  portFor: (id: string) => number | null;
  reportUpstreamFailure: (id: string) => void;
}

type Ask = { verb: LinkVerb; kind: LinkKind; target: FileTarget };

type Exchange = { ok: true; body: unknown } | { ok: false; cause: string; timeout: boolean };

// One POST to a handler: started first, then bounded by `timeoutMs`. Never throws.
async function exchange(h: LinkHandlerEntry, body: unknown, deps: LinkHandlerDeps, timeoutMs: number): Promise<Exchange> {
  try { await deps.ensureStarted(h.id); }
  catch (e) { return { ok: false, cause: `could not start: ${errMsg(e)}`, timeout: false }; }
  const port = deps.portFor(h.id);
  if (port == null) return { ok: false, cause: 'has no running backend', timeout: false };
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut: Exchange = { ok: false, cause: `timed out after ${humanizeDuration(timeoutMs)}`, timeout: true };
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}${h.endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal.aborted) return timedOut;
    deps.reportUpstreamFailure(h.id);
    return { ok: false, cause: `unreachable: ${errMsg(e)}`, timeout: false };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, cause: `answered HTTP ${res.status}`, timeout: false };
  }
  try { return { ok: true, body: await res.json() }; }
  catch { return signal.aborted ? timedOut : { ok: false, cause: 'answered non-JSON', timeout: false }; }
}

const info = ({ id, name, navLabel, icon }: LinkHandlerEntry): LinkHandlerInfo => ({ id, name, navLabel, icon });

/** Every handler of the kind asked at once; only a clean `{willing: true}` counts. Any failure is a logged "can't". */
export async function queryHandlers(ask: Ask, deps: LinkHandlerDeps, timeoutMs = LINK_QUERY_TIMEOUT_MS): Promise<{ asked: number; handlers: LinkHandlerInfo[] }> {
  const all = deps.linkHandlers(ask.kind);
  const answers = await Promise.all(all.map(h => exchange(h, { phase: 'query', ...ask }, deps, timeoutMs)));
  const handlers: LinkHandlerInfo[] = [];
  answers.forEach((a, i) => {
    const h = all[i];
    if (!a.ok) { console.warn(`links: ${ask.kind} handler '${h.id}' ${a.cause}; counted as can't`); return; }
    const willing = isRecord(a.body) ? a.body.willing : undefined;
    if (willing === true) handlers.push(info(h));
    else if (willing !== false) console.warn(`links: ${ask.kind} handler '${h.id}' answered without a boolean 'willing'; counted as can't`);
  });
  return { asked: all.length, handlers };
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function replyInvalid(reason: string): Error {
  console.error(`links: PLUGIN_REPLY_INVALID — ${reason}`);
  return httpError(502, reason, { code: 'PLUGIN_REPLY_INVALID' });
}

/** Tells handler `pluginId` to open the target: a hash to show (`route`) or nothing (`handled`); every failure is a coded refusal. */
export async function openWithHandler(ask: Ask & { pluginId: string }, deps: LinkHandlerDeps, timeoutMs = LINK_OPEN_TIMEOUT_MS): Promise<LinkOpenResponse> {
  const { pluginId, ...rest } = ask;
  const h = deps.linkHandlers(ask.kind).find(e => e.id === pluginId);
  if (!h) throw httpError(404, `plugin '${pluginId}' does not open ${ask.kind} links`, { code: 'LINK_HANDLER_UNKNOWN' });
  const a = await exchange(h, { phase: 'open', ...rest }, deps, timeoutMs);
  if (!a.ok) {
    throw a.timeout
      ? httpError(504, `${h.name} ${a.cause}`, { code: 'LINK_OPEN_TIMEOUT' })
      : httpError(502, `${h.name} ${a.cause}`, { code: 'LINK_OPEN_FAILED' });
  }
  const rec = isRecord(a.body) ? a.body : {};
  if (rec.error != null) throw httpError(502, `${h.name}: ${String(rec.error)}`, { code: 'LINK_OPEN_FAILED' });
  if (rec.result === 'handled') return { result: 'handled' };
  if (rec.result !== 'route') throw replyInvalid(`plugin '${pluginId}' open reply has result ${JSON.stringify(rec.result)} (must be 'route' or 'handled')`);
  const route = rec.route;
  if (typeof route !== 'string' || !route.startsWith('/') || route.length > LINK_ROUTE_MAX || CONTROL_RE.test(route)) {
    throw replyInvalid(`plugin '${pluginId}' open reply's route must be a '/'-led string of at most ${LINK_ROUTE_MAX} chars with no control characters`);
  }
  return { result: 'route', hash: `#plugin/${pluginId}${route}` };
}
