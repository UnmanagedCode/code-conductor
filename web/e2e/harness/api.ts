// cc's REST and MCP surfaces, called the way a spec needs them. Every helper
// takes the booted `cc` and talks to it with plain fetch, so a debug script
// outside the test runner can use them too.

import fs from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { serverPath } from '../../../shared/servers.ts';
import { REPO_ROOT, type Cc } from './boot.ts';

/** The model a LIVE worker under test runs on. Fake workers ignore the model. */
export const LIVE_WORKER_MODEL = 'claude-haiku-5-5';

export type ApiResult<T = any> = { status: number; body: T };

export async function api<T = any>(cc: Pick<Cc, 'url'>, method: string, route: string, body?: unknown): Promise<ApiResult<T>> {
  const res = await fetch(cc.url + route, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** Puts the pending context chip on a live session, as a plugin backend does through `$CONDUCTOR_URL`. */
export async function setChip(cc: Pick<Cc, 'url'>, sessionId: string, title: string, data: string): Promise<ApiResult> {
  return api(cc, 'PUT', `/api/sessions/${encodeURIComponent(sessionId)}/chip`, { title, data });
}

export async function createProject(cc: Pick<Cc, 'url'>, name: string): Promise<void> {
  const r = await api(cc, 'POST', '/api/projects', { name });
  expect(r.status, `POST /api/projects ${name}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
}

/** Creates `project` if needed and spawns a session in it; a live cc's worker runs on LIVE_WORKER_MODEL. */
export async function spawnSession(
  cc: Pick<Cc, 'url' | 'engine'>, project: string, extra: Record<string, unknown> = {},
): Promise<{ id: string; sessionId: string }> {
  await api(cc, 'POST', '/api/projects', { name: project });
  const r = await api(cc, 'POST', '/api/instances', {
    project, mode: 'bypassPermissions', ...(cc.engine === 'live' ? { model: LIVE_WORKER_MODEL } : {}), ...extra,
  });
  expect(r.status, `POST /api/instances: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return r.body as { id: string; sessionId: string };
}

type Listed = { id: string; name: string; url: string; status: { state: string; waiting: number | null; detail: string | null } };
export const listServers = async (portal: Pick<Cc, 'url'>): Promise<Listed[]> => (await api(portal, 'GET', '/api/servers')).body.servers;

/** Adds the address `other` to the list of `portal`, waits until the portal finds it in `state`, and returns its id and the path its page is under (no trailing slash). */
export async function addServer(
  portal: Pick<Cc, 'url'>, other: Pick<Cc, 'url'>, { state = 'ok', ...body }: { name?: string; letters?: string; color?: string; state?: string } = {},
): Promise<{ id: string; mount: string }> {
  const added = await api(portal, 'POST', '/api/servers', { name: 'Other', letters: 'OT', color: 'teal', url: other.url, ...body });
  expect(added.status, `POST /api/servers: ${JSON.stringify(added.body)}`).toBe(201);
  const id: string = added.body.server.id;
  await expect.poll(async () => (await listServers(portal)).find((s) => s.id === id)?.status.state, `the other cc is ${state}`).toBe(state);
  return { id, mount: serverPath(id) };
}

const FAKE_PLUGIN = path.join(REPO_ROOT, 'tests', 'fixtures', 'fake-plugin');

/**
 * Makes the fixture plugin (`tests/fixtures/fake-plugin`, id `fake-plugin`) installed, adopted as project `name`,
 * and enabled. Idempotent per cc: a plugin already listed is neither copied nor rescanned, a project already
 * adopted is not adopted again, and the enable always runs.
 */
export async function installFakePlugin(cc: Pick<Cc, 'url' | 'dirs'>, name: string): Promise<void> {
  const listed = ((await api(cc, 'GET', '/api/plugins')).body.rows as { id: string }[]).some((r) => r.id === 'fake-plugin');
  const adopted = ((await api(cc, 'GET', '/api/projects')).body as { name: string }[]).some((p) => p.name === name);
  const dir = path.join(cc.dirs.projects, name);
  if (!adopted) {
    if (!fs.existsSync(dir)) fs.cpSync(FAKE_PLUGIN, dir, { recursive: true });
    const adopt = await api(cc, 'POST', '/api/projects/external', { name, path: dir });
    expect(adopt.body?.ok, `adopt ${name}: ${JSON.stringify(adopt.body)}`).toBe(true);
  }
  if (!listed) await api(cc, 'POST', '/api/plugins/rescan');
  const enable = await api(cc, 'POST', '/api/plugins/fake-plugin/enable');
  expect(enable.status, `enable fake-plugin: ${JSON.stringify(enable.body)}`).toBeLessThan(300);
}

let rpcId = 1;
/** One MCP `tools/call`; `caller` is the calling sessionId, as a worker's MCP URL path (`/mcp/<sessionId>`) carries it. */
export async function mcpCall(cc: Pick<Cc, 'url'>, name: string, args: Record<string, unknown>, caller?: string): Promise<any> {
  const res = await fetch(cc.url + '/mcp' + (caller ? `/${encodeURIComponent(caller)}` : '') + '?format=text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  return (await res.json()).result;
}
