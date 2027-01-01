// The list of other ccs this one (the portal) forwards to, in display order. A
// record holds the server's login in plain text, or the hash of the key it
// dials in with: only src/servers/ and src/routes/servers.ts read records, and
// every other surface gets a ServerRow, which has neither.
//
// Two files under `orchStoreRoot()`, one per kind of server, because a cc that
// knows no servers that dial in sets a whole `servers.json` aside over one
// record without a `url`, and drops a field it does not know when it saves:
//   servers.json         the servers reached at an address, and this cc's own name
//   servers-dialin.json  the servers that dial in, and the order of both kinds;
//                        absent while there is none
//
// src/jsonDocument.ts owns reads, atomic writes and what happens to a damaged
// or unreadable file. A mutation that lands fires every onServersChanged
// listener once, whichever files it wrote; a refused or no-op one writes and
// fires nothing.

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
interface ServersDoc { name: string | null; servers: AddressedServer[] }
/** `order`: the ids of both kinds; one that is missing goes last, one that is no longer listed is ignored. */
interface DialInDoc { order: string[]; servers: DialInServer[] }
/** What one mutation changes. */
interface Lists { addressed: ServersDoc; dialIn: DialInDoc }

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

// The documents from a parsed file; null when the file is not one.
function parseDoc(raw: unknown): ServersDoc | null {
  if (!isRecord(raw) || raw.version !== VERSION || !Array.isArray(raw.servers)) return null;
  const ownName = raw.name === undefined ? null : normalizeName(raw.name);
  if (ownName === null && raw.name !== undefined) return null;
  const servers: AddressedServer[] = [];
  for (const s of raw.servers as unknown[]) {
    const look = isRecord(s) ? parseLook(s) : null;
    if (!look) return null;
    const { url: rawUrl, login: rawLogin } = s as Record<string, unknown>;
    const url = normalizeUrl(rawUrl);
    const login = normalizeLogin(rawLogin);
    if (url === null || login === undefined) return null;
    servers.push({ ...look, url, login });
  }
  return { name: ownName, servers };
}

function parseDialInDoc(raw: unknown): DialInDoc | null {
  if (!isRecord(raw) || raw.version !== VERSION || !Array.isArray(raw.servers) || !Array.isArray(raw.order)) return null;
  if (!raw.order.every(isServerId)) return null;
  const servers: DialInServer[] = [];
  for (const s of raw.servers as unknown[]) {
    const look = isRecord(s) ? parseLook(s) : null;
    const keyHash = isRecord(s) ? s.keyHash : null;
    if (!look || typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) return null;
    servers.push({ ...look, url: null, login: null, keyHash });
  }
  return { order: raw.order, servers };
}

const addressedDoc = jsonDocument<ServersDoc>({
  file: () => path.join(orchStoreRoot(), 'servers.json'),
  empty: () => ({ name: null, servers: [] }),
  parse: parseDoc,
  serialize: ({ name, servers }) => JSON.stringify({ version: VERSION, ...(name === null ? {} : { name }), servers }, null, 2) + '\n',
  cached: true,
});

const dialInDoc = jsonDocument<DialInDoc>({
  file: () => path.join(orchStoreRoot(), 'servers-dialin.json'),
  empty: () => ({ order: [], servers: [] }),
  parse: parseDialInDoc,
  serialize: ({ order, servers }) => (servers.length === 0 ? null
    : JSON.stringify({ version: VERSION, order, servers: servers.map(({ id, name, letters, color, keyHash }) => ({ id, name, letters, color, keyHash })) }, null, 2) + '\n'),
  cached: true,
});

const readLists = (): Lists => ({ addressed: addressedDoc.read(), dialIn: dialInDoc.read() });

// Both kinds in display order.
function merged({ addressed, dialIn }: Lists): ServerRecord[] {
  const all: ServerRecord[] = [...addressed.servers, ...dialIn.servers];
  const ordered = new Set<ServerRecord>();
  for (const id of dialIn.order) {
    const server = all.find(s => s.id === id);
    if (server) ordered.add(server);
  }
  for (const server of all) ordered.add(server);
  return [...ordered];
}

/** Drops the caches so the next read loads the files again (tests). */
export function _resetServersCacheForTest(): void {
  addressedDoc._resetForTest();
  dialInDoc._resetForTest();
}

const listeners = new Set<() => void>();
/** Calls `fn` once after every mutation that landed; returns the unsubscribe. */
export function onServersChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

// One mutation at a time over both files. The documents have a write queue
// each, which alone would let two mutations judge each other's half-written list.
let chain: Promise<unknown> = Promise.resolve();
function mutate<R>(apply: (lists: Lists) => R): Promise<R> {
  const run = chain.then(async () => {
    // A file that cannot be read refuses here, before `apply` judges a list without its servers.
    await dialInDoc.mutate(() => {});
    await addressedDoc.mutate(() => {});
    const draft = structuredClone(readLists());
    const result = apply(draft);
    let changed = false;
    try {
      // This file first: while it exists its order is the one that counts, so
      // a stop between the two writes leaves a whole list.
      changed = (await dialInDoc.mutate(doc => { Object.assign(doc, draft.dialIn); })).changed;
      changed = (await addressedDoc.mutate(doc => { Object.assign(doc, draft.addressed); })).changed || changed;
    } finally {
      if (changed) for (const fn of [...listeners]) fn();
    }
    return result;
  });
  chain = run.catch(() => {});
  return run;
}

