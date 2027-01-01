// The other ccs this one forwards to ("servers"): the limits the server
// validates with and the path each one is reached under. No DOM.

/** The most characters a server's name, or a cc's own, may have. */
export const SERVER_NAME_MAX = 40;
/** A name as it is stored, its length not checked. */
export const tidyName = (raw: string): string => raw.trim().replace(/\s+/g, ' ');
/** The most code points a server's icon letters may have. */
export const SERVER_LETTERS_MAX = 2;

const SERVER_ID_RE = /^s_[a-z0-9]{8}$/;
export function isServerId(s: unknown): s is string {
  return typeof s === 'string' && SERVER_ID_RE.test(s);
}

/** The app path a server is forwarded under, with no trailing slash (its page is at `<path>/`). */
export function serverPath(id: string): string {
  return `/servers/${id}`;
}

const SERVER_HASH_RE = /^#server\/([^/]+)(?:\/(.*))?$/s;

/** The hash of this cc's page that shows server `id` at that cc's own place `hash` (`''` or `#…`). */
export function serverHash(id: string, hash: string): string {
  return hash ? `#server/${id}/${hash.slice(1)}` : `#server/${id}`;
}

/** The server a hash shows and that cc's own place, or null when the hash is a place of this cc. */
export function parseServerHash(hash: string): { id: string; hash: string } | null {
  const m = SERVER_HASH_RE.exec(hash);
  if (!m || !isServerId(m[1])) return null;
  return { id: m[1], hash: m[2] ? `#${m[2]}` : '' };
}
