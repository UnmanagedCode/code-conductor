// The other ccs this one forwards to ("servers"): the limits the server
// validates with and the path each one is reached under. No DOM.

export const SERVER_NAME_MAX = 40;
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
