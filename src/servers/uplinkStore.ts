// The cc this one dials so that one can show it: `server-uplink.json` under
// `orchStoreRoot()`, absent while there is none. It holds the key and the login
// in plain text, as the servers list holds its logins: only src/servers/uplink.ts
// and src/routes/servers.ts read it.

import path from 'node:path';
import { orchStoreRoot } from '../projects.ts';
import { httpError } from '../httpError.ts';
import { jsonDocument } from '../jsonDocument.ts';
import { isRecord } from '../../shared/basics.ts';
import { isLinkKey, validLogin, validUrl, type ServerAddress } from './store.ts';

const VERSION = 1;

export interface Uplink extends ServerAddress {
  key: string;
  /** The certificate the user accepted at this origin, as `UplinkStatus.fingerprint` reports it. */
  certificate: string | null;
}
/** A request body's fields, unvalidated; an absent one is `undefined`. */
export interface UplinkInput { url?: unknown; key?: unknown; login?: unknown }

// The form Node gives a SHA-256 fingerprint.
const FINGERPRINT_RE = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;
const isFingerprint = (raw: unknown): raw is string => typeof raw === 'string' && FINGERPRINT_RE.test(raw);

function parseDoc(raw: unknown): { uplink: Uplink | null } | null {
  if (!isRecord(raw) || raw.version !== VERSION || !isLinkKey(raw.key)) return null;
  const { key, certificate } = raw;
  if (certificate !== null && !isFingerprint(certificate)) return null;
  return { uplink: { url: validUrl(raw.url), login: validLogin(raw.login), key, certificate } };
}

const store = jsonDocument<{ uplink: Uplink | null }>({
  file: () => path.join(orchStoreRoot(), 'server-uplink.json'),
  empty: () => ({ uplink: null }),
  parse: parseDoc,
  serialize: ({ uplink }) => (uplink === null ? null : JSON.stringify({ version: VERSION, ...uplink }, null, 2) + '\n'),
  cached: true,
});

/** Drops the cache so the next read loads the file again (tests). */
export function _resetUplinkCacheForTest(): void {
  store._resetForTest();
}

export function readUplink(): Uplink | null {
  return structuredClone(store.read().uplink);
}

function validKey(raw: unknown): string {
  if (!isLinkKey(raw)) throw httpError(400, 'the key must be one a cc gave out for a server that dials in', { code: 'UPLINK_KEY_INVALID' });
  return raw;
}

/** Stores the given fields; once there is an uplink an omitted one keeps its value, and `login: null` removes the login. */
export async function setUplink({ url, key, login }: UplinkInput): Promise<void> {
  await store.mutate(doc => {
    const current = doc.uplink;
    const next: Uplink = {
      url: url === undefined && current ? current.url : validUrl(url),
      login: login === undefined ? current?.login ?? null : validLogin(login),
      key: key === undefined && current ? current.key : validKey(key),
      certificate: current?.certificate ?? null,
    };
    // Accepted for the old origin, it says nothing about who answers at a new one.
    if (current && new URL(next.url).origin !== new URL(current.url).origin) next.certificate = null;
    doc.uplink = next;
  });
}

/** Accepts the certificate with this fingerprint at the stored origin. */
export async function acceptCertificate(raw: unknown): Promise<void> {
  await store.mutate(doc => {
    if (!doc.uplink) throw httpError(404, 'there is no cc to connect to', { code: 'UPLINK_NOT_SET' });
    if (!isFingerprint(raw)) throw httpError(400, 'fingerprint must be a SHA-256 fingerprint as reported', { code: 'UPLINK_FINGERPRINT_INVALID' });
    doc.uplink.certificate = raw;
  });
}

export async function removeUplink(): Promise<void> {
  await store.mutate(doc => { doc.uplink = null; });
}
