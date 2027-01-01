# Components: servers (forwarding to other ccs)

The contract (REST, states, headers, failures) is [protocol/servers.md](../protocol/servers.md), and for a server that dials in [protocol/servers-link.md](../protocol/servers-link.md). The UI: [servers-ui.md](servers-ui.md).

## `src/servers/`

- **defaultName.ts** — `defaultCcName`: the name this cc goes by until one is saved.
- **store.ts** — the list and this cc's own name, through `jsonDocument` (`cached`), validation and refusals. Two files: `<store>/servers.json` holds the name and the servers with an address; `<store>/servers-dialin.json` holds those that dial in and the order of both kinds. `servers.json` names none of the second kind, since a cc that does not know it would set the whole list aside. `listServers` merges them: an id `order` misses goes last, one it has too many is ignored. `listServers`, `addServer`, `updateServer`, `removeServer`, `reorderServers`; `ccName()` (the saved name, else the default) and `setCcName` (blank removes it); For a server that dials in: `addDialInServer` and `renewServerKey` return the key, of which only the hash is stored, and `serverByKey` finds the server. `previewServer` / `previewServerAddress` throw what a save would without writing. `onServersChanged(fn)` fires once per landed write and returns the unsubscribe. A `ServerRecord` is an `AddressedServer` (with `url` and `login`) or a `DialInServer` (`url: null`, `keyHash`); only `src/servers/` and `src/routes/servers.ts` read one.
- **timing.ts** — every limit, and `ServerTiming`, the part a test shortens through `createServer({serverTiming})`.
- **outbound.ts** — `openServerRequest`, the one place that opens a request to a server: http or https, the address path joined, `Host`, the login, the connect timeout, TCP keep-alive on a connection of its own. A `ServerTarget` with `dial` is reached over the connection that opens: no agent, one link stream per request, destroyed when the response closes. Also what counts as a timeout (`isServerTimeout`) and the shown cause (`serverErrorDetail`).
- **probe.ts** — one check: `probeHealth` (the health read and what it says, also used by `uplink.ts`), `probeServer` (the state), `readWaiting` (the count, `waitingCount` of `shared/needsYou.ts`), `checkServer` (both under one deadline). None throws.
- **monitor.ts** — `createServerMonitor`: a check loop, a keep-alive agent and the open traffic per server.
  - `admit(id)` is what the proxy asks before every request: a `route`, a refusal, or null for an unknown id. It waits while a server is `checking`.
  - `route.open` sends a request, `route.track(cut)` registers it for cutting, `route.failed()` brings the next check forward.
  - A server that dials in is watched while it has a link, with the link's target; `links` (`createServerLinks`) says when one opens or ends. Its second timeout in a row also ends the link.
  - An edited address or login and a new link get a new watch, so a check still running for the old one reports nothing.
  - `server.ts` starts it on `listening` (not on a headless-family server) and stops it on `close`. Timers are `unref`'d. With an empty list it arms no timer and opens no connection.
  - It logs one line per state change: id, name, state, detail.
- **proxy.ts** — `buildServerProxy({monitor, basePath})` → `{handler, handleUpgrade}`, mounted at `/servers` after `/plugins`; the header rules of each hop.
- **uplinkStore.ts** — the cc this one dials: `<store>/server-uplink.json`. `readUplink`, `setUplink`, `acceptCertificate`, `removeUplink`.
- **linkSession.ts** — what both ends of a link share: HTTP/2 inside one `ws` WebSocket, the names on the wire, the limits.
  - `portalEnd(ws)` → `connect(name)` opens a stream as a `Duplex`. `diallerEnd(ws, accept)` joins each stream to where `accept` says. Both must be called in the WebSocket's `open` event, or the first frames are lost.
  - **Window rule** (`tuneWindows`): the receive window starts at `LINK_WINDOW_MIN`, doubles while a round trip brings at least a third of it in about the bare line's time, and halves once round trips show a queue. The bare line's round trip is measured apart, since every sample of a download contains its own queue: when bulk data flows and the last such measurement is missing or older than `BASE_PERIOD_MS`, this end narrows the window to `BARE_WINDOW` until what is under way has arrived, and measures then. The window per stream is also capped by `LINK_BUFFER_BUDGET` shared among the streams nobody reads. Only messages that can be bulk data are measured, or the two ends' pings would answer each other for ever.
  - **Cost of measuring the bare line**, once per `BASE_PERIOD_MS` of bulk data. Meanwhile the link carries next to nothing new, small answers included:
    1. Draining: what is under way arrives first. On a slow line this is the longest part, up to a full window at the line's speed.
    2. Measuring: a round trip during which no bulk data arrived. With the one that found the line still busy, about two round trips or more.
    3. Growing back: this end sets the former window again, which reaches the sender only as data arrives. With a large window on a fast line that takes several more round trips.

    | Line, one download running | At `BARE_WINDOW` (1 and 2) | Growing back (3) |
    |---|---|---|
    | fast, 50 ms round trip | 163 ms | about 740 ms, to a window of 8 MB |
    | fast, 250 ms round trip | 545 ms | not measured |
    | 400 kbit/s, 50 ms round trip | about 1.4 s | none: the window is the smallest |
  - The portal resets a stream it gives up with CANCEL. Without a code the dialling end would keep the stream and its TCP connection.
- **links.ts** — the portal's end: `createServerLinks` answers upgrades at `LINK_PATH`, holds one link per server and ends those whose server was removed or got a new key.
- **uplink.ts** — the dialling end: `createServerUplink` dials what `uplinkStore.ts` holds, tells failures apart, tries again, watches for silence. Every connection comes from `openChecked`, which lets none through before its certificate passed. `ownAddress` is where streams are joined to: what the server listens on, a wildcard bind over loopback.

`server.ts` starts links, monitor and uplink on `listening` (none on a headless-family server). Its `stopServers` ends both kinds of link, on `close` and first of all in a restart ([restart.md](restart.md)).

## `src/routes/servers.ts`

`mountServers(r, {monitor, uplink})`, beside `mountTopics`: the `/api/servers` routes, this cc's own name and its uplink included, and the self check before a save.

## `src/httpRelay.ts`

What this proxy and the plugin proxy share: `relayResponse(up, res, {headersOf, onError})` streams an upstream answer and destroys the client's response when it is cut short; an answer whose status is not final (`isFinalStatus`) or whose head Node refuses to write to that response goes to `onError` like a failed connection, so nothing an upstream sends throws out of it; `joinSockets(a, b)` pipes two upgraded sockets and tears both down together.

## `shared/servers.ts`

`SERVER_NAME_MAX`, `tidyName` (a name as it is stored), `SERVER_LETTERS_MAX`, `isServerId`, `serverPath(id)`; `serverHash(id, hash)` and `parseServerHash(hash)`, the place `#server/<id>/…` of the page that shows a server.
