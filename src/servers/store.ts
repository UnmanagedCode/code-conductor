// The list of other ccs this one (the portal) forwards to, `servers.json` under
// `orchStoreRoot()`, in display order. A record holds the server's login in
// plain text, or the hash of the key it dials in with: only src/servers/ and
// src/routes/servers.ts read records, and every other surface gets a ServerRow,
// which has neither.
// src/jsonDocument.ts owns reads, the write queue and what happens to a damaged
// or unreadable file. A mutation that lands fires every onServersChanged
// listener once; a refused or no-op one writes and fires nothing.
// The file also holds this cc's own name, which only the texts about servers use.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { orchStoreRoot } from '../projects.ts';
import { httpError } from '../httpError.ts';
import { jsonDocument } from '../jsonDocument.ts';
import { isRecord } from '../../shared/basics.ts';
import { SERVER_LETTERS_MAX, SERVER_NAME_MAX, isServerId, tidyName } from '../../shared/servers.ts';
import { TOPIC_COLOR_IDS } from '../../shared/topics.ts';
import { defaultCcName } from './defaultName.ts';

const VERSION = 1;

export interface ServerLogin { user: string; password: string }
/** Where a server is and how to get in: all an outbound request needs. */
export interface ServerAddress { url: string; login: ServerLogin | null }
interface ServerLook { id: string; name: string; letters: string; color: string }
/** A server reached at its address. */
export interface AddressedServer extends ServerLook, ServerAddress {}
/** A server that dials in (src/servers/links.ts). */
export interface DialInServer extends ServerLook { url: null; login: null; keyHash: string }
export type ServerRecord = AddressedServer | DialInServer;
/** A request body's fields, unvalidated; an absent one is `undefined`. */
export interface ServerInput { name?: unknown; letters?: unknown; color?: unknown; url?: unknown; login?: unknown }

/** `name`: this cc's own, null while it goes by the default. */
interface ServersDoc { name: string | null; servers: ServerRecord[] }

function normalizeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = tidyName(raw);
  return name && name.length <= SERVER_NAME_MAX ? name : null;
}

function normalizeLetters(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const letters = raw.trim();
  const n = Array.from(letters).length;
  return n >= 1 && n <= SERVER_LETTERS_MAX ? letters : null;
}

// `origin + path` without trailing slashes. The URL parser lowercases the host
// and drops the default port, so one address has one spelling.
function normalizeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || /[?#]/.test(raw)) return null;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// undefined = not a login; null = no login.
function normalizeLogin(raw: unknown): ServerLogin | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { user, password } = raw;
  if (typeof user !== 'string' || typeof password !== 'string') return undefined;
  if (!user || user.includes(':') || CONTROL_CHARS.test(user) || CONTROL_CHARS.test(password)) return undefined;
  return { user, password };
}

const KEY_RE = /^cck_[A-Za-z0-9_-]{43}$/;
/** The key a server dials in with: 256 random bits. */
const mintKey = (): string => `cck_${randomBytes(32).toString('base64url')}`;
const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');
export const isLinkKey = (raw: unknown): raw is string => typeof raw === 'string' && KEY_RE.test(raw);

function parseLook(s: Record<string, unknown>): ServerLook | null {
  const name = normalizeName(s.name);
  const letters = normalizeLetters(s.letters);
  const { id, color } = s;
  if (!isServerId(id) || name === null || letters === null) return null;
  return typeof color === 'string' && TOPIC_COLOR_IDS.includes(color) ? { id, name, letters, color } : null;
}

function parseServer(raw: unknown): ServerRecord | null {
  const look = isRecord(raw) ? parseLook(raw) : null;
  if (!look) return null;
  const { url: rawUrl, login: rawLogin, keyHash } = raw as Record<string, unknown>;
  if (rawUrl === null) {
    return typeof keyHash === 'string' && /^[0-9a-f]{64}$/.test(keyHash) ? { ...look, url: null, login: null, keyHash } : null;
  }
  const url = normalizeUrl(rawUrl);
  const login = normalizeLogin(rawLogin);
  return url === null || login === undefined ? null : { ...look, url, login };
}

