# Plugin system

> See also: [README](../README.md)


Building a plugin's UI (the host contract, security advisories, an optional reference setup): [docs/plugin-ui.md](plugin-ui.md).

## [info-pages.md](plugins/info-pages.md) — a Library entry's info page: the `infoBranch` field, the branch layout, theme pairs, limits, caching

- [The catalog field](plugins/info-pages.md#the-catalog-field)
- [The branch](plugins/info-pages.md#the-branch)
- [How a page is laid out](plugins/info-pages.md#how-a-page-is-laid-out)
- [Limits](plugins/info-pages.md#limits)
- [When changes appear](plugins/info-pages.md#when-changes-appear)
- [When a page cannot be shown](plugins/info-pages.md#when-a-page-cannot-be-shown)
- [Offline catalogs](plugins/info-pages.md#offline-catalogs)
- [Known limits](plugins/info-pages.md#known-limits)

## [manifest.md](plugins/manifest.md) — the `conductor.plugin.json` schema

- [Manifest — `conductor.plugin.json` at the plugin project root](plugins/manifest.md#manifest--conductorpluginjson-at-the-plugin-project-root)

## [runtime.md](plugins/runtime.md) — reverse proxy, bridge, host exec and terminal, theme, auto-start, backend logs and exit history

- [Reverse proxy — `/plugins/<id>/*`](plugins/runtime.md#reverse-proxy--pluginsid)
- [Bridge protocol — `/pluginBridge.js`](plugins/runtime.md#bridge-protocol--pluginbridgejs)
- [Host exec — `POST /api/exec`](plugins/runtime.md#host-exec--post-apiexec)
- [Host terminal — `GET /api/terminal` (WebSocket)](plugins/runtime.md#host-terminal--get-apiterminal-websocket)
- [Theme stylesheet — `/pluginTheme.css`](plugins/runtime.md#theme-stylesheet--pluginthemecss)
- [Authoring playbooks from a plugin](plugins/runtime.md#authoring-playbooks-from-a-plugin)
- [Auto-start](plugins/runtime.md#auto-start)
- [Backend output and exit history](plugins/runtime.md#backend-output-and-exit-history)

## [rest.md](plugins/rest.md) — `/api/plugins`, the Plugin Library and its catalogs

- [REST — `/api/plugins`](plugins/rest.md#rest--apiplugins)

## [tools.md](plugins/tools.md) — MCP forwarding, tool audience, typed tools, dynamic tools, the compliance checklist

- [Plugin MCP forwarding — child wire contract (pinned)](plugins/tools.md#plugin-mcp-forwarding--child-wire-contract-pinned)
- [Tool audience](plugins/tools.md#tool-audience)
- [Typed plugin tools (both formats)](plugins/tools.md#typed-plugin-tools-both-formats)
- [Dynamic tools (reported by the backend)](plugins/tools.md#dynamic-tools-reported-by-the-backend)
- [Plugin-compliance checklist](plugins/tools.md#plugin-compliance-checklist)

## [widgets.md](plugins/widgets.md) — a tool that shows a page in the chat: the `widget` reply field, sizes, what the page receives, replies, a complete example

- [The reply field](plugins/widgets.md#the-reply-field)
- [Size and place](plugins/widgets.md#size-and-place)
- [What the page receives](plugins/widgets.md#what-the-page-receives)
- [Rules for a widget page](plugins/widgets.md#rules-for-a-widget-page)
- [Example: yes/no buttons](plugins/widgets.md#example-yesno-buttons)
- [Known limits](plugins/widgets.md#known-limits)
