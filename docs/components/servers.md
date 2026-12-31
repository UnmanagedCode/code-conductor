# Components: servers (forwarding to other ccs)

The contract (REST, states, headers, failures) is [protocol/servers.md](../protocol/servers.md).

## `src/servers/`

- **store.ts** — the list, `<store>/servers.json` through `jsonDocument` (`cached`), validation and refusals. `listServers`, `addServer`, `updateServer`, `removeServer`, `reorderServers`; `previewServer` / `previewServerAddress` throw what a save would without writing. `onServersChanged(fn)` fires once per landed write and returns the unsubscribe. A `ServerRecord` holds the login; only `src/servers/` and `src/routes/servers.ts` read one.
- **timing.ts** — every limit, and `ServerTiming`, the part a test shortens through `createServer({serverTiming})`.
- **outbound.ts** — `openServerRequest`, the one place that opens a request to a server: http or https, the address path joined, `Host`, the login, the connect timeout. Also what counts as a timeout (`isServerTimeout`) and the shown cause (`serverErrorDetail`).
- **probe.ts** — one check: `probeServer` (the state), `readWaiting` (the count), `checkServer` (both under one deadline). None throws.
- **monitor.ts** — `createServerMonitor`: a check loop, a keep-alive agent and the open traffic per server.
  - `admit(id)` is what the proxy asks before every request: a `route`, a refusal, or null for an unknown id. It waits while a server is `checking`.
  - `route.open` sends a request, `route.track(cut)` registers it for cutting, `route.failed()` brings the next check forward.
  - An edited address or login gets a new watch, so a check still running for the old one reports nothing.
  - `server.ts` starts it on `listening` (not on a headless-family server) and stops it on `close`. Timers are `unref`'d. With an empty list it arms no timer and opens no connection.
  - It logs one line per state change: id, name, state, detail.
- **proxy.ts** — `buildServerProxy({monitor, basePath})` → `{handler, handleUpgrade}`, mounted at `/servers` after `/plugins`; the header rules of each hop.

## `src/routes/servers.ts`

`mountServers(r, {monitor})`, beside `mountTopics`: the `/api/servers` routes and the self check before a save.

## `src/httpRelay.ts`

What this proxy and the plugin proxy share: `relayResponse(up, res, {headersOf, onError})` streams an upstream answer and destroys the client's response when it is cut short; `answerHead(req, upRes, headersOf)` is the head to answer with and throws for one that cannot be passed on, which the relay reports through `onError` like a failed connection, so nothing an upstream sends throws out of it; `joinSockets(a, b)` pipes two upgraded sockets and tears both down together.

## `shared/servers.ts`

`SERVER_NAME_MAX`, `SERVER_LETTERS_MAX`, `isServerId`, `serverPath(id)`.
