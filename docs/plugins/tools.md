# Plugin system: plugin MCP tools and compliance

## Plugin MCP forwarding — child wire contract (pinned)

The conductor POSTs `{tool, arguments, caller:{sessionId, project}, format, widgetVersion?}` (JSON) to the manifest `mcp.endpoint`; `format` is `"text"` or `"json"` — the format the MCP caller asked for (the REST alias always sends `"json"`; agents' own MCP config sends `"text"`). A plugin that ignores `format` keeps working in text. `widgetVersion` is there only when the reply may carry a [chat widget](widgets.md). The child returns **HTTP 200 for EVERY well-formed tool invocation** with a success body (below) or `{error: "<message>", code?, details?}` — unknown tool, bad arguments and tool-level failures are all `200 + {error}`. A **non-200 means a transport-level failure only** (malformed envelope, plugin bug) and surfaces to the MCP client as an HTTP-coded error; `200 + {error}` surfaces as a tool error carrying `code` when one is sent, else `TOOL_ERROR`, plus its `details` object when one is sent (rules in [Typed plugin tools](#typed-plugin-tools-both-formats) → 6). A tool whose manifest declares no `outputSchema` is **text-only**: absent from JSON format and the REST alias. Calls are aborted at `mcp.timeoutMs`. Tool names are namespaced `<plugin-id>__<tool>`; argument validation against the declared `inputSchema` happens in the conductor **before** any forward. Visibility: see [Tool audience](#tool-audience); a disabled plugin's tools are absent, so calling one refuses as an unknown tool.

**Raw-text results (opt-in, additive).** On a tool with no `outputSchema`, a success body may return `{text, meta?, widget?}` **instead of** `{result}`; a typed tool's only text-format success shape is `{text, meta?, widget?}` (see [Typed plugin tools](#typed-plugin-tools-both-formats)). The rendering below is the same for both kinds of tool. `text` is one string **or** a list of strings; each becomes a **raw, UNESCAPED** `content[]` block (text format). With a non-null `meta`, a compact-JSON block holding `meta` comes first, then one raw block per `text` entry. With `meta` omitted or `null`, a **single string** `text` is the whole result: exactly one raw block, no metadata block (the shape of cc's own rendered read tools). A **list** with no `meta` still gets a leading `null` block — send `meta` with a list, or send one string. Use it for anything a human or LLM reads as prose — a wiki page, a diff, file contents — where `{result}`'s `JSON.stringify` would escape every newline. `{result}` remains correct for structured data; a body with no `text` key takes the `{result}` path. `widget` shows one of the plugin's pages in the chat and adds one block after the `text` ones ([widgets.md](widgets.md)).

Two edges, both deliberate:

- **`text` wins over `result`.** Sending both is a contract violation; it degrades to the `text` path rather than throwing, and `result` is ignored.
- **`meta` without `text` is silently dropped.** With no `text` key the body falls through to the `result` path, which never reads `meta`. This is the design's only lossy case — `meta` is meaningful *only* alongside `text`. To emit metadata with no body, send `{meta, text: []}` (or `text: null`), which yields the meta block and zero text blocks.

`text: null` → zero text blocks. A non-string (`text: 42`) is stringified, not rejected — nothing on this path throws.

## Tool audience

Core tools carry the same field on their registry entry (`src/mcp/tools.ts`) and are decided by the same table below. A tool entry may declare `audience` (values and default owned by `TOOL_AUDIENCES` in `src/toolAudience.ts`; omitted ⇒ `all`). Which sessions are offered the tool follows from who is calling (`callerKindOf`, `src/mcp/server.ts`; the check is `audienceAdmits`):

| Caller | Kind | Offered |
|---|---|---|
| a `.conduct` session — a top-level conductor or a section lead | conductor | `all` and `conductor` tools |
| any other live session, conducted or hand-spawned | worker | `all` and `worker` tools |
| no `/mcp/<sessionId>` segment (plugin backends on `CONDUCTOR_MCP_URL`, REST-alias scripts, an externally attached client) | anonymous | every tool |