export function listServers(): ServerRecord[] {
  return structuredClone(merged(readLists()));
}

/** What this cc is called beside its servers: the name it was given, else the default. */
export function ccName(): string {
  return addressedDoc.read().name ?? defaultCcName();
}

/** Gives this cc a name; a blank one goes back to the default. */
export async function setCcName(raw: unknown): Promise<void> {
  const name = typeof raw === 'string' && !raw.trim() ? null : validName(raw);
  await mutate(({ addressed }) => { addressed.name = name; });
}

const notFound = (id: string) => httpError(404, `server ${id} not found`, { code: 'SERVER_NOT_FOUND' });

function serverOf(lists: Lists, id: string): ServerRecord {
  const server = merged(lists).find(s => s.id === id);
  if (!server) throw notFound(id);
  return server;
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

function untakenUrl(raw: unknown, { addressed }: Lists, self: string | null): string {
  const url = validUrl(raw);
  const other = addressed.servers.find(s => s.id !== self && s.url === url);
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

function resolvedAddress(lists: Lists, current: AddressedServer | null, { url, login }: ServerInput): ServerAddress {
  return {
    url: url === undefined && current ? current.url : untakenUrl(url, lists, current?.id ?? null),
    login: login === undefined ? current?.login ?? null : validLogin(login),
  };
}

function refuseAddress({ url, login }: ServerInput): void {
  if (url !== undefined || login !== undefined) throw kindFixed('a server that dials in has no address and no login');
}

function resolved(lists: Lists, id: string | null, input: ServerInput): ServerRecord {
  const current = id === null ? null : serverOf(lists, id);
  if (current && current.url === null) {
    refuseAddress(input);
    return { ...current, ...resolvedLook(current, input) };
  }
  return { ...resolvedLook(current, input), ...resolvedAddress(lists, current, input) };
}

/** What saving `input` over server `id` (null: as a new one with an address) would store; throws what the save would. Writes nothing. */
export function previewServer(id: string | null, input: ServerInput): ServerRecord {
  return structuredClone(resolved(readLists(), id, input));
}

/** previewServer for how the server is reached alone: the other fields are neither needed nor checked. */
export function previewServerAddress(id: string | null, input: Pick<ServerInput, 'url' | 'login'>): ServerAddress | DialInServer {
  const lists = readLists();
  const current = id === null ? null : serverOf(lists, id);
  if (current?.url !== null) return structuredClone(resolvedAddress(lists, current, input));
  refuseAddress(input);
  return structuredClone(current);
}

export function addServer(input: ServerInput): Promise<AddressedServer> {
  return mutate(lists => {
    const server: AddressedServer = { ...resolvedLook(null, input), ...resolvedAddress(lists, null, input) };
    lists.addressed.servers.push(server);
    return structuredClone(server);
  });
}

/** Adds a server that dials in. `key` is what it dials in with; only its hash is kept, so this is the one time it can be read. */
export function addDialInServer(input: ServerInput): Promise<{ server: DialInServer; key: string }> {
  return mutate(lists => {
    refuseAddress(input);
    const key = mintKey();
    const server: DialInServer = { ...resolvedLook(null, input), url: null, login: null, keyHash: hashKey(key) };
    lists.dialIn.order = [...merged(lists).map(s => s.id), server.id];
    lists.dialIn.servers.push(server);
    return { server: structuredClone(server), key };
  });
}

/** Gives a server that dials in a new key, as addDialInServer does; the old one is no longer known. */
export function renewServerKey(id: string): Promise<string> {
  return mutate(lists => {
    const server = serverOf(lists, id);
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
  return structuredClone(dialInDoc.read().servers.find(s => s.keyHash === keyHash) ?? null);
}

/** Changes the given fields; an omitted one keeps its value, and `login: null` removes the login. */
export function updateServer(id: string, input: ServerInput): Promise<ServerRecord> {
  return mutate(lists => {
    const server = resolved(lists, id, input);
    // The draft's own record, so the change lands in the file of its kind.
    Object.assign(serverOf(lists, id), server);
    return structuredClone(server);
  });
}

export function removeServer(id: string): Promise<void> {
  return mutate(lists => {
    serverOf(lists, id);
    lists.addressed.servers = lists.addressed.servers.filter(s => s.id !== id);
    lists.dialIn.servers = lists.dialIn.servers.filter(s => s.id !== id);
  });
}

/** Puts the servers in the order of `ids`, which must be a permutation of the current ids. */
export function reorderServers(ids: unknown): Promise<void> {
  return mutate(lists => {
    const current = new Set(merged(lists).map(s => s.id));
    if (!Array.isArray(ids) || ids.length !== current.size || new Set(ids).size !== ids.length || !ids.every(id => current.has(id))) {
      throw httpError(400, 'ids must list every server id exactly once', { code: 'SERVER_ORDER_MISMATCH' });
    }
    const order = ids as string[];
    lists.dialIn.order = order;
    lists.addressed.servers.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  });
}
