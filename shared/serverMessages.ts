// The messages between the page that shows several ccs (the host) and each server
// page it frames (`?view=server`): their shapes, and the validation each side runs
// on what it receives. Contract: docs/embedding.md → Server page.
import { isRecord } from './basics.ts';
import type { PlaceState } from './place.ts';
import { isServerId } from './servers.ts';
import type { ServerState } from './wireRows.ts';

export interface ServerIcon { id: string; name: string; letters: string; color: string; state: ServerState; waiting: number | null }
/** Everything the server bar draws. `selected`: a server id, or null for the portal, the cc whose page is the host; `canManage`: the portal has a Settings to manage its servers in. */
export interface ServerBarModel { selected: string | null; canManage: boolean; portalWaiting: number; servers: ServerIcon[] }

/**
 * The bar as a message carries it. Keep these two spellings of the portal, `'main'` and `mainWaiting`: the other cc may be
 * a version that knows no others, and it drops a message whose bar it cannot read, so its page would count as hidden.
 */
const WIRE_PORTAL = 'main';
interface BarFields { selected: string; canManage: boolean; mainWaiting: number; servers: ServerIcon[] }

/** A page's place as a message carries it: the hash and what its history entry remembers. `list` is sent only when it holds: the other cc may be a version that does not know it. */
interface PlaceFields { hash: string; view: boolean; from: string | null; list?: true }

/** `name`: the page's own cc on the portal's list; `portal`: the portal's name, null from a version that sends none. */
export type ServerViewMessage = { type: 'serverView'; shown: boolean; name: string; portal: string | null; menu: boolean; bar: ServerBarModel | null };
/** `ServerViewMessage` as it is posted. */
export type ServerViewFields = Omit<ServerViewMessage, 'bar' | 'portal'> & { portal: string; bar: BarFields | null };
export type ServerPlaceMessage = { type: 'serverPlace' } & PlaceFields;

/** What a server page sends its host, by type. */
export interface ServerPageMessages {
  serverReady: { hash: string };
  serverMoved: PlaceFields & { push: boolean };
  serverBack: object;
  serverSelect: { server: string | null };
  serverManage: object;
  serverShow: object;
}
type ServerPageMessageType = keyof ServerPageMessages;
export type ServerPageMessage = { [T in ServerPageMessageType]: { type: T } & ServerPageMessages[T] }[ServerPageMessageType];

export const placeFields = (hash: string, state: PlaceState): PlaceFields => ({
  hash,
  view: state?.ccView === 1,
  from: state?.ccView === 1 && typeof state.ccFrom === 'string' ? state.ccFrom : null,
  ...(state?.ccView === 1 && state.ccList === 1 ? { list: true } : {}),
});

export const placeState = ({ view, from, list }: Omit<PlaceFields, 'hash'>): PlaceState =>
  (view ? { ccView: 1, ...(from === null ? {} : { ccFrom: from }), ...(list ? { ccList: 1 } : {}) } : null);

export const barFields = ({ selected, canManage, portalWaiting, servers }: ServerBarModel): BarFields =>
  ({ selected: selected ?? WIRE_PORTAL, canManage, mainWaiting: portalWaiting, servers });

type Fields = Record<string, unknown>;
const isHash = (v: unknown): v is string => typeof v === 'string' && (v === '' || v.startsWith('#'));
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

const STATES: Record<ServerState, true> = { checking: true, ok: true, outdated: true, login_refused: true, unreachable: true, not_cc: true, self: true };

function parsePlace(d: Fields): PlaceFields | null {
  const { hash, view, from, list } = d;
  if (!isHash(hash) || !isBool(view) || !(from === null || isText(from)) || !(list === undefined || isBool(list))) return null;
  return { hash, view, from, ...(list ? { list } : {}) };
}

function parseIcon(v: unknown): ServerIcon | null {
  if (!isRecord(v)) return null;
  const { id, name, letters, color, state, waiting } = v;
  if (!isServerId(id) || !isText(name) || !isText(letters) || !isText(color)) return null;
  if (!isText(state) || !Object.hasOwn(STATES, state) || !(waiting === null || isCount(waiting))) return null;
  return { id, name, letters, color, state: state as ServerState, waiting };
}

function parseBar(v: unknown): ServerBarModel | null {
  if (!isRecord(v) || !Array.isArray(v.servers) || !isBool(v.canManage) || !isCount(v.mainWaiting)) return null;
  const servers = v.servers.map(parseIcon);
  if (servers.some((s) => s === null) || !(v.selected === WIRE_PORTAL || isServerId(v.selected))) return null;
  return { selected: v.selected === WIRE_PORTAL ? null : v.selected, canManage: v.canManage, portalWaiting: v.mainWaiting, servers: servers as ServerIcon[] };
}

export function parseServerViewMessage(d: Fields): ServerViewMessage | null {
  const { shown, name, portal = null, menu } = d;
  const bar = d.bar === null ? null : parseBar(d.bar);
  if (!isBool(shown) || !isText(name) || !isBool(menu) || (bar === null && d.bar !== null)) return null;
  if (portal !== null && !isText(portal)) return null;
  return { type: 'serverView', shown, name, portal, menu, bar };
}

export function parseServerPlaceMessage(d: Fields): ServerPlaceMessage | null {
  const place = parsePlace(d);
  return place && { type: 'serverPlace', ...place };
}

/** The typed message in `data` when it is a server page's cc:1 envelope with well-formed fields, else null. */
export function parseServerPageMessage(data: unknown): ServerPageMessage | null {
  if (!isRecord(data) || data.cc !== 1) return null;
  switch (data.type) {
    case 'serverReady': return isHash(data.hash) ? { type: 'serverReady', hash: data.hash } : null;
    case 'serverMoved': {
      const place = parsePlace(data);
      return place && isBool(data.push) ? { type: 'serverMoved', ...place, push: data.push } : null;
    }
    case 'serverSelect': return data.server === null || isServerId(data.server) ? { type: 'serverSelect', server: data.server } : null;
    case 'serverBack': case 'serverManage': case 'serverShow': return { type: data.type };
    default: return null;
  }
}