- **Hidden:** a tool outside the caller's audience is absent from `tools/list` (both formats), `GET /mcp/<sessionId>/tools` and `describe_tools`.
- **Refused:** calling it anyway is `TOOL_UNAVAILABLE_TO_CALLER` — JSON-RPC `-32602`, REST `403`, and in `run_code` a refusal of the whole program from the pre-check (a computed `cc.call` gets the `403` as a `ConductorError` at runtime). The child is never contacted.
- **Bridge race guard:** the handler re-reads the active tool set (the active checkout's manifest, or the set a [dynamic-tools](#dynamic-tools-reported-by-the-backend) backend last reported), so a plugin update that narrows a tool's audience between composition and forward refuses the call (a tool error, `isError:true` / REST `200`).
- A session's kind never changes during its life, so the CLI's spawn-time snapshot of `tools/list` stays correct as far as audience goes. The snapshot does not follow a [dynamic-tools](#dynamic-tools-reported-by-the-backend) plugin's set when a later start changes it: cc never sends `notifications/tools/list_changed`.
- **Audience steers which tools a managed session is offered; it is not an access-control boundary — `/mcp` has no auth, and an anonymous caller, or anyone calling as a session's public id, can reach any tool. Enforce real authorization in the plugin backend (its request carries `caller.sessionId`).**
- The manifest's `mcp.scope` is still tolerated and read nowhere.

## Typed plugin tools (both formats)

**JSON visibility.** A tool is served in JSON format (`/mcp?format=json`, the REST alias, `run_code` scripts) **only if** its manifest entry (or its entry in a [tools report](#dynamic-tools-reported-by-the-backend)) declares an `outputSchema`. A tool without one is text-only: it is absent from the JSON `tools/list` and from `GET /mcp/tools`, and a JSON call to it is refused `TOOL_UNAVAILABLE_IN_FORMAT` (JSON-RPC error `-32602`, REST `404`) **without contacting the child**. A tool whose manifest stops declaring its `outputSchema` between the tool set's composition and the forward is refused by the bridge instead, as a tool error with the same code (JSON-RPC `result` with `isError:true`, REST `200` + the refusal object); the tool is never forwarded. Text format lists and calls every tool. A `run_code` program calls a typed tool as `cc.<ns>.<tool>(args)` ([code-mode.md → The script API](../code-mode.md#the-script-api)); a result no tool can return goes through a `runCode` member instead ([manifest.md](manifest.md) → `runCode`).

1. **The request.** Every forward carries `format: "text" | "json"`. Build only the view asked for.
2. **Reply shapes — exactly one per format, no combined bodies.**

   | Request `format` | Tool | Success body | Becomes |
   |---|---|---|---|
   | `json` | typed | `{structured: {…}}` and no other key | `structuredContent` (+ one text block of its JSON); the REST body is the object itself |
   | `text` | typed | `{text, meta?, widget?}` and no other key | raw text blocks, as in [Raw-text results](#plugin-mcp-forwarding--child-wire-contract-pinned) |
   | `text` | untyped | `{result}` or `{text, meta?, widget?}` (legacy; `text` wins) | as above |

   A `structured` whose object has `ok: false` (and passes its schema) reads as a refusal, as for core tools — so, like any refusal, its echoed strings take `JSON_ECHO_CAP`; prefer an error refusal (rule 6).
3. **Schema rules.** `outputSchema` uses only the vocabulary `checkSchema` (`src/jsonSchemaSubset.ts`) accepts: `type` (a string or a union list), `properties`, `required`, `additionalProperties` (boolean or schema), `items`, `enum`, `const`, `anyOf`, `description`. The root is `type: "object"` (one string). **Every** object schema, nested ones included, states `additionalProperties`. Anything else — `$ref`, `oneOf`, `allOf`, `not`, `pattern`, `minimum`, `format`, … — makes the manifest invalid at load.
4. **Runtime validation.** cc validates every `structured` against the declared schema before answering (it advertises that schema in the JSON `tools/list` and in `GET /mcp/tools`). These replies are refused `PLUGIN_REPLY_INVALID` (a tool error carrying `statusCode: 500`, logged by cc; the reason names the plugin and tool):
   - json: any key besides `structured` (`result`, `text`, `meta`, `widget`, …); a `structured` that is not a JSON object; a `structured` that fails the schema (the reason quotes the first validation errors with their `$.path`);
   - text, typed tool: no `text`, or any key besides `text`/`meta`/`widget` (a malformed `widget` is dropped, not refused);
   - text, untyped tool: any body carrying `structured`;
   - any format: an `{error}` whose `code` is present but malformed;
   - any format: an `{error}` whose `details` is present but not a JSON object (an array, string, number, boolean or `null`).
5. **Never truncate in json.** `{structured}` carries the complete result: no caps, no elision, no `…truncated` markers, no default limit that trims data. Size bounding — row caps, body caps, tail limits, summarising — belongs to the `{text}` view only. Explicit caller arguments (`limit`, `offset`, …) are honoured in json too, because that is the caller's choice; an omitted `limit` means everything. cc applies no ceiling of its own to a `structured` reply ([docs/mcp-applications.md](../mcp-applications.md) → JSON-format ceilings).
6. **Errors.** `{error: "<message>", code?: "<CODE>", details?: {…}}` in either format, from typed and untyped tools alike. Any other key is dropped.
   - `code` must match `^[A-Z][A-Z0-9_]*$` (`PLUGIN_ERROR_CODE_RE`, `src/plugins/mcpBridge.ts`); reusing cc's own codes (`NOT_FOUND`, `CONFLICT`, …) is allowed. With no `code`, the error is `TOOL_ERROR`.
   - `details` is an optional free-form JSON object for the refusal's machine-readable extras — e.g. `retry_after_ms`, `available_actions`, a session id. A non-object `details` is `PLUGIN_REPLY_INVALID` (rule 4).
   - JSON callers (JSON-RPC `structuredContent`, the REST body) get `{ok:false, code, reason, details?}`. `details` is passed through untouched and never cut; `reason` still takes `JSON_ECHO_CAP`, and `truncated:true` speaks for `reason` only.
   - Text callers get the prose line, then the error block `{error, code?, details?}`. That block is still bounded by the text response budget (`MCP_RESULT_CHAR_BUDGET`), which can cut strings inside `details`.
   - With no `details`, every channel's output is unchanged.
7. **One description.** A tool has one format-neutral `description`: describe the data, not its rendering.
8. **Example.** Manifest tool:

   ```json
   { "name": "list_items", "description": "The items on the board, optionally only those in one column.",
     "inputSchema": { "type": "object", "properties": { "column": { "type": "string" } } },
     "outputSchema": { "type": "object", "additionalProperties": false, "required": ["items"],
       "properties": { "items": { "type": "array", "items": { "type": "object", "additionalProperties": false,
         "required": ["id", "title"], "properties": { "id": { "type": "string" }, "title": { "type": "string" } } } } } } }
   ```

   Child handler (Node):

   ```js
   app.post('/api/mcp', express.json(), (req, res) => {
     const { tool, arguments: args, format } = req.body;
     if (tool !== 'list_items') return res.json({ error: `unknown tool ${tool}`, code: 'TOOL_UNKNOWN' });
     const column = args.column;
     if (column && !board.has(column)) return res.json({ error: `no column '${column}'`, code: 'NOT_FOUND' });
     if (board.busy()) return res.json({ error: 'the board is reindexing', code: 'BUSY', details: { retry_after_ms: 1500 } });
     const items = board.items(column); // the complete list — never capped for json
     if (format === 'json') return res.json({ structured: { items } });
     return res.json({ text: items.map(i => `${i.id}  ${i.title}`).join('\n') });
   });
   ```

   A JSON call answers `structuredContent: {items:[{id, title}, …]}` plus one text block holding that JSON; a text call answers one raw block of lines.

## Dynamic tools (reported by the backend)

A plugin whose tool set depends on runtime state declares `mcp.toolsEndpoint` instead of `mcp.tools`; its backend reports the set at each start. Everything else about a tool — namespacing, `audience`, `outputSchema` and the JSON gating, argument validation before forwarding, reply validation (`PLUGIN_REPLY_INVALID`), `run_code` exposure — is identical to a static tool.

**Manifest.** `mcp` takes exactly one of `tools` (static) or `toolsEndpoint` (dynamic); both, or neither, makes the plugin `invalid` ([manifest.md](manifest.md) → `mcp`). `toolsEndpoint` is a `'/'`-led backend path under the `handles[].endpoint` path rule.

**Wire contract.**

| | |
|---|---|
| Request | `GET http://127.0.0.1:$PORT<toolsEndpoint>`, sent by cc once per start, after the backend is ready — and once per adoption after a cc restart (below). Never on a tool call or a `tools/list`. |
| Reply | HTTP `200`, JSON `{"tools": [ … ]}`. `tools` is the only key allowed. |
| Entries | The keys and rules of a static `mcp.tools[]` entry (`validateToolsReport`, `src/plugins/manifest.ts`), plus: a name equal to one of this plugin's `runCode.members[].name` is refused. |
| Empty set | `{"tools": []}` is valid: cached, and the plugin lists no tools. Its backend, frontend and `handles` still run. |
| Size cap | `TOOLS_REPORT_MAX_BYTES` (`src/plugins/toolsReport.ts`): a `content-length` over it is refused before the body is read, and the streamed byte count is enforced regardless. |
| Timeout | `mcp.timeoutMs` — the tool-call timeout: `MCP_TIMEOUT_DEFAULT` when omitted, clamped to `MCP_TIMEOUT_CAP` (both in `src/plugins/manifest.ts`). |
| Redirects | Not followed: a `3xx` is a non-`200` answer, so only `127.0.0.1:$PORT<toolsEndpoint>`'s own reply can be a report. |

**Lifecycle.**

- **Ready only after the report.** The start stays `starting` until the report is accepted and cached; calls and proxied requests arriving meanwhile wait for it, then run against the new set.
- **Fixed for the start's lifetime.** The set changes only at the next start (Start, Restart, a version switch, a lazy start after a stop or crash). cc advertises no `listChanged` capability and never sends `notifications/tools/list_changed`.
- **A rejected report fails the start** — a non-`200` (a redirect included), a body that is not JSON, over the cap, a timeout, an entry breaking the rules, or a broken connection — from a backend cc spawned that is still up once `REPORT_EXIT_GRACE_MS` has passed (one that exited is a crash, next bullet), or from an adopted backend, dead or alive (cc cannot observe its exit). The backend is stopped, the row goes `failed` (no crash backoff: retrying a bad report cannot help), its crash tail reads `tools report rejected: <reason>`, and the start answers `502`. The previously cached set is kept and still listed. Start, or re-enable when no set is cached, is the retry.
- **A backend that exits during its report crashed.** A backend cc spawned that exits on its own while its report is fetched or committed is a crash like any other — row `crashed` (or `failed` at the crash limit) with the exit in its crash tail, crash backoff, `502 plugin '<id>' failed to start` — never a stop or a rejected report. A lost connection waits up to `REPORT_EXIT_GRACE_MS` (`src/plugins/registry.ts`) for the exit to show before it is read as a rejected report. An **adopted** backend has no exit cc can observe, so its death during the refresh reads as a rejected report (`tools report unreachable`).
- **A stop wins.** A Stop, a Disable or cc's shutdown (`stopAll`) landing while a start is in flight takes the plugin over: the settle window, `git rev-parse HEAD`, the report fetch and the exit grace end at once, a backend the start has already spawned is stopped at once, any other step it is in finishes (a write already under way, such as a store write or the log rotation, still lands) and ownership is checked before the attempt writes anything further, and the waiting start answers `409` (`plugin '<id>' was stopped while starting`). The runtime status stays `stopped` — never `failed` or `crashed`, with no crash tail from the abandoned start — and a Disable ends the row `disabled`. A report already received is not cached unless its commit completed before the stop: the listed set does not change, and `tools.json` is written back to it (`rollbackTools`, `src/plugins/store.ts`); if that rollback write also fails, the file keeps the stopped start's set and a `tools.json` notice says so until a later `tools.json` write lands or the next init ([rest.md → `GET /api/plugins`](rest.md)). The next Start does not join the abandoned start: it waits for it to settle (any backend it spawned killed), then launches a fresh backend. Restart and a version switch are not stops in this sense: they wait for the in-flight start to finish, then stop and start again.
- **Listed while stopped.** The last accepted set is cached per plugin id in `<store>/plugins/tools.json` ([runtime.md](runtime.md) → store files) and listed while the backend is stopped, across cc restarts; a call to one of its tools starts the backend lazily, as for a static tool.
- **First enable.** Enabling a dynamic plugin cc holds no cached set for starts its backend once to learn the set (the one exception to enable being start-neutral); a plugin with a cached set enables without starting. A failed learning start never fails the enable — the row shows the state and tail. A successful [setup re-run](rest.md#rest--apiplugins) with nothing running enables the plugin again, so a set that was never reported is learnt then. Until a set is received, an enabled plugin that is not starting carries the warning `mcp tools are reported by the backend and none have been received yet — start the backend to list them`.
- **After a cc restart.** An adopted dynamic backend is asked again **in the background**: `tools/list` returns at once with the cached set, the row shows `starting`, and a call or proxied request waits for the refresh (bounded by `mcp.timeoutMs`) and then runs against the refreshed set. A rejected refresh fails the plugin as above.

**Caveats.**

- The cached set is stale until the next start — including after a version switch made while the backend is stopped, which lists the previous version's set until it starts.
- A session keeps the `tools/list` it read at spawn; a set a later start changes reaches only sessions spawned after it.

## Plugin-compliance checklist

1. `conductor.plugin.json` at the repo root (schema above); keep `id` stable.
2. Respect `$PORT` when set; default your own port so the app stays standalone-runnable.
3. Base-path compliance: reachable under `X-Forwarded-Prefix` — relative asset URLs (or honor the prefix), root-relative redirects only (they get rewritten); host URLs must be relative, the `../../` form (a root-absolute `/pluginBridge.js` loses the bridge and theme under a base path; the proxy never rewrites a body).
4. `<script src="../../pluginBridge.js"></script>` (blocking, first in `<head>`) and `<link rel="stylesheet" href="../../pluginTheme.css">` in the frontend (base-safe forms; [docs/plugin-ui.md](../plugin-ui.md) → Host URLs), and routing that survives the bridge's history contract: `pushState` is demoted to `replaceState`, and a hash change adds a joint history entry (the bridge reports routes for you; [docs/plugin-ui.md](../plugin-ui.md) → Routing).
5. A `healthPath` endpoint (any HTTP response counts as alive).
6. Optional MCP endpoint following the 200-always contract above, tools declared in the manifest or reported via `toolsEndpoint`, with flat input schemas; declare `audience` on a tool only one side (conductor or worker) should be offered. Read the request's `format`. A tool that should exist in JSON format (`run_code` programs, the REST alias) declares an `outputSchema` and answers `{structured}` in json and `{text, meta?, widget?}` in text — see [Typed plugin tools](#typed-plugin-tools-both-formats). An untyped tool is text-only: return `{result}` for structured data or `{text, meta?}` for prose/diff/file content that should reach the caller un-escaped (omit `meta` and send one string to get exactly one block; `text` wins if both are sent; `meta` alone, without `text`, is dropped). A text reply shows a page in the chat with `widget`, sent only when the request carries `widgetVersion` ([widgets.md](widgets.md)). Failures are `{error, code?, details?}` ([Typed plugin tools](#typed-plugin-tools-both-formats) → 6).
7. Expect to be killed at any time (Doze) and restarted lazily — persist state under `$CONDUCTOR_PLUGIN_DATA_DIR` (see Child env above), never in the projects root; start fast.
8. A `frontend.keepAlive` page stays up while its backend crashes and is lazily restarted under it — reconnect rather than assume the backend it loaded against. (An explicit Restart, Update or version switch from Settings → Plugins evicts the page; the next entry loads it afresh.)
9. If a convention's fragment depends on something its `scaffold` facet sets up, **word the fragment to degrade gracefully** when the scaffold step wasn't run — the picked convention may land in a project where the setup directive was never carried out (e.g. "if a project-local harness wrapper exists, use it to visually verify UX changes; otherwise see the shared harness to create one").
10. A UI follows the host contract in [docs/plugin-ui.md](../plugin-ui.md): relative URLs, cc's theme followed live, cc's session width followed through `--cc-session-width` if the page caps its width, servable after the Library entry's `postClone`/`postPull` hook has run. Stack, build tool and tests are the plugin's own.
11. A `runCode` module has its dependencies installed in the **active** checkout (a worktree with no `node_modules` resolves from ancestor directories), and hands large or binary output back as a **file path**: have the backend write the bytes under `$CONDUCTOR_PLUGIN_DATA_DIR` and return the path, since a plan-mode child cannot write files.
12. A member that returns interactive objects ships a skill for them and names it in the member's `description`; `outputSchema` is documentation only and is never checked against what the member returns.
13. A `toolsEndpoint` backend answers its report fast and from state it has at readiness (the start waits on it), keeps it under `TOOLS_REPORT_MAX_BYTES`, and keeps a set it reported valid for the whole run — the set is re-read only at the next start ([Dynamic tools](#dynamic-tools-reported-by-the-backend)).
