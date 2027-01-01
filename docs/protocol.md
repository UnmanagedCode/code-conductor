# Protocol

> See also: [README](../README.md)
>
> Framing cc's pages in another app and the `postMessage` contract with its host: [embedding.md](embedding.md).
>
> This file is the protocol between cc and the **Claude CLI / its own clients** — the subprocess stream, the WebSocket messages, the REST and MCP surface. The protocol between cc and a **System provider** (the NDJSON stdio contract for running commands and reading/writing files on another machine) is its own document: [systems-protocol.md](systems-protocol.md).

## [fuse-event-log.md](protocol/fuse-event-log.md) — the event log file format

- [The FUSE-union daemon's policy event log](protocol/fuse-event-log.md#the-fuse-union-daemons-policy-event-log)

## [headless.md](protocol/headless.md) — the headless run's output: the result, its exit codes and the output formats

- [Headless run result](protocol/headless.md#headless-run-result)
- [Output formats](protocol/headless.md#output-formats)
- [Structured output](protocol/headless.md#structured-output)
- [Replay result](protocol/headless.md#replay-result)

## [mcp.md](protocol/mcp.md) — params, session resolution, renewal and idle wake

- [MCP tool protocol](protocol/mcp.md#mcp-tool-protocol)

## [mcp-results.md](protocol/mcp-results.md) — validation, result budget and format, rendered reads, refusals

- [MCP tool results and refusals](protocol/mcp-results.md#mcp-tool-results-and-refusals)

## [playbooks.md](protocol/playbooks.md) — the playbook wire contract, worker tools and its REST surface

- [Playbooks](protocol/playbooks.md#playbooks)

## [rest.md](protocol/rest.md) — error bodies, caching, the project and session endpoints, conductor topics, and the link dispatch

- [REST endpoints](protocol/rest.md#rest-endpoints)
- [Topics](protocol/rest.md#topics) — `/api/topics`: topics and conductor membership
- [Links](protocol/rest.md#links) — `/api/links/*`, the `#open/<kind>/` link dispatch

## [rest-instances.md](protocol/rest-instances.md) — instance, worktree, commit and admin endpoints, event paging and lineage

- [REST endpoints: instances, worktrees and admin](protocol/rest-instances.md#rest-endpoints-instances-worktrees-and-admin)

## [rest-settings.md](protocol/rest-settings.md) — settings, voice, auth and cost endpoints, response headers and static routes

- [REST endpoints: settings, voice, auth and costs](protocol/rest-settings.md#rest-endpoints-settings-voice-auth-and-costs)
- [Base path and reverse proxies](protocol/rest-settings.md#base-path-and-reverse-proxies) — `CC_BASE_PATH`, both proxy styles, the proxy contract

## [servers.md](protocol/servers.md) — other ccs forwarded under `/servers/<id>/`: the list, their states, what each hop sends

- [REST: `/api/servers`](protocol/servers.md#rest-apiservers)
- [States](protocol/servers.md#states)
- [Forwarding](protocol/servers.md#forwarding)
- [Failures](protocol/servers.md#failures)
- [Limits and exposures](protocol/servers.md#limits-and-exposures)

## [servers-link.md](protocol/servers-link.md) — a server that dials in: the uplink, the endpoint, dead links

- [REST: `/api/servers/uplink`](protocol/servers-link.md#rest-apiserversuplink)
- [The endpoint](protocol/servers-link.md#the-endpoint)
- [Certificates](protocol/servers-link.md#certificates)
- [Dead links and retries](protocol/servers-link.md#dead-links-and-retries)
- [Limits and exposures](protocol/servers-link.md#limits-and-exposures)

## [subprocess.md](protocol/subprocess.md) — the CLI stream, its hooks and the session env

- [Subprocess protocol](protocol/subprocess.md#subprocess-protocol)

## [websocket.md](protocol/websocket.md) — the handshake and the client/server message types

- [WebSocket protocol](protocol/websocket.md#websocket-protocol)

## [ws-events.md](protocol/ws-events.md) — event kinds, their fields and the instance summary

- [WebSocket event payloads](protocol/ws-events.md#websocket-event-payloads)

## Plugin system

The plugin manifest schema, reverse proxy (`/plugins/<id>/*`), bridge protocol, `/api/plugins` REST surface, **child MCP wire contract**, Plugin Library, and compliance checklist are documented in [docs/plugins.md](plugins.md).