// The document from a parsed file; null when the file is not a servers document.
function parseDoc(raw: unknown): ServersDoc | null {
  if (!isRecord(raw) || raw.version !== VERSION || !Array.isArray(raw.servers)) return null;
  const ownName = raw.name === undefined ? null : normalizeName(raw.name);
  if (ownName === null && raw.name !== undefined) return null;
  const servers: ServerRecord[] = [];
  for (const s of raw.servers as unknown[]) {
    const server = parseServer(s);
    if (!server) return null;
    servers.push(server);
  }
  return { name: ownName, servers };
}

const store = jsonDocument<ServersDoc>({
  file: () => path.join(orchStoreRoot(), 'servers.json'),
  empty: () => ({ name: null, servers: [] }),
  parse: parseDoc,
  serialize: ({ name, servers }) => JSON.stringify({ version: VERSION, ...(name === null ? {} : { name }), servers }, null, 2) + '\n',
  cached: true,
});

/** Drops the cache so the next read loads the file again (tests). */
export function _resetServersCacheForTest(): void {
  store._resetForTest();
}

const listeners = new Set<() => void>();
/** Calls `fn` once after every mutation that landed; returns the unsubscribe. */
export function onServersChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

async function mutate<R>(apply: (doc: ServersDoc) => R): Promise<R> {
  const { result, changed } = await store.mutate(apply);
  if (changed) for (const fn of [...listeners]) fn();
  return result;
}

export function listServers(): ServerRecord[] {
  return structuredClone(store.read().servers);
}

/** What this cc is called beside its servers: the name it was given, else the default. */
export function ccName(): string {
  return store.read().name ?? defaultCcName();
}

/** Gives this cc a name; a blank one goes back to the default. */
export async function setCcName(raw: unknown): Promise<void> {
  const name = typeof raw === 'string' && !raw.trim() ? null : validName(raw);
  await mutate(doc => { doc.name = name; });
}

const notFound = (id: string) => httpError(404, `server ${id} not found`, { code: 'SERVER_NOT_FOUND' });

function serverIndex(doc: ServersDoc, id: string): number {
  const i = doc.servers.findIndex(s => s.id === id);
  if (i < 0) throw notFound(id);
  return i;
}

const kindFixed = (message: string) => httpError(409, message, { code: 'SERVER_KIND_FIXED' });

function validName(raw: unknown): string {
  const name = normalizeName(raw);
  if (name === null) throw httpError(400, `name must be 1–${SERVER_NAME_MAX} characters`, { code: 'SERVER_NAME_INVALID' });
  return name;
}

function validLetters(raw: unknown): string {
  const letters = normalizeLetters(raw);
  if (letters === null) throw httpError(400, `server letters must be 1–${SERVER_LETTERS_MAX} characters`, { code: 'SERVER_LETTERS_INVALID' });
  return letters;
}

function validColor(raw: unknown): string {
  if (typeof raw !== 'string' || !TOPIC_COLOR_IDS.includes(raw)) {
    throw httpError(400, `server color must be one of ${TOPIC_COLOR_IDS.join(' | ')}`, { code: 'SERVER_COLOR_UNKNOWN' });
  }
  return raw;
}

// The refusal never quotes the address: one may hold `user:password@`, and
// route errors are logged.
export function validUrl(raw: unknown): string {
  const url = normalizeUrl(raw);
  if (url === null) {
    throw httpError(400, 'server address must be an http:// or https:// URL without a user name, query or fragment', { code: 'SERVER_URL_INVALID' });
  }
  return url;
}

function untakenUrl(raw: unknown, doc: ServersDoc, self: string | null): string {
  const url = validUrl(raw);
  const other = doc.servers.find(s => s.id !== self && s.url === url);
  if (other) throw httpError(409, `the server "${other.name}" already has this address`, { code: 'SERVER_URL_TAKEN' });
  return url;
}

export function validLogin(raw: unknown): ServerLogin | null {
  const login = normalizeLogin(raw);
  if (login === undefined) {
    throw httpError(400, 'server login must be null or {user, password}, the user name not empty and without ":", neither with control characters', { code: 'SERVER_LOGIN_INVALID' });
  }
  return login;
}

// The look adding (`current` null) or changing a server would store.
function resolvedLook(current: ServerRecord | null, { name, letters, color }: ServerInput): ServerLook {
  return {
    id: current?.id ?? `s_${randomUUID().slice(0, 8)}`,
    name: name === undefined && current ? current.name : validName(name),
    letters: letters === undefined && current ? current.letters : validLetters(letters),
    color: color === undefined && current ? current.color : validColor(color),
  };
}

