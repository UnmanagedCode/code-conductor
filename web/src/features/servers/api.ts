// The servers REST surface (/api/servers, docs/protocol/servers.md).
import { ApiError, apiFetch } from '@shared/http';
import type { ServerRow, ServerState } from '@shared/wireRows';

export type ServerLogin = { user: string; password: string };
export type ServerInput = { name: string; letters: string; color: string; url: string };
/** `login` omitted keeps a stored login, null removes it. */
export type ServerPatch = Partial<ServerInput> & { login?: ServerLogin | null };
export type TestResult = { state: Exclude<ServerState, 'checking'>; detail: string | null };

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const path = (id: string) => `/api/servers/${encodeURIComponent(id)}`;

export const fetchServers = () => apiFetch<{ servers: ServerRow[] }>('/api/servers').then((d) => d.servers);
export const postServer = (body: ServerPatch) => apiFetch<{ server: ServerRow }>('/api/servers', json('POST', body));
export const patchServer = (id: string, body: ServerPatch) => apiFetch<{ server: ServerRow }>(path(id), json('PATCH', body));
export const deleteServer = (id: string) => apiFetch<{ ok: true }>(path(id), { method: 'DELETE' });
export const putServerOrder = (ids: string[]) => apiFetch<{ servers: ServerRow[] }>('/api/servers/order', json('PUT', { ids }));
export const testServer = (body: { id?: string; url?: string; login?: ServerLogin | null }) =>
  apiFetch<{ result: TestResult }>('/api/servers/test', json('POST', body)).then((d) => d.result);

/** The refusal code of a failed call, or null. */
export function refusalCode(e: unknown): string | null {
  const code = e instanceof ApiError ? (e.body as { code?: unknown } | null)?.code : null;
  return typeof code === 'string' ? code : null;
}
