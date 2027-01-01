# Protocol: a server that dials in

A cc the portal cannot open a connection to (behind a home router, on a laptop, in a company network) opens one to the portal instead and keeps it open. The portal then forwards to it over that connection, with the same [states](servers.md#states), header rules and failures as for a server it reaches at an address. Modules: [components/servers.md](../components/servers.md).

- **The portal** lists the server with a key instead of an address ([REST](servers.md#rest-apiservers)).
- **The dialling cc** stores the portal's address and that key: its **uplink**. One per cc.
- **The link** is one WebSocket carrying HTTP/2. The portal is the HTTP/2 client; each connection it wants is one CONNECT stream, which the dialling cc joins to its own port.

## REST: `/api/servers/uplink`

On the dialling cc. `UplinkRow` (`shared/wireRows.ts`) = `{url, hasLogin, certificate, status: {state, name, detail, fingerprint}}`. No answer holds the key or the login.

| Route | Body | Answer | Refusals |
|---|---|---|---|
| `GET /api/servers/uplink` | — | `{uplink: UplinkRow \| null}` | — |
| `PUT /api/servers/uplink` | `{url, key, login?}`; once one is stored an omitted field keeps its value, and `login: null` removes the login | `{uplink}` | **400** `SERVER_URL_INVALID`, `SERVER_LOGIN_INVALID` (the rules of a server's [fields](servers.md#rest-apiservers)), `UPLINK_KEY_INVALID` |
| `PUT /api/servers/uplink/certificate` | `{fingerprint}`, as `status.fingerprint` reported it | `{uplink}` | **404** `UPLINK_NOT_SET`, **400** `UPLINK_FINGERPRINT_INVALID` |
| `DELETE /api/servers/uplink` | — | `{ok: true}`; the link is cut | — |

- Each write dials at once, also one that changed nothing: the user may have resolved a refusal on the portal. An attempt under way is dropped for it. Only an open link is kept when nothing changed.
- A changed origin (scheme, host or port) in `url` drops the accepted certificate.
- `{t:'servers'}` ([websocket.md](websocket.md)) goes to every client after each change of the uplink and of its `state`, `name`, `detail` or `fingerprint`.
- Stored in `<store>/server-uplink.json` (`src/servers/uplinkStore.ts`), key and login in plain text.

### Uplink states

While an attempt runs, the last failure stays shown.

| `state` | When | Next attempt after |
|---|---|---|
| `connecting` | no result yet | — |
| `connected` | the portal opened its first connection over the link, which its first check does at once | — |
| `unreachable` | no connection, a timeout, a lost link, `LINK_OFF`, or a front that passes no WebSocket on | `SERVER_RETRY_MS` |
| `in_use` | `LINK_IN_USE` | `SERVER_RETRY_MS` |
| `outdated` | `LINK_VERSION`, or a cc without `acceptsLinks: true` in its health ([rest.md](rest.md)) | `SERVER_RETRY_MS` |
| `not_cc` | something else answers there; a redirect too, since none is followed | `SERVER_RETRY_MS` |
| `login_refused` | 401 or 403 without a code of the portal's | `UPLINK_REFUSED_RETRY_MS` |
| `certificate` | the certificate is neither trusted by the system nor the accepted one; `fingerprint` is the one to accept | `UPLINK_REFUSED_RETRY_MS` |
| `key_refused` | `LINK_KEY_REFUSED` | `UPLINK_REFUSED_RETRY_MS` |
| `self` | `LINK_IS_SELF` | `UPLINK_REFUSED_RETRY_MS` |

- `name` is the portal's own name, sent with every connection, so a rename shows within one `SERVER_POLL_MS`. It is kept while the link is lost.
- When an upgrade fails without one of the codes below, `GET <address>/api/health` tells an older cc, another program and a front without WebSockets apart. That request carries the login and **never the key**.

## The endpoint

`/api/servers/link` (`LINK_PATH`) below the portal's address, a WebSocket upgrade only. `CC_BASE_PATH` is stripped first and the [Origin check](websocket.md#websocket-protocol) applies.

| Request | Value |
|---|---|
| subprotocol | `cc-link.1` (`LINK_PROTOCOL`) |
| `x-cc-link-key` | the key |
| `x-cc-link-boot` | the dialling cc's `BOOT_ID` |
| `Authorization` | the stored login as Basic, for a front before the portal |

A refusal is a plain HTTP answer with `{error, code}`. The first matching row wins:

| Code | Status | When |
|---|---|---|
| `LINK_KEY_REFUSED` | 403 | no server on the list has this key |
| `LINK_IS_SELF` | 409 | the boot id is the portal's own |
| `LINK_VERSION` | 400 | `cc-link.1` is not among the subprotocols |
| `LINK_IN_USE` | 409 | a link that lives holds this entry |
| `LINK_OFF` | 503 | the portal is stopping, or is a headless-family server |

- **One link per entry; the first keeps it while it lives.** When another arrives, the portal pings the open one. Anything received from it within `LINK_CHALLENGE_MS` refuses the newcomer, so two ccs with one key never take turns. Silence ends the old link and admits the newcomer. Arrivals for one entry are handled one after another.
- A new key and a removal end the link at once. That cc dials again and is told `LINK_KEY_REFUSED`.
- Inside the link: no compression, and a CONNECT stream per connection with the header `cc-name`, the portal's name URI-encoded. The dialling cc ignores the authority a stream names and joins it to the address it listens on itself, so the portal reaches nothing else through it. That is its `HOST` where that names one address, and loopback where it binds all.
- Over the link the portal sends `Host: localhost`, and `Origin` is rewritten to match ([Forwarding](servers.md#forwarding)).

## Certificates

Whoever answers at the address is sent the key and gets full control of the dialling cc. Over `https:` nothing is written to a connection, neither the upgrade nor the health read, before its certificate passed: one the system trusts for that host, or the one whose SHA-256 fingerprint the user accepted. Any other stops the attempt with state `certificate`. A certificate the system trusts needs no acceptance, also where another was accepted before. Over `http:` nothing is checked.

## Dead links and retries

- **The portal** checks the server over the link like any other. After `SERVER_TIMEOUTS_TO_CUT` timeouts in a row it reads `unreachable` and the link is ended, within [the bound of a hanging server](servers.md#when-a-result-takes-effect). A link that closes makes it `unreachable` at once.
- **The dialling cc** pings every `UPLINK_TICK_MS`, and ends the link after `UPLINK_SILENT_TICKS` ticks in a row with nothing received. It counts ticks and not time, so a computer that slept does not cut a healthy link on waking. The pings also keep a front from closing an idle link.
- **A cc that stops or restarts** ends its links before its replacement starts, which would be refused otherwise. The portal's end goes at once. The dialling end takes no new connection and goes after `UPLINK_LINGER_MS`, so the last line of a restart asked for through the link still arrives. While the restart waits for running turns the link stays up.

**Once the network is back, a link is open again within 15 s.** At most one step is hanging at that moment, and each has its own limit:

| Hanging | Ends after | Then | In all |
|---|---|---|---|
| an open link that no longer carries anything | `UPLINK_SILENT_TICKS` × `UPLINK_TICK_MS` = 9 s | `SERVER_RETRY_MS` 2 s + `LINK_CHALLENGE_MS` 2 s | **13 s** |
| the upgrade, its whole answer included | `UPLINK_ANSWER_MS` = 8 s; no health read follows a timeout | the same | 12 s |
| the connect, TLS included | `SERVER_CONNECT_TIMEOUT_MS` = 5 s | the same | 9 s |
| the health read after a failed upgrade, its connect included | `SERVER_PROBE_TIMEOUT_MS` = 5 s | the same | 9 s |

- To each come the round trips of one attempt. The challenge is waited out only if the portal still holds the old link.
- The bound is about hangs. A refusal that came back meanwhile, such as the certificate of a hotel's login page, is tried again after `UPLINK_REFUSED_RETRY_MS`, or at once when the uplink is saved.
- Constants: `src/servers/timing.ts`.

## Limits and exposures

- **The key admits a server to the portal's origin.** Whoever has it can appear as that server, whose pages can drive the portal and every other server ([servers.md](servers.md#limits-and-exposures)). It is 256 random bits; the portal stores its SHA-256 hash and shows the key once.
- The dialling cc gives the portal full control, as a server with an address does to whoever reaches it.
- The receive window follows the line between `LINK_WINDOW_MIN` and `LINK_WINDOW_MAX` (`src/servers/linkSession.ts`), so a transfer starts slowly and grows with it. All connections share one TCP connection: on a lossy line one lost packet delays all of them.
- **On a slow line a small answer waits behind a large transfer**, for as long as the line needs for the window under way.
  - One direction busy: the window stays at `LINK_WINDOW_MIN`, 64 KB, so about a quarter of a second at 2 Mbit/s and about a second at 400 kbit/s. About every 30 s the line is measured anew, and an answer waits longer then ([window rule](../components/servers.md#srcservers)).
  - Both directions busy: a small request waits in both queues, and the window can also grow above the smallest, since each end's measurement of the line contains the queue of the other direction.
  - Small answers at 2 Mbit/s with a 50 ms round trip, beside a download alone: median 254 ms, longest 433 ms. Beside a download and an upload: median 387 ms, longest 1,021 ms, with one window at up to 256 KB.
- A portal that freezes for the time of the silent ticks loses its links; they return by themselves.
- A front that takes longer than `UPLINK_ANSWER_MS` to answer an upgrade never connects.
- After a login or certificate is put right on the portal's side alone, up to `UPLINK_REFUSED_RETRY_MS` pass before the next attempt.

**Pins:** `tests/servers-store.test.mjs`, `tests/servers-uplink-store.test.mjs`, `tests/servers-link-session.test.mjs`, `tests/servers-link-window.test.mjs`, `tests/servers-link-endpoint.test.mjs`, `tests/servers-uplink.test.mjs`, `tests/servers-uplink-tls.test.mjs`, `tests/servers-link-real-cc.test.mjs`, `tests/servers-link-network.test.mjs`, `tests/servers-routes.test.mjs`, `tests/servers-monitor.test.mjs`.
