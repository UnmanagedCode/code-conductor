// The limits of checking and forwarding to other ccs. What the timeouts add up
// to for a hanging server: docs/protocol/servers.md → When a result takes effect.

/** Next check of a server that is `ok`. */
export const SERVER_POLL_MS = 5_000;
/** Next check in any other state, and after a first timeout. */
export const SERVER_RETRY_MS = 2_000;
/** One whole check: both reads, bodies included. */
export const SERVER_PROBE_TIMEOUT_MS = 5_000;
/** One check response body. */
export const SERVER_PROBE_MAX_BYTES = 4 * 1024 * 1024;
/** Timed-out checks in a row before a server counts as `unreachable`. */
export const SERVER_TIMEOUTS_TO_CUT = 2;
/** TCP plus TLS connect, for checks and forwarded requests. */
export const SERVER_CONNECT_TIMEOUT_MS = 5_000;
/** An idle keep-alive socket. Below Node's 5 s server default, so a socket the other cc is closing is never reused. */
export const SERVER_IDLE_SOCKET_MS = 4_000;
/** TCP keep-alive on forwarded WebSockets. */
export const SERVER_KEEPALIVE_MS = 30_000;
/** How long the page shown for a server that cannot be forwarded to waits before it loads itself again. */
export const SERVER_PAGE_REFRESH_S = 3;

/** The limits a test may shorten (`serverTiming` of createServer). */
export interface ServerTiming {
  pollMs: number;
  retryMs: number;
  probeTimeoutMs: number;
  probeMaxBytes: number;
  connectTimeoutMs: number;
}

export const SERVER_TIMING: ServerTiming = {
  pollMs: SERVER_POLL_MS,
  retryMs: SERVER_RETRY_MS,
  probeTimeoutMs: SERVER_PROBE_TIMEOUT_MS,
  probeMaxBytes: SERVER_PROBE_MAX_BYTES,
  connectTimeoutMs: SERVER_CONNECT_TIMEOUT_MS,
};
