// The limits of checking and forwarding to other ccs, and of the links some of
// them dial in with. What the timeouts add up to: for a hanging server
// docs/protocol/servers.md → When a result takes effect, for a link
// docs/protocol/servers-link.md → Dead links and retries.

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

/** How long a link that is open already may take to show it lives when another arrives with the same key. */
export const LINK_CHALLENGE_MS = 2_000;
/** From asking for the upgrade to its whole answer. */
export const UPLINK_ANSWER_MS = 8_000;
/** Time between two pings on an open link. */
export const UPLINK_TICK_MS = 3_000;
/** Ticks in a row with nothing received before the link counts as dead. Ticks, not clock time, so a process that was frozen does not cut a healthy link on waking. */
export const UPLINK_SILENT_TICKS = 3;
/** Next attempt after a refusal only a user can resolve; after any other failure it is SERVER_RETRY_MS. */
export const UPLINK_REFUSED_RETRY_MS = 60_000;
/** How long a cc that stops or restarts keeps its link, so the last line of an answer under way still arrives. */
export const UPLINK_LINGER_MS = 50;

/** The limits a test may shorten (`serverTiming` of createServer). */
export interface ServerTiming {
  pollMs: number;
  retryMs: number;
  probeTimeoutMs: number;
  probeMaxBytes: number;
  connectTimeoutMs: number;
  linkChallengeMs: number;
  uplinkAnswerMs: number;
  uplinkTickMs: number;
  uplinkRefusedRetryMs: number;
}

export const SERVER_TIMING: ServerTiming = {
  pollMs: SERVER_POLL_MS,
  retryMs: SERVER_RETRY_MS,
  probeTimeoutMs: SERVER_PROBE_TIMEOUT_MS,
  probeMaxBytes: SERVER_PROBE_MAX_BYTES,
  connectTimeoutMs: SERVER_CONNECT_TIMEOUT_MS,
  linkChallengeMs: LINK_CHALLENGE_MS,
  uplinkAnswerMs: UPLINK_ANSWER_MS,
  uplinkTickMs: UPLINK_TICK_MS,
  uplinkRefusedRetryMs: UPLINK_REFUSED_RETRY_MS,
};
