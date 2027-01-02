// The servers REST surface (/api/servers, docs/protocol/servers.md).
import { ApiError, apiFetch } from '@shared/http';
import type { ServerRow, ServerState, UplinkRow } from '@shared/wireRows';

export type ServerLogin = { user: string; password: string };
export type ServerInput = { name: string; letters: string; color: string; url: string };
/** `login` omitted keeps a stored login, null removes it. */
export type ServerPatch = Partial<ServerInput> & { login?: ServerLogin | null };
export type TestResult = { state: Exclude<ServerState, 'checking'>; detail: string | null };

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const path = (id: string) => `/api/servers/${encodeURIComponent(id)}`;

/** This cc's own name and its list. */
export const fetchServers = () => apiFetch<{ name: string; servers: ServerRow[] }>('/api/servers');
/** Gives this cc a name; an empty one goes back to the one it started with. Answers the name in effect. */
export const putCcName = (name: string) => apiFetch<{ name: string }>('/api/servers/name', json('PUT', { name }));
export const postServer = (body: ServerPatch) => apiFetch<{ server: ServerRow }>('/api/servers', json('POST', body));
/** Adds a server that opens the connection itself. Only this answer and `renewServerKey`'s hold its key. */
export const postDialInServer = (body: Pick<ServerInput, 'name' | 'letters' | 'color'>) =>
  apiFetch<{ server: ServerRow; key: string }>('/api/servers', json('POST', { ...body, dialsIn: true }));
/** A new key for a server that opens the connection itself; the one before stops working. */
export const renewServerKey = (id: string) => apiFetch<{ key: string }>(`${path(id)}/key`, { method: 'POST' });
export const patchServer = (id: string, body: ServerPatch) => apiFetch<{ server: ServerRow }>(path(id), json('PATCH', body));
export const deleteServer = (id: string) => apiFetch<{ ok: true }>(path(id), { method: 'DELETE' });
export const putServerOrder = (ids: string[]) => apiFetch<{ servers: ServerRow[] }>('/api/servers/order', json('PUT', { ids }));
export const testServer = (body: { id?: string; url?: string; login?: ServerLogin | null }) =>
  apiFetch<{ result: TestResult }>('/api/servers/test', json('POST', body)).then((d) => d.result);

// The cc this one opens a connection to (docs/protocol/servers-link.md). Each write dials at once and answers the status as that begins.
const UPLINK = '/api/servers/uplink';
const rowOf = (d: { uplink: UplinkRow }) => d.uplink;
export const fetchUplink = () => apiFetch<{ uplink: UplinkRow | null }>(UPLINK).then((d) => d.uplink);
/** An omitted field keeps what is stored; `{}` only dials. */
export const putUplink = (body: { url?: string; key?: string; login?: ServerLogin | null }) =>
  apiFetch<{ uplink: UplinkRow }>(UPLINK, json('PUT', body)).then(rowOf);
export const acceptCertificate = (fingerprint: string) =>
  apiFetch<{ uplink: UplinkRow }>(`${UPLINK}/certificate`, json('PUT', { fingerprint })).then(rowOf);
export const deleteUplink = () => apiFetch<{ ok: true }>(UPLINK, { method: 'DELETE' });

/** The refusal code of a failed call, or null. */
export function refusalCode(e: unknown): string | null {
  const code = e instanceof ApiError ? (e.body as { code?: unknown } | null)?.code : null;
  return typeof code === 'string' ? code : null;
}
