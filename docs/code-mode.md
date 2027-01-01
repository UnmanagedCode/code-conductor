# Code mode — `run_code`

Two core MCP tools. `run_code` runs an agent-written JavaScript function body in a Node child process; `cancel_run` stops one that runs in the background. The child's `cc` object calls back into cc **as the calling session**, so every call it makes into cc's tools goes through the same `runTool` gate (argument validation, prefix resolution, playbook policy, event log) as a direct call. The agent chains or batches calls, filters or aggregates the results, and returns only the digest.

Code: `src/codeMode/` (`runCode.ts` the tools, `backgroundRuns.ts` the background runs, `runAgents.ts` their agents, `runtime.ts` + `runtimeApi.ts` + `fanOut.ts` the child, `describeTools.ts`, `runtimeFunctions.ts`, `tsSignature.ts` + `typeModel.ts`, `precheck.ts`, `runs.ts`, `progressPump.ts`, `limits.ts`), `src/mcp/callStream.ts` (the SSE writer) and the run channel in `src/mcp/server.ts`. The skill that teaches when to use it is `code-conductor:scripting` ([features/mcp.md → Core skills](features/mcp.md#core-skills)). Tests: `tests/run-code*.test.mjs` (plugin-provided names: `tests/run-code-modules.test.mjs`, `tests/plugins-run-code-module.test.mjs`), `tests/run-agents*.test.mjs`, `tests/code-mode-*.test.mjs`.

## Tools

`cancel_run` takes `runId` (string, required): see [Background runs](#background-runs). `run_code` takes:

| Input | Type | Meaning |
|---|---|---|
| `code` | string, required | the body of an async function with `cc` in scope; its `return` value is the result |
| `description` | string | a short label for the run, shown as the transcript card's summary in place of the code; the run never reads it |
| `background` | boolean | answer at once with a run id and report the end in one wake ([Background runs](#background-runs)); default `false` |
| `timeoutMs` | integer | wall-clock limit; default `RUN_CODE_DEFAULT_TIMEOUT_MS`, clamped (never refused) to `RUN_CODE_MAX_TIMEOUT_MS` by `clampRunCodeTimeoutMs`; `RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS` and `RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS` in the background |

A foreground call answers:

| Output field | Meaning |
|---|---|
| `result` | the result text: a returned string as is, any other value its JSON text; `null` when nothing was returned (`undefined`, a function, a symbol) or the run errored |
| `resultKind` | `text` (a string was returned) or `json`; present only when `result` is non-null, so an empty-string return (`text`, empty `result`) differs from none |
| `logs` | the program's stdout and stderr, interleaved |
| `exitCode` | the process's; `null` on timeout, cancel or spawn error |
| `timedOut` | the process group was killed at the limit |
| `truncated` | `result` was cut at `RUN_RESULT_CAP`; it then ends `… [result cut at N of M chars — return less]` |
| `resultChars` | present only when `truncated`: the full length of the result text (the raw string's for `text`, the JSON's for `json`) |
| `logsTruncated` | present only when `logs` may be incomplete: cut at `RUN_LOGS_CAP`, or a background process the program started held the output open after the program exited (`ExecResult.outputMayBeIncomplete`; the process is stopped on POSIX unless it detached) so output it wrote later was not read |
| `durationMs` | wall time |
| `error` | `{name, message, code?, status?}`: what the program threw or why the run ended; `message` is cut at `RUN_ERROR_MESSAGE_CAP` |

- **JSON format:** all of the above are fields of `structuredContent`. **Text format:** content block 0 is the compact-JSON metadata (every field except `result` and `logs`), block 1 is `result` raw (empty when `null`), block 2 is `logs` raw.
- An uncaught throw is **not** a failed call: the call answers normally and `error` carries the throw. `error.name` is `ConductorError` for a refused or faulted `cc` call, `SyntaxError` for a program that does not parse, `TypeError` for a non-string return value that is not JSON-serializable, `NoResult` when the process ended before the function returned (including a program whose event loop emptied while it awaited something that can never settle), `SpawnError` when the child could not start, `Cancelled` (`code: RUN_CANCELLED`) when the caller went away.
- The schema is `OUTPUT_SCHEMAS.run_code` (`src/mcp/outputSchemas.ts`). Its description states the limits as built from `limits.ts`, and ends with what depends on the caller (`capableTools`, `src/mcp/tools.ts`): how to wait for a worker, where `spawn_instance` is offered, and the core method names the host serves it. What it says of where the program runs depends on whether the caller's project is on [another System](#a-session-on-another-system).
- A run is not read-only: `run_code` carries no `readOnlyHint`.

## Background runs

`run_code({code, background: true})` runs the same checks, then answers `{runId, background: true, timeoutMs, note}` while the program runs. The caller ends its turn; one wake brings the report. The program has the same `cc` object, permissions, caps and refusals as a foreground one. There is no progress stream.

- **The report** is the **Run** wake ([protocol/mcp.md](protocol/mcp.md) → Idle wake-stub text): the metadata block with `runId` added, then the result and the logs. It is sent once, however the run ended: returned, threw, hit its limit, was cancelled. Nothing else keeps the result.
- **Waiting.** From the start until the report is sent the caller counts as waiting on a wake (`BackgroundRuns.owes` → `IdleSubscriptionHub.isCaller` → `awaitingWake`). While it also has a process, or one on its way, its owner's wake is held (`_waitsOnWork`) and a headless run does not end.
- **What the caller sees of it:** `backgroundRuns` (`{runId, title, startedAt, timeoutMs, state}`) on its own row in `list_sessions` and `describe_session`, and a line per program in the state block of a renewal, which leaves the program's agents out. `title` is `description`, else the start of the program, cut at `JOB_TITLE_MAX`.
- **`cancel_run({runId})`** kills the program's process group and answers `{runId, cancelling: true}` at once; the report follows with `error.code` `RUN_CANCELLED`. An id that is unknown, ended or another session's is refused `RUN_UNKNOWN` with `active: [{runId, title}]`, the caller's running programs.
- **The user's Stop**: a line per running program above the session's turn indicator ([features/ui-elements.md](features/ui-elements.md)) with a **Stop** button, `POST /api/instances/:id/runs/:runId/cancel`. The same end as `cancel_run`, except that the report says the user stopped the program.

| Event | Program | Report |
|---|---|---|
| Interrupt, soft or forced | runs on | unchanged |
| Renewal | runs on | held until the handoff is sent |
| `/clear` typed by the user | runs on | not held: the CLI queues one that arrives behind the `/clear`, and it opens a turn in the new, empty context |
| Prune, rewind, model switch | runs on; its calls wait up to `RUN_CALLER_RETURN_WAIT_MS` for the new process | held, then sent to the new process |
| Fork | stays with the original | to the original only |
| Kill or crash of the caller, or a relaunch that ends with no process | cancelled | a persistent session gets it if it is respawned; a normal one has left the registry, so none |
| Session or project deleted | cancelled | none |
| Overage stop (`stop-resume`) | runs on | held until the lockout ends |
| Restart or shutdown of cc | killed; the drain does not wait for it | none: the restart notice says it was lost ([components/restart.md](components/restart.md) → `src/resumeRestart.ts`) |
| cc crash | killed by the next boot's orphan reap | the same notice |
| Aborted restart | runs on | sent, one held by the drain included |

Runs live in memory only: `BackgroundRuns` (`src/codeMode/backgroundRuns.ts`, `InstanceManager.backgroundRuns`). The wake and its holds are the idle-wake hub's (`deliver` with `opts.run`, `_runWakeWaits`, `src/idleSubscriptions.ts`).

## Agents

In a background program `cc.agent` starts a worker, waits until it has really finished, returns its answer and retires it. The program collects the answers of any number of agents and returns one aggregate, so the session is woken once, by the report.

`await cc.agent(prompt, opts)`: `opts` are `spawn_instance`'s arguments plus three of its own.

| Option | Meaning |
|---|---|
| `schema` | a JSON Schema in the subset of `src/jsonSchemaSubset.ts`. The agent gets a `submit_output` tool for it ([protocol/headless.md](protocol/headless.md#structured-output)), the prompt ends with the structured-output instruction, an agent with no accepted submission is re-prompted up to `DEFAULT_JSON_SCHEMA_RETRIES` times (`src/headless/args.ts`), and the submitted value is returned |
| `label` | names the agent in its error and, cut at `MAX_TITLE_LEN`, is its session title when `title` is absent |
| `timeoutMs` | the agent's own limit; default `AGENT_DEFAULT_TIMEOUT_MS`, clamped to `RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS`. It counts from the agent's start, not its wait in line |
| any `spawn_instance` argument | passed on. Defaults: `mode: 'bypassPermissions'`; `playbook` and `stage` `freeform` when none of `playbook`, `stage`, `provenance` is given |

- **The spawn is a `spawn_instance` call of the session**: the same argument check, prefix resolution, playbook gate and event log, and the same refusal codes. There is no fallback to another model or stage.
- **Refused `ARGS_INVALID`, with nothing started:** an empty prompt, `mode: 'plan'` (nobody approves the plan), `resume`, the `.conduct` project, a `schema` outside the subset.
- **Finished** means the agent is idle and nothing it started is still to come: no subagent, background job or worker of its own, held for the settle window ([components/instances.md](components/instances.md) → `src/sessionWatch.ts`). The result is what stands then: the final message, or with `schema` the last accepted submission; without a final message the result is `''`.
- **An agent wakes nobody.** The spawner is not told of its turn ends ([components/idle-wake.md](components/idle-wake.md) → `src/idleSubscriptions.ts`); a session above it in the spawn tree that prompts it with `send_prompt` is, as for any worker.
- **Its questions** (`AskUserQuestion`) are answered at once with `HEADLESS_QUESTION_ANSWER` (`src/headless/fragment.ts`): nobody is there, it decides itself.
- **The limit.** At most `RUN_AGENTS_MAX` agents are live at once, over all programs of this cc. The rest wait in one line, first in first out. An agent's place is free again once its worker is retired.
- **No agent outlives its program.** However the program ends, its agents, queued and starting ones included, are stopped and archived before the report is sent. A worktree an agent was given stays.
- `runId` on an agent's row in `list_sessions` and `describe_session` names its program.

### Many at once

`cc.parallel` and `cc.pipeline` run many calls and give every one a slot, so one failure does not end the program (`src/codeMode/fanOut.ts`). They take any function, not only `cc.agent`, and work in a foreground program too.

| Call | Behaviour |
|---|---|
| `await cc.parallel(fns)` | calls every function at once; slots in input order |
| `await cc.pipeline(items, ...stages)` | runs each item through all stages on its own, so no item waits for the slowest one. A stage is `(previousResult, item, index) => value`; the first one gets the item itself as `previousResult`. An item whose stage throws skips its remaining stages |

- **A slot** is `{ok: true, value}` or `{ok: false, error}`. A failed slot is an object, not `null`: filter on `ok`.
- `error` is a plain object with `name`, `message` and the error's own fields (an `AgentError`'s `code`, `output`, …). A field JSON cannot hold is its text, so slots can be returned as they are.
- Wrong input rejects with a `TypeError` before anything runs: no array, no stage, or something that is not a function. For a promise the message says to wrap the call: `() => cc.agent(...)`. What that promise started keeps running, and a later rejection of it is dropped.

### When an agent fails

`cc.agent` throws an `AgentError`: `name`, `code`, `message`, `output` (the last text the agent wrote, or `null`), `sessionId`, `label`, and `schemaErrors` or `apiStatus` where the table says so. An agent cc took on names itself at the start of `message`: `agent`, its label if it has one, and its sessionId once its worker exists; so a refused spawn has no sessionId there. A call refused before that (`AGENT_NEEDS_BACKGROUND`, `TOOL_UNAVAILABLE_TO_CALLER`) carries only the reason. The transcript of a failed agent stays readable by its `sessionId`.

| Cause | `code` |
|---|---|
| the spawn was refused | the refusal's own code (`PLAYBOOK_UNKNOWN`, `BAD_MODEL`, `MODEL_AMBIGUOUS`, `PROJECT_UNKNOWN`, …) |
| nothing valid was submitted, even after the last retry | `AGENT_SCHEMA_MISMATCH`, with `schemaErrors` |
| its own time limit | `AGENT_TIMEOUT`; `message` names background jobs still running |
| its process ended: a crash, a kill, an archive, or a rewind, prune or model switch by the user | `AGENT_EXITED`; `message` has the exit code, signal and stderr tail of a crash |
| its last turn ended in a model or provider error, after the CLI's own retries | `AGENT_TURN_ERROR`; `message` is the CLI's text, `apiStatus` the provider's HTTP status when there was one (429 for a rate limit or an exhausted quota) |
| its turn was stopped (the user, `interrupt_turn`, a restart that was then called off) and nobody prompted it again | `AGENT_INTERRUPTED` |
| a usage-limit stop, or a start while one is in force | `AGENT_USAGE_LIMIT` |
| the prompt could not be sent | `AGENT_PROMPT_FAILED` |
| the program is ending | `RUN_CANCELLED` |

**A usage-limit stop takes every agent of the program, whatever its backend.** The stop's unit is the whole session tree the caller belongs to: one Claude-backed session in it puts all of them under the limit ([components/instances.md](components/instances.md) → Overage trip detection + central routing). So an agent on a backend that is not limited fails with the rest, and none starts until the limit ends. A tree with no Claude-backed session is never stopped.

### What happens to agents meanwhile

| Event | Agents |
|---|---|
| The user prompts an agent | the prompt joins or extends its turn; the program gets the message that stands when it is quiet again |
| The user resumes a retired agent | an ordinary worker session; the program is not affected |
| The caller is interrupted, renewed, pruned, rewound or switches model | go on; a start waits up to `RUN_CALLER_RETURN_WAIT_MS` for the caller's process, then fails |
| The caller is killed or deleted | stopped with the program |
| A restart is being prepared | none starts and none is judged; one in a turn is stopped |
| That restart is called off | the ones it stopped fail `AGENT_INTERRUPTED`, the rest go on |
| Restart or crash of cc | gone with the program: archived at the next boot, never resumed, and the notice to the caller says so |

## The script API

| Spelling | Calls |
|---|---|
| `await cc.<tool>(args)` | the core tool `<tool>` |
| `await cc.<ns>.<tool>(args)` | the plugin name `<id>__<tool>`; `<ns>` is the plugin id with `-` written `_` (an id is a slug with no `_`, so the mapping is exact) |
| `await cc['<id>']['<tool>'](args)` | the same, spelled with the id as is |
| `await cc.call(name, args)` | any wire name, computed or not: `cc.call('code-kanban__list_cards', {})`. The only route to a plugin whose id is a reserved method name |
| `await cc.describe_tools(args)` | [`describe_tools`](#describe_tools), unwrapped to its array |
| `await cc.agent(prompt, opts)` | a worker, until it has finished ([Agents](#agents)); in a background program only |
| `await cc.parallel(fns)`, `await cc.pipeline(items, ...stages)` | many calls at once, one slot each ([Many at once](#many-at-once)) |

- **Reserved names** (`RESERVED_METHODS`, `src/codeMode/runtimeApi.ts`): `call`, `describe_tools`, `agent`, `parallel`, `pipeline`, `then`. `then` and symbol keys read as `undefined`, so `await cc.x` is never a thenable.
- Every call into a tool is `POST <run url>/tools/<name>` on the REST alias, as the session. It returns the tool's JSON result.
- **`ConductorError`** (`name`, `message` = `<code>: <reason>`, `code`, `reason`, `status`, `details?`) is thrown when the HTTP status is ≥ 400 or the body is `{ok:false}`, and is also raised inside the program itself for a plugin name only a program can call (`ARGS_INVALID`, `PLUGIN_LOAD_FAILED`, `TOOL_UNKNOWN`, `TOOL_UNAVAILABLE`). `status` 200 is the **tool's own refusal** (`PLAYBOOK_UNKNOWN`, `TOOL_DENIED_IN_STAGE`, `SESSION_UNKNOWN`, a plugin's code, …); 400 and up is a fault in the call (`TOOL_UNKNOWN` 404, `TOOL_UNAVAILABLE_IN_FORMAT` 404 for an untyped plugin tool, `TOOL_UNAVAILABLE_TO_CALLER` 403 for a tool outside the session's audience, `TOOL_UNAVAILABLE` 409, `PLUGIN_LOAD_FAILED` 500, `ARGS_INVALID` 400). Answers that read like failures but are results are returned: a non-zero `exitCode`, `sync_worktree`'s `action`.
- Node built-ins load by dynamic import of a `node:` specifier. The working directory is the session's own checkout, except [on another System](#a-session-on-another-system). A program's own `import()` resolves bare specifiers from cc's install (the location of `src/codeMode/runtime.ts`) and relative ones from `src/codeMode/`, never from the cwd: use `node:` specifiers or absolute paths. A plugin's own module imports resolve from the plugin's checkout instead.
- Some plugin names exist only inside a program: they are absent from `tools/list` and the REST listing, `describe_tools` lists them like any tool, and a call from outside a program is `TOOL_UNKNOWN`. Such a call runs inside the program, not through the tool gate. A plugin may also be unavailable on this machine (`TOOL_UNAVAILABLE` 409) or fail to load (`PLUGIN_LOAD_FAILED` 500). The mechanism is [plugins/manifest.md → `runCode`](plugins/manifest.md).
- **A plugin tool with no `outputSchema` is not scriptable.** It is text-only: `describe_tools` lists it `scriptable: false`, the pre-check lets it through, and a call throws `TOOL_UNAVAILABLE_IN_FORMAT` 404. No spelling inside a program reaches it, `cc.call` included; call it as an ordinary MCP tool outside the program. The fix is the plugin's: declare an `outputSchema` on its `mcp.tools[]` entry ([plugins/tools.md → Typed plugin tools](plugins/tools.md#typed-plugin-tools-both-formats)).
- `run_code` called from inside a program is refused [`SCRIPT_NESTED`](#refusals).
- A program's calls get no tool-result nudge (`SELF_TITLE_NUDGE`, `LANDING_RENEW_NUDGE`): those ride the calling tool's PostToolUse hook, keyed by the CLI's toolUseId, which a REST-alias call does not carry ([protocol/mcp.md](protocol/mcp.md) → Tool-result nudges).
- `spawn_instance` and `send_prompt` return at once, and the worker's turn end wakes the session as usual. To wait for a worker, use `cc.agent` in a background program.

## `describe_tools`

An in-script tool only: it is composed into a request that carries a run token (`describeToolsTool`), so it is in neither `tools/list` nor `GET /mcp/<sid>/tools`, and a call without a token is `TOOL_UNKNOWN`. Its source is the request's own live composition (`ctx.tools`, `ctx.textOnlyTools`, and the plugin names only a program can call, `ctx.runCodeMembers`, appended after the tools), followed by the functions on `cc` that are not tools (`RUNTIME_FUNCTIONS`, `src/codeMode/runtimeFunctions.ts`: `agent`, only where `spawn_instance` is offered, `parallel` and `pipeline`), so a plugin tool that appears between two calls is in the second, and a tool outside the session's audience is absent; it hides itself and `run_code`.

| Input | Meaning |
|---|---|
| `query` | every whitespace-separated word must occur in the wire name + description, case-insensitive |
| `names` | keep these: wire names or method paths |
| `namespace` | a plugin namespace; `-` and `_` are interchangeable |
| `detail` | `names`, `summary` (default) or `full` |

Output `{tools: Entry[]}` in registry order (the script's `cc.describe_tools()` unwraps it):

| Entry field | Detail | Meaning |
|---|---|---|
| `method` | all | the script path: `cc.<tool>`, `cc.<ns>.<tool>`, `cc['<id>']['<tool>']` when the tool part is not an identifier, or `cc.call('<wire>', args)` when the namespace is a reserved method name |
| `name` | all | the wire name; for `agent`, `parallel` and `pipeline` the bare name, which `cc.call` does not take |
| `namespace` | all | the underscore spelling, `null` for a core tool |
| `scriptable` | all | `false` for a plugin tool with no `outputSchema`: listed, but a call throws `TOOL_UNAVAILABLE_IN_FORMAT` ([the fix](#the-script-api)) |
| `description` | `summary`, `full` | the first sentence (cut at `SUMMARY_CAP`), or the whole description |
| `signature` | `full` | the TypeScript declaration |

## TypeScript signatures

`renderSignature` (`src/codeMode/tsSignature.ts`) renders from a per-tool type model (`buildToolModel`, `src/codeMode/typeModel.ts`): a doc comment, `declare function <name>(args: <Tool>Args): Promise<<Tool>Result>;` (`args?:` when nothing is required), then every named type in model order. A plugin tool's type names carry its namespace.

| Schema | TypeScript |
|---|---|
| string / integer / number / boolean / null | `string` / `number` / `number` / `boolean` / `null` |
| no `type` | `unknown` |
| `const`, `enum` | the literal(s), JSON-spelled |
| array | `T[]`, `(A \| B)[]` for a union item |
| object with `properties` | a named `interface`; a non-identifier key is quoted |
| object with `additionalProperties` | `Record<string, T>` |
| `anyOf`, a `type` array | `A \| B` |
| a described property | `/** description */`, plus `@default v` when it has one |
| no `outputSchema` | `Promise<unknown>` |

- The vocabulary is closed: the typing keywords of `src/jsonSchemaSubset.ts` plus `minLength`, `maxLength`, `minimum`, `maximum`, `pattern`, `default` on input. Another keyword throws, naming the tool and the schema path.
- `describe_tools` catches that **per tool**: the entry's `signature` becomes `declare function <name>(args?: unknown): Promise<unknown>; // signature unavailable: <reason>` and the server logs the reason.

## Pre-check

Before anything spawns, `literalPaths` scans the program (comments, strings and template literals blanked) for literal `cc.<tool>(` and `cc.<ns>.<tool>(` call sites and `checkPaths` looks each up in the live registry, text-only plugin tools included. One unknown path refuses the **whole** program, so a typo cannot stop it half-way through side effects.

- It errs only toward not refusing: the bracket form, computed names, a call chained deeper than `cc.a.b(`, anything inside a `${…}` substitution and regular-expression literals (where a `/` could be a regex or a division it is read as a regex, and when that reading finds no closing `/` before a quote or the end of the line the rest of the line is not checked) are not checked and are left to the runtime: an unknown name gets `TOOL_UNKNOWN`, and an out-of-audience tool gets the audience refusal described below. A program that binds its own `cc` (a declaration, parameter, destructuring or assignment) is not pre-checked at all.
- A literal path naming a tool outside the session's audience refuses the whole program `TOOL_UNAVAILABLE_TO_CALLER`; a computed call gets it at runtime as a `403` `ConductorError`.
- A literal `cc.agent(` is refused `TOOL_UNAVAILABLE_TO_CALLER` in a session that is not offered `spawn_instance`, and `AGENT_NEEDS_BACKGROUND` in a foreground program. A computed one gets the same code at runtime, as an `AgentError`.
- A core path is known when a core tool of that name (or a reserved method) exists. For `cc.a.b(`: skipped when `a` is a core tool or reserved, else `<a with _→->__<b>` must be a registered plugin tool.
- `unknown[].suggestions` holds up to three nearest names (edit distance or substring), as method paths.

## Refusals

Soft refusals (`{ok:false, code, reason}`; in JSON format `isError`, over REST HTTP 200):

| Code | When |
|---|---|
| `TOOL_UNKNOWN` | the pre-check failed; `unknown: [{path, suggestions}]` names each; nothing ran |
| `TOOL_UNAVAILABLE_TO_CALLER` | the pre-check found a call to a tool not offered to this session (`unavailable: [path]` names each), or `cc.agent` in a session not offered `spawn_instance`; nothing ran |
| `AGENT_NEEDS_BACKGROUND` | the pre-check found `cc.agent` in a foreground program; nothing ran |
| `SCRIPT_NESTED` | `run_code` was called from a run (a call carrying a run token). It guards accidental recursion, not a trust boundary: a hand-rolled request without the header is not detected |
| `RUN_UNKNOWN` | `cancel_run` only: no running program of this session has that id; `active` lists those that do run |

An anonymous caller (`/mcp`, no session) is a thrown `TOOL_ERROR`: the tool runs as a session.

## Bounds

All in `src/codeMode/limits.ts`.

| Constant | Bounds |
|---|---|
| `RUN_CODE_DEFAULT_TIMEOUT_MS`, `RUN_CODE_MAX_TIMEOUT_MS`, `RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS`, `RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS` | the run's wall clock, in the foreground and in the background; at the limit the whole process group is signalled (SIGTERM, then SIGKILL after the grace period). The call returns once the direct child has exited and its stdio has drained for a short grace (`STDIO_DRAIN_GRACE_MS`, `src/groupedCommand.ts`): a detached descendant holding the pipes does not hold the call or the token open. The grace waits out a stalled event loop and re-arms while output keeps arriving, but never past `STDIO_DRAIN_MAX_MS` after the child's exit (or the timeout, if sooner); giving up on unended streams (grace expiry or the ceiling) destroys them, on POSIX sends the command's process group the same SIGTERM → SIGKILL a timeout does (a background child that stayed in the group is stopped; a detached one survives; on Windows nothing is stopped), resolves with the child's exit code (not `timedOut`) and flags `logsTruncated` |
| `RUN_RESULT_CAP`, `RUN_LOGS_CAP`, `RUN_ERROR_MESSAGE_CAP`, `RUN_ERROR_FIELD_CAP` | the result text, the retained logs (bytes, head-kept), an error message, an error's `name` and `code`. cc re-applies them to whatever a run delivers (`capOutcome`, `src/codeMode/runs.ts`), so a program posting its own outcome cannot exceed them |
| `RUN_RESULT_BODY_LIMIT_BYTES` | the largest `/run-result` body accepted (`413` past it), in place of `MCP_REQUEST_BODY_LIMIT` |
| `RUN_RESULT_MAX_CHARS`, `RUN_META_HEADROOM` | the result as cut at cc's boundary (the cap plus its marker), and the room left for the rest of the metadata. The result, the logs and the four error-field caps — the error's fields counted on their JSON-escaped width, since they ride in the metadata block — plus the headroom stay inside `MCP_RESULT_CHAR_BUDGET` (`src/toolContent.ts`), so `boundResult` never fires for `run_code`. The caps apply in JSON format too |
| `RUN_AGENTS_MAX`, `AGENT_DEFAULT_TIMEOUT_MS` | the agents live at once, over all programs, and one agent's own time ([Agents](#agents)) |
| `AGENT_KEEPALIVE_MS` | how often cc writes to an agent call it has not answered yet; it stays below the five minutes after which Node's `fetch` ends a silent response |
| `RUN_CALLER_RETURN_WAIT_MS` | how long a program's call waits while its session's process is being replaced (`transition.comingBack`), before the usual caller check answers it |
| `CC_MCP_SERVER_TIMEOUT_MS` | the per-server `timeout` in the `--mcp-config` entry cc writes for every worker (`buildMcpConfigJSON`, `src/settings.ts`): `RUN_CODE_MAX_TIMEOUT_MS` plus `RUN_CODE_TIMEOUT_GRACE_MS` |
| `PROGRESS_HEARTBEAT_MS`, `PROGRESS_MIN_INTERVAL_MS`, `PROGRESS_LINE_CAP` | progress cadence, below |

- **Why the server timeout exists.** Claude Code aborts an HTTP MCP request whose response headers have not arrived within the per-server `timeout` (60 s when none is set) and treats it as a hard wall-clock limit per call. cc's entry sets it above the longest call cc holds open, so cc's own timeout always fires first and answers `timedOut`. It also covers `project_bash` past 60 s.
- **A foreground call can still leave the turn.** It holds its caller's turn until it returns, is cancelled or times out. The CLI has its own backgrounding, apart from `background: true`: with the **Background slow MCP calls** toggle on (Settings → Models, off by default), cc launches workers with `CLAUDE_AUTO_BACKGROUND_TASKS` and a threshold: a `run_code` call still running at the threshold is moved to the background, the worker's turn ends, and the worker is re-invoked when the call finishes. The toggle never applies to the conductor. Details and known limitations: the **Background slow MCP calls** card under Settings page → Models in [features/settings.md](features/settings.md).

## Plan mode

A session whose `mode` is `plan` when the run starts gets a child under the Node permission model (`childArgv`, `src/codeMode/runCode.ts`): `--permission --allow-fs-read=*`, plus `--allow-net` when the running Node knows that flag (a Node that does not know it does not gate the network, so the child's network is open on every Node). No write, child-process, worker, addon or WASI grant. Its calls back into cc still work (they are gated as the plan-mode session). A mode change mid-run does not re-flag the child.

## A session on another System

A caller whose project is on another System (`onAnotherSystem`, `src/codeMode/runCode.ts`) runs `run_code` like any other, and its program runs on cc's own machine: its checkout is not there, and `localhost` is cc's machine. The child is started with `REMOTE_SESSION_ARG`.

- **Refused imports.** The program's own `import()` of `fs`, `fs/promises` or `child_process`, with or without `node:`, throws `MODULE_UNSUPPORTED_REMOTE` (a `resolve` hook in `src/codeMode/runtime.ts`). It keeps a program from taking cc's disk and processes for its System's; it is not a security limit, and `process.getBuiltinModule` stays open.
- **Not limited:** what a plugin's own module imports and does, a module the program imports by path, and the file paths a plugin hands out. Those files are on cc's machine; `system_transfer` from `{system: 'local', path}` copies one to the caller's.
- **Start directory:** `os.tmpdir()`.
- A path that exists only on the other System fails its import with Node's own module-not-found error.
- [Plan mode](#plan-mode) applies on top.

## Progress and cancellation

A **single, non-batch** `tools/call` whose `Accept` includes `text/event-stream` may answer as an SSE stream (`createCallStream`, `src/mcp/callStream.ts`); every other request answers one `application/json` as before.

- The stream opens lazily, on the handler's first `ctx.progress`; `run_code` calls it at start, so headers flush at once.
- A notification is written only when the request carried `params._meta.progressToken` (string or number): `event: message` / `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{progressToken, progress, message}}`. Without a token the stream carries just the response.
- The final JSON-RPC response is the last `event: message`, then the stream ends. It passes through the same serializers and result bounds as a plain response.
- **Cadence** (`startProgressPump`, `src/codeMode/progressPump.ts`): once at start (`started`), every `PROGRESS_HEARTBEAT_MS` of silence, and on new log output at most every `PROGRESS_MIN_INTERVAL_MS` with a trailing emit so the latest line is never lost. `progress` is elapsed ms, strictly increasing, with no `total`; `message` is `<m>m<s>s`, plus ` · <last non-empty log line>` cut at `PROGRESS_LINE_CAP`.
- **Cancellation** aborts one per-call signal that reaches `System.exec`, which signals the child's process group: (1) `notifications/cancelled {requestId}`, POSTed to the same `/mcp/<sid>` by the same session (a cancel from another session touches nothing); (2) the connection closing before the response finished (also on the REST alias). A cancelled run answers `error {name:'Cancelled', code:'RUN_CANCELLED'}` if the socket is still open. Neither reaches a background run, which outlives the request that started it: `cancel_run` stops that one.
- `GET /mcp` stays `405`: server messages ride only on a POSTed `tools/call`'s own response.
- Test seam: `buildMcpRouter({codeModeTiming})` / `bootServer({codeModeTiming})` set the cadence, and an agent call's keep-alive.

## The run channel (internal)

Between the child and cc; not an application API.

| Piece | Contract |
|---|---|
| Env overlay | `CC_RUN_URL` = `<origin>/mcp/<callerId>` (the origin from the request's own socket, `ctx.selfUrl`), `CC_RUN_TOKEN` |
| Code in | the program is written to the child's stdin |
| `REMOTE_SESSION_ARG` | the child's argument when the caller is [on another System](#a-session-on-another-system). An argument, not an env var, so that no process the run starts inherits it |
| Token | minted per run (`RunRegistry.open`), revoked when the process settles (`close`); a grandchild that outlives the run cannot call afterwards |
| `x-cc-run-token` (`RUN_TOKEN_HEADER`) | on every call and on the result delivery. A token that is unknown, spent, or belongs to another session is `403` `RUN_TOKEN_INVALID`. While the session's process is being replaced, a call waits for it (`RUN_CALLER_RETURN_WAIT_MS`) and the token is checked after the wait. A valid one sets `ctx.run` (so `run_code` refuses `SCRIPT_NESTED`) and composes `describe_tools` in |
| `POST /mcp/<sid>/run-result` | authorised by the token and its session id alone, so it is accepted while the session has no process; body `{result: string \| null, resultKind?: 'text' \| 'json', resultChars: integer, truncated: boolean, error?: {name, message, code?, status?}}`, where `resultKind` is required iff `result` is non-null; `204` accepted; `403` `RUN_TOKEN_INVALID`; `400` `ARGS_INVALID` for another shape, a `resultKind` without a result or a result without one; `409` `RUN_RESULT_DELIVERED` — the first delivery wins |
| `POST /mcp/<sid>/run-agent` | `cc.agent`'s call; body `{prompt: string, opts: object}`. Requires the token (`403` `RUN_TOKEN_INVALID`). Before the call is taken: `400` `ARGS_INVALID` for another shape, `403` `TOOL_UNAVAILABLE_TO_CALLER`, `409` `AGENT_NEEDS_BACKGROUND` for the token of a foreground run. Then `200` at once, spaces every `AGENT_KEEPALIVE_MS`, and at the end `{ok: true, value}` or `{ok: false, error}` with the `AgentError` fields. Closing the connection stops the agent |
| `CC_RUN_MEMBERS` | `{"<plugin id>": ["<name>", …]}` as JSON: the plugin-provided names this run's pre-check saw, so the child routes them synchronously. Names only; absent = none; malformed = child exits 2 |
| `GET /mcp/<sid>/run-modules/<id>` | the child's lookup for a namespace, once per run on its first call into it; requires the token (`403` `RUN_TOKEN_INVALID` without a live one for this session). `200` `{id, path, baseUrl, caller: {sessionId, project}, members: [{name, inputSchema}]}`; `404` `TOOL_UNKNOWN` (plugin provides none now); `409` `TOOL_UNAVAILABLE`. `path` is absolute, in the plugin's active checkout |

The result goes over this channel rather than stdout because the logs are head-capped: a result printed last would be lost behind long logs. After the result is posted the child drains its streams and exits (`1` when the posted outcome carries an `error`), so leftover timers cannot print after it. Only the first outcome is posted. An uncaught throw or rejection that arrives while it is being sent, or a return while a rejection's send is in flight, waits for that send and does not replace it. The send has no bound of its own: the run's timeout bounds it. A send that fails is logged to the run's `logs`, and the run answers `NoResult`.

## Samples

Replayed by `tests/mcp-applications-doc-samples.test.mjs` as a live session: each `run-code`-style block is POSTed as `{code}` to `/mcp/<sessionId>/tools/run_code`, and the matching `…-result` block must equal the response's `result` exactly.

A digest in one call:

<!-- doc-sample: run-code -->
```js
const { workspaces } = await cc.list_workspaces();
return { workspaces: workspaces.length };
```

<!-- doc-sample: run-code-result -->
```json
{"workspaces":0}
```

Looking tools up by name:

<!-- doc-sample: describe-names -->
```js
return (await cc.describe_tools({ names: ['list_projects', 'list_workspaces'], detail: 'names' })).map(t => t.method);
```

<!-- doc-sample: describe-names-result -->
```json
["cc.list_projects","cc.list_workspaces"]
```
