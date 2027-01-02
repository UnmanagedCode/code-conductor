# Protocol: servers (forwarding to other ccs)

One cc (the **portal**) keeps a list of the user's other ccs ("servers") and forwards each under `/servers/<id>/`, so a browser that reaches only the portal can use them all. It reaches a server at an address, or over a connection that server opened itself ([servers-link.md](servers-link.md)). Modules: [components/servers.md](../components/servers.md). The UI that shows them: [features/servers.md](../features/servers.md), [components/servers-ui.md](../components/servers-ui.md).

A cc reached at an address needs no setup: its client derives its base from the page's directory (`shared/appUrl.ts`), and the portal names the mount in one request header. It must be new enough to say `canBeServer: true` ([States](#states)).

## REST: `/api/servers`

`ServerRow` (`shared/wireRows.ts`) = `{id, name, letters, color, url, hasLogin, status: {state, waiting, detail}}`. `url` is `null` and `hasLogin` false for a server that dials in. No answer, frame or log line holds a stored login's user name or password, and none but the two below holds a key.

| Route | Body | Answer | Refusals |
|---|---|---|---|
| `GET /api/servers` | — | `{name, servers: ServerRow[]}`: this cc's own name, and the list in display order | — |
| `PUT /api/servers/name` | `{name}` | `{name}`, the one now in effect | `SERVER_NAME_INVALID` |
| `POST /api/servers` | `{name, letters, color, url, login?}` | **201** `{server}` (appended last) | the field codes, `SERVER_URL_TAKEN`, `SERVER_IS_SELF` |
| `POST /api/servers` | `{name, letters, color, dialsIn: true}` | **201** `{server, key}`: a server that dials in, and the key it does so with. Only this answer and the next show it | the field codes, `SERVER_KIND_FIXED` |
| `POST /api/servers/:id/key` | — | `{key}`, a new one; the old one stops at once and its link is cut | `SERVER_NOT_FOUND`, `SERVER_KIND_FIXED` |
| `PATCH /api/servers/:id` | any of the same; an omitted field keeps its value, `login: null` removes the login, `{user, password}` replaces it | `{server}` | as POST, `SERVER_NOT_FOUND`, `SERVER_KIND_FIXED` |
| `PUT /api/servers/order` | `{ids}` | `{servers}` | **400** `SERVER_ORDER_MISMATCH` (not every current id exactly once) |
| `DELETE /api/servers/:id` | — | `{ok: true}` | `SERVER_NOT_FOUND` |
| `POST /api/servers/test` | `{url?, login?, id?}`; with `id`, an omitted field is the stored one | **200** `{result: {state, detail}}`; nothing is saved | the codes saving that address would answer, and `SERVER_IS_SELF` for any address of the portal's |
| `/api/servers/uplink` | | the portal this cc dials itself | [servers-link.md](servers-link.md#rest-apiserversuplink) |

| Field | Rule | Code (400) |
|---|---|---|
| `name` | trimmed, inner whitespace collapsed, 1 to `SERVER_NAME_MAX` characters; need not be unique | `SERVER_NAME_INVALID` |
| `letters` | trimmed, 1 to `SERVER_LETTERS_MAX` code points | `SERVER_LETTERS_INVALID` |
| `color` | one of `TOPIC_COLOR_IDS` (`shared/topics.ts`) | `SERVER_COLOR_UNKNOWN` |
| `url` | `http:` or `https:`, optional path; no query, fragment or user name. Stored as origin + path without trailing slashes. The refusal never quotes the value | `SERVER_URL_INVALID` |
| `login` | `null` or `{user, password}`: `user` not empty and without `:`, neither with control characters | `SERVER_LOGIN_INVALID` |

- **409** `SERVER_URL_TAKEN`: another entry has the same address. Host case, a default port and trailing slashes do not make a different one; another port does, and so does another name for the same computer.
- **409** `SERVER_IS_SELF`: POST, and PATCH with a changed `url`, check the address first; a health answer with the portal's own `BOOT_ID` (`src/bootId.ts`) is the portal, by whatever name or front it was reached.
- An address that does not answer is saved. If it turns out to be the portal's own, it shows as `self`.
- **409** `SERVER_KIND_FIXED`: an address or a login for a server that dials in, or a key for one that does not. A server never changes from one kind to the other.
- **404** `SERVER_NOT_FOUND`.

### This cc's own name

Every cc has one. The portal shows it on the house icon, in its notifications and in the texts about servers.

- **Saved:** the rule of a server's `name` above, kept as `name` in `<store>/servers.json`. A blank string removes it, and the default applies again; anything that is not a string is refused.
- **Default** (`defaultCcName`, `src/servers/defaultName.ts`), read anew each time and never stored: `CC_DEFAULT_NAME` if set, else the computer's name up to its first dot, else `Code Conductor` when that is empty or `localhost`. Tidied like a saved one and cut to `SERVER_NAME_MAX`.
- **Docker:** `docker/compose.yaml` sets `CC_DEFAULT_NAME` to `CC_HOSTNAME`, else the compose project name, since a container's hostname is its id.
- It is separate from the name a portal's list gives this cc.

### The hint

`{t:'servers'}` ([websocket.md](websocket.md)) goes to every client after each write that changed the list or this cc's own name and after each change of a server's `state`, `waiting` or `detail`. The uplink sends it too ([servers-link.md](servers-link.md#rest-apiserversuplink)).

## States

The portal checks each server with `GET /api/health`. The first matching row wins; redirects are never followed.

| `state` | When | Forwarded to |
|---|---|---|
| `checking` | no result yet: just added, address or login edited, the portal just started | the request waits for the first result |
| `login_refused` | 401 or 403 | no |
| `unreachable` | DNS, connect or TLS error (a self-signed certificate included), a timeout, or 502/503/504. A server that dials in: also while it has no link, with the detail `it is not connected` | no |
| `not_cc` | any other answer that is not a cc's (200 JSON with `app: 'code-conductor'` and a string `bootId`) | no |
| `self` | a cc with the portal's own `bootId` | no |
| `outdated` | a cc whose `canBeServer` is not exactly `true` ([rest.md](rest.md)) | no |
| `ok` | a cc whose `canBeServer` is `true` | yes |

- An older cc shown under the portal's address would overwrite the portal's own settings in the browser, so `outdated` is never forwarded. One that is `ok` keeps its browser state and notifications apart from the portal's ([browser-state.md](../components/browser-state.md)). It turns `ok` by itself once it says so.
- A server that dials in is checked over its link, from the moment that opens. Without one it is `unreachable` at once, also right after the portal started, and nothing is checked.
- `detail` is a short cause for a state other than `ok`, such as `HTTP 404`.
- `waiting` is read from the server's `GET /api/instances` when it is `ok`: the number its own sidebar header shows as waiting on the user (`waitingCount`, `shared/needsYou.ts`). A failed or malformed read leaves it `null` and does not change the state.

### When a result takes effect

- **An answer or a definite failure: at once.** Definite is every error that is not a timeout, and a front's 502/503/504.
- **A timeout: on the `SERVER_TIMEOUTS_TO_CUT`th in a row.** An earlier one changes nothing: the state stays, forwarding goes on, open connections are untouched. Any answer resets the count.
- The next check is `SERVER_POLL_MS` after an `ok` one ended, `SERVER_RETRY_MS` after any other and after a first timeout. A forwarded request that could not reach the server brings the next check forward, but never while a first timeout is pending.
- A hang is cut at most `SERVER_POLL_MS` + 3 × `SERVER_PROBE_TIMEOUT_MS` + `SERVER_RETRY_MS` after it starts. The longest case starts right after a health answer: only the health read decides, so the `waiting` read uses up that check's time and the check still counts as `ok`; the poll wait, a first timeout, the retry wait and a second timeout follow. A cc that is silent for less than two timeouts and the retry between them keeps everything.
- Constants: `src/servers/timing.ts`.
- A headless-family server ([rest.md](rest.md), `focus`) checks and forwards nothing: its servers read `checking`, and `/servers/<id>/` answers `SERVER_UNREACHABLE`.

## Forwarding

`/servers/<id>/<path>` reaches the server as `<address path>/<path>`, query kept. `/servers/<id>` answers 301 to `<prefix>/`. `<prefix>` is the request's base (`requestBase`, `src/basePath.ts`) + `/servers/<id>`, so a cc nested in another works too. Bodies are streamed, never parsed or buffered.

**Request, portal → server**

| Header | Sent |
|---|---|
| `Host` | the address's `host[:port]`, so a front that routes by it finds the server |
| `Origin` | absent stays absent. One that passes `upgradeOriginAllowed` against the portal's `Host` becomes the address's origin. Any other passes unchanged, so a foreign site stays recognisable |
| `Authorization` | the stored login as Basic. With none stored, an inbound `Basic` is dropped (it is for the portal's own front) and any other scheme passes |
| `Cookie` | only cookies named `<id>.<name>`, sent as `<name>` |
| `X-CC-Forwarded-Base` | `<prefix>` |
| `Connection`, `Keep-Alive`, `Proxy-*`, `TE`, `Trailer`, `Upgrade` | dropped; an upgrade sets `Connection` and `Upgrade` again |

**Response, server → browser**

| Header | Becomes |
|---|---|
| the portal's own security headers | removed; the server's stay (`proxiedHeaders`, `src/securityHeaders.ts`) |
| `WWW-Authenticate` | dropped, or the browser would ask for a password for the portal's address |
| `Set-Cookie` | the name becomes `<id>.<name>`, `Path` is mapped like `Location`, `Domain` is dropped. A script reading `document.cookie` sees the prefixed name |
| `Location` | root-relative or on the server's own host: the address path is removed and `<prefix>` added, unless it is under `<prefix>` already. Relative, or on another host: unchanged |
| the hop-by-hop headers above and `Transfer-Encoding` | dropped; the portal sets its own |
| any other | the bytes the server sent; `Content-Length` goes last (`writeHead`, `src/httpRelay.ts`) |

**`X-CC-Forwarded-Base` on the receiving cc**: used in place of its `CC_BASE_PATH` when it is a clean path prefix (the segment rule of `parseBasePath`), for what its plugin proxy tells plugins and browsers ([plugins/runtime.md](../plugins/runtime.md)). Anything else is ignored.

**WebSockets.** The portal's own [Origin check](websocket.md#websocket-protocol) comes first, so a foreign page is refused before a server is contacted. The upgrade then carries the headers above, so the server's own check passes on its own terms. A browser's upgrade keeps an `Origin`, so `/api/terminal` still refuses it. An answer other than 101 is relayed with its status and body.

## Failures

| Case | Answer |
|---|---|
| unknown id | **404** `SERVER_NOT_FOUND` |
| `unreachable`, the connection fails, or the answer cannot be passed on: not valid HTTP, a status below 200, a 101 to a plain request, or a head Node refuses to write (`relayResponse`, `src/httpRelay.ts`) | **503** `SERVER_UNREACHABLE`; the request to the server is destroyed |
| `outdated` / `not_cc` / `login_refused` / `self` | **502** `SERVER_OUTDATED` / `SERVER_NOT_CC` / `SERVER_LOGIN_REFUSED` / `SERVER_IS_SELF` |
| the same for an upgrade | a raw 404, or 503 for every state |
| the server goes down or hangs, its address or login is edited, its link ends, it is removed | every open request and socket to it is cut: 503 if nothing was sent yet, else the connection is dropped |
| the server drops mid-response | the browser's response is destroyed, never ended as if complete |
| the browser leaves | the request to the server is destroyed |

- Body: `{error, code}`. A request whose `Accept` names `text/html` gets a small page instead. Every `SERVER_PAGE_REFRESH_S` seconds it asks the portal for its own address and, on any answer, loads itself again; without one it keeps asking. So a frame or a tab that holds it opens the server by itself once that is back, at the address it has, `#…` included. It needs JavaScript, as the UI does.
- A forwarded request has no answer timeout, since some cc routes take minutes; the checks bound a hang instead.

## Limits and exposures

- Over plain HTTP/1.1 a browser opens about six connections per origin, and all servers share the portal's. A hanging server can hold them until it is cut ([above](#when-a-result-takes-effect)). HTTP/2 has no such limit.
- Every server's pages run on the portal's origin: one compromised server, or whatever later answers at its address, can drive the portal and every other server.
- The portal has no login and supplies the stored ones: whoever reaches the portal can use every server on the list.
- Logins are stored in plain text in `<store>/servers.json`, and of a key only its hash. Only HTTP Basic is supported; a front with a login form or single sign-on reads as `not_cc`.
- A cc version that knows no servers that dial in sets a `servers.json` that lists one aside whole, this cc's own name included: it starts with an empty list and the default name, and the file stays beside it as `servers.json.corrupt-<ms>`.

**Pins:** `tests/servers-default-name.test.mjs`, `tests/servers-store.test.mjs`, `tests/servers-routes.test.mjs`, `tests/servers-probe.test.mjs`, `tests/servers-monitor.test.mjs`, `tests/servers-proxy.test.mjs`, `tests/servers-ws.test.mjs`, `tests/servers-real-cc.test.mjs`, `web/e2e/servers.spec.ts`.