function resolvedAddress(doc: ServersDoc, current: AddressedServer | null, { url, login }: ServerInput): ServerAddress {
  return {
    url: url === undefined && current ? current.url : untakenUrl(url, doc, current?.id ?? null),
    login: login === undefined ? current?.login ?? null : validLogin(login),
  };
}

function refuseAddress({ url, login }: ServerInput): void {
  if (url !== undefined || login !== undefined) throw kindFixed('a server that dials in has no address and no login');
}

function resolved(doc: ServersDoc, id: string | null, input: ServerInput): ServerRecord {
  const current = id === null ? null : doc.servers[serverIndex(doc, id)];
  if (current && current.url === null) {
    refuseAddress(input);
    return { ...current, ...resolvedLook(current, input) };
  }
  return { ...resolvedLook(current, input), ...resolvedAddress(doc, current, input) };
}

/** What saving `input` over server `id` (null: as a new one with an address) would store; throws what the save would. Writes nothing. */
export function previewServer(id: string | null, input: ServerInput): ServerRecord {
  return structuredClone(resolved(store.read(), id, input));
}

/** previewServer for how the server is reached alone: the other fields are neither needed nor checked. */
export function previewServerAddress(id: string | null, input: Pick<ServerInput, 'url' | 'login'>): ServerAddress | DialInServer {
  const doc = store.read();
  const current = id === null ? null : doc.servers[serverIndex(doc, id)];
  if (current?.url !== null) return structuredClone(resolvedAddress(doc, current, input));
  refuseAddress(input);
  return structuredClone(current);
}

export function addServer(input: ServerInput): Promise<AddressedServer> {
  return mutate(doc => {
    const server: AddressedServer = { ...resolvedLook(null, input), ...resolvedAddress(doc, null, input) };
    doc.servers.push(server);
    return structuredClone(server);
  });
}

/** Adds a server that dials in. `key` is what it dials in with; only its hash is kept, so this is the one time it can be read. */
export function addDialInServer(input: ServerInput): Promise<{ server: DialInServer; key: string }> {
  return mutate(doc => {
    refuseAddress(input);
    const key = mintKey();
    const server: DialInServer = { ...resolvedLook(null, input), url: null, login: null, keyHash: hashKey(key) };
    doc.servers.push(server);
    return { server: structuredClone(server), key };
  });
}

/** Gives a server that dials in a new key, as addDialInServer does; the old one is no longer known. */
export function renewServerKey(id: string): Promise<string> {
  return mutate(doc => {
    const server = doc.servers[serverIndex(doc, id)];
    if (server.url !== null) throw kindFixed('a server with an address has no key');
    const key = mintKey();
    server.keyHash = hashKey(key);
    return key;
  });
}

/** The server that dials in with `key`, if there is one. */
export function serverByKey(key: unknown): DialInServer | null {
  if (!isLinkKey(key)) return null;
  const keyHash = hashKey(key);
  const server = store.read().servers.find(s => s.url === null && s.keyHash === keyHash);
  return structuredClone((server as DialInServer | undefined) ?? null);
}

/** Changes the given fields; an omitted one keeps its value, and `login: null` removes the login. */
export function updateServer(id: string, input: ServerInput): Promise<ServerRecord> {
  return mutate(doc => {
    const server = resolved(doc, id, input);
    doc.servers[serverIndex(doc, id)] = server;
    return structuredClone(server);
  });
}

export function removeServer(id: string): Promise<void> {
  return mutate(doc => { doc.servers.splice(serverIndex(doc, id), 1); });
}

/** Puts the servers in the order of `ids`, which must be a permutation of the current ids. */
export function reorderServers(ids: unknown): Promise<void> {
  return mutate(doc => {
    const current = new Map(doc.servers.map(s => [s.id, s]));
    if (!Array.isArray(ids) || ids.length !== current.size || new Set(ids).size !== ids.length || !ids.every(id => current.has(id))) {
      throw httpError(400, 'ids must list every server id exactly once', { code: 'SERVER_ORDER_MISMATCH' });
    }
    doc.servers = (ids as string[]).map(id => current.get(id)!);
  });
}
