# Models & backends

How a spawn caller's `tier` / `role` becomes a concrete `{backend, model}` pair, and
how the **backend registry** turns "which command runs `claude`" into user-managed
data. Wire contracts live in [protocol/rest-settings.md](protocol/rest-settings.md#rest-endpoints-settings-voice-auth-and-costs); component
internals in [components.md](components.md).

## Backends

A **backend** is a launch recipe. `template` is the command that replaces `claude`
on the argv, with `{model}` standing in for the model id; an **empty template runs
`claude` directly**. `resolveBackendLaunch()` in `src/claudeLauncher.ts` is the
single place a template is consumed — it whitespace-splits the template,
substitutes `{model}` **inside each token** (so `--model={model}` works as well as
`--model {model}`), takes token 0 as the command and the rest as the argv prefix,
then the caller appends the SAME claude args uniformly. Three callers share it:
`Instance.spawn()`, `runSessionOneShot()` (`src/sessionOneShot.ts`, behind `generateSummary()` and `askSession()` in `src/summarize.ts`), `generateBundle()`
(`src/claudeShellEnv.ts`).

**A template that passes host paths must share our filesystem view.** One of the
uniformly-appended claude args is a *host path*: `--plugin-dir`, present on every
session launch (cc's built-in root, plus one per enabled plugin root).
(`--settings` and `--mcp-config` are not — they carry inline JSON built by
`buildSettingsJSON`/`buildMcpConfigJSON` in `src/settings.ts`.) A template that
wraps `claude` in a container or over ssh without mounting those paths will
fail. Local wrappers such as the built-in `ollama launch claude … --` are
unaffected. On a **union-bound** spawn (a project on a system) the template's
first token must additionally resolve on cc's own machine, or the spawn is
refused by name — see `FUSE_BACKEND_UNRESOLVED` in
[features/projects.md](features/projects.md).

Record: `{ id, label, template, env: [{key,value}], managed }`, persisted as
`models.backends`.

| Field | Notes |
|---|---|
| `id` | `^[a-z][a-z0-9-]*$`, ≤40 chars, unique (incl. against managed ids). The value stored in `Instance.backend`, tier/role bindings, the session store's `backend` record, and the resume manifest. |
| `label` | Display name. Required. |
| `template` | **Required on a USER row** (400 if blank — see below). Blank on the managed `claude` row ⇒ identity. Any non-blank template refuses to launch without a resolved model, **unconditionally** — a template that never names `{model}` is no exception, because the model still rides in the forwarded claude args and drives the context-window env. |
| `env` | Key/value pairs injected into the child's env at spawn. Keys match `^[A-Za-z_][A-Za-z0-9_]*$`. |
| `managed` | Derived, never stored: true for the two built-ins below. |

### The managed backends

`MANAGED_BACKENDS` in `src/modelVersions.ts` is authoritative for their
`id`/`label`/`template`/`env`/`managed` — `getBackends()` re-asserts all of it from
code (managed rows are fully code-authoritative; nothing on them is stored),
appending either row if the store lacks it. So a built-in template can't drift,
`claude` always exists, and a fresh install needs no seeding.

| id | label | template |
|---|---|---|
| `claude` | Claude | *(empty — `claude`)* |
| `ollama` | Ollama | `ollama launch claude --model {model} --yes --` |

Authoritative set: `MANAGED_BACKENDS` in `src/modelVersions.ts`.

`ollama launch` sets the Anthropic endpoint + auth internally and **re-injects
`--model` into the child**, so the caller-forwarded `--model` later in the args is a
matching no-op; `--yes` bypasses the non-agent-capable confirmation (else a piped
spawn hangs); the trailing `--` terminates its own flags. Localhost only — a managed
row's `env` is read-only, so point it elsewhere by setting `OLLAMA_HOST` in the
orchestrator's process environment (inherited by the child at spawn).

Managed rows are fully **read-only** (label/template/env edits → 400) and can
**never be removed** (400); their `env` is code-authoritative (empty). `claude` is
additionally never offered as a custom model's backend — its models are the Claude
version catalog, not user rows.

**A USER row must declare a template** (400 otherwise). A blank one would be a
bare-`claude` alias: it runs the real CLI against the real Anthropic account, yet
every rule below treats it as a substitution backend — no overage protection, no
`cost_usd`, and a forced `CLAUDE_CODE_MAX_CONTEXT_TOKENS` on a genuine Claude
session. The managed `claude` row already provides identity behaviour, so the alias
would add nothing but that hazard.

### Identity vs substitution backends

Every rule that could have been keyed on one provider is instead keyed on
`backend !== 'claude'` — i.e. "is this a **substitution** backend?". Keyed that way
on purpose: a user-defined backend behaves exactly like the built-in `ollama` row.

The classification is by **row identity, not by what the template resolves to**. A
non-empty template can still end up running bare `claude` (`template: 'claude'`, or a
wrapper that just exec's it) and such a row keeps every consequence below — no
overage protection, no `cost_usd`, cc-managed context env. That's a deliberate
user-error path, not a supported way to alias the identity backend; bind the managed
`claude` row for that. (A *blank* template on a user row is refused outright, above.)

The consequences of being a substitution backend:

- **cc-managed context env** — `CLAUDE_CODE_AUTO_COMPACT_WINDOW` +
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` are set to the model's native window on every
  **session** spawn (`Instance.spawn`), **never** for plain `claude`, and never
  exposed in the Backends UI. Applied *after* the row's `env`, so they win over a
  same-named pair. Scoped to sessions: the one-shot spawners (`sessionOneShot.ts`,
  `claudeShellEnv.ts`) set neither — they run a single short prompt with no
  conversation to compact. See [protocol/subprocess.md](protocol/subprocess.md#subprocess-protocol) for why
  both are needed.
- **The CLI's model report is ignored entirely** — `_trackModel` never adopts it
  for a substitution backend that has a configured model, whatever it says. The
  inner CLI records `message.model` lossily (the `:tag` variant suffix *and* any
  terminal `[…]` build tag dropped) and may report an unrelated id altogether;
  `this.model` is the registry KEY for these backends, so adopting any of that
  breaks the next resume's `--model <key>`, drops the context env vars, and writes
  a foreign id + capacity into the session's recorded `backend`. Suppressing only the
  *lossy* shapes left exactly that hole. Unconditional is correct rather than
  merely safe: a model change here is a restart onto a configured id, never a
  live switch (below), so the configured id is authoritative by construction. The guard is keyed on
  `backend !== 'claude'`, never on one backend id — narrowing it to
  `=== 'ollama'` reintroduces the bug for every user-defined backend.
- **"Change model" goes live only Claude→Claude; every other pair restarts onto
  the target backend.** A substitution model is fixed at launch in three places —
  `{model}` in the template's argv, the cc-managed context env vars, and
  `_trackModel` ignoring the CLI's report — and the running process's endpoint and
  auth are fixed with the backend, so no `set_model` control request can move it.
  `Instance.switchModel` (the WS `model` frame's dispatcher) therefore:
  - target backend no longer in the registry → `422 BACKEND_GONE`
    (`backend '<b>' no longer exists — re-add it in Settings → Backends`), before
    anything is claimed; a removal racing past it fails in `spawn()` and takes the
    restart's rollback;
  - `claude` session → `claude` model: live `setModel` (`set_model` control
    request), **between turns only** — during a running turn it refuses
    `409 SESSION_BUSY` (`_assertBetweenTurns`, shared with `setEffort`) before
    writing anything to the CLI. `setModel` off `claude` throws a plain invariant
    `Error` (no `code`; unreachable from any surface);
  - every other pair — within one substitution backend, substitution → another
    substitution, `claude` → substitution, substitution → `claude` — **restart**.
    The target is a tier (the switch applies that tier's effort) or a
    `{model, backend}` pair the WS frame validated as a binding (`isKnownBinding`:
    the Claude catalog for `claude`, the backend's custom rows plus, for `ollama`,
    the curated presets, otherwise), which keeps the session's effort. The target
    model is canonicalized against the **target** backend (a Claude target gets
    its catalog launch tag). The restart is kill → set
    `this.backend`/`this.model`/`this.effort` and re-resolve the window and
    mid-turn steering (`_refreshModelCapabilities`, nothing carried) →
    `_wipeForResume` → `launch({resume})` (or `launch` with no `resume`, under `--session-id`, for
    a session with no conversation yet) → confirm. `spawn()` reads `this.backend`
    and `this.model` for the launch template, argv, context env and session
    record, so the new pair is both what runs and what a cold resume comes back
    on. Usage domain, cost rows, fork args and the restart manifest read the live
    `backend`, so they follow too.
  - cc does **no** transcript compatibility check across providers: the target
    CLI resumes the jsonl the previous one wrote.
- **Restart switch: refusals, confirmation, failure** (`_beginRestartSwitch`,
  `_runRestartSwitch`; every check runs and the switch's hold is claimed
  (`beginSwitch`) with no await in between):

  | Refusal | When |
  |---|---|
  | `409 SESSION_ROTATING` | a renewal or prune is under way |
  | `409` "another rewind/fork/prune/model switch is in progress" | a rewind, fork or model switch holds the session |
  | `409` relaunch in progress / being resumed | a respawn is launching, or a resume holds its claim |
  | `409` "not running" | no process |
  | `409 SESSION_BUSY` | status not `idle` (turn, spawning — which also covers a pending steer or interrupt), background agent tasks or bash jobs running |
  | no-op `{restart:false}` | the canonical target model AND its backend equal the running pair — no restart, ledger entry or divider; effort untouched. The same id on another backend is a switch |
  | `501 FUSE_BACKEND_UNRESOLVED` | a remote-system session (`_redirectPlacement`, off an in-process launcher) whose target backend's launch command does not resolve on cc's `PATH` — create's guard (`assertBackendLaunchResolvable`), run for the target pair |

  - A session whose model was never known (`this.model` null — a Claude resume
    with no record and no model in its jsonl, before its first `system/init`;
    launched with no `--model`, so on the account default) gets the label
    `(account default)` (`ACCOUNT_DEFAULT_MODEL_LABEL`), which stands in for `from`
    wherever a switch's from-side is shown or persisted, including the conductor
    view's `model`; the usage popover uses the same name for such a session. A
    failed switch restores `this.model` to `null`, never the label.
  - **Confirmed** when the relaunch has come up idle and outlived
    `RELAUNCH_GRACE_MS` (`_relaunchGraceMs` per instance). Then the ledger
    entry is written and the divider emitted live. A failure to write the entry,
    or a throw while announcing it (an `event` listener), is NOT a failed switch:
    it is logged and the session stays on the new model with no failure chip — a
    failed write costs only the divider's durability.
  - **Failed** when the relaunch throws, ends inside that window, or has not come
    up idle by `RELAUNCH_IDLE_DEADLINE_MS` (`_relaunchIdleDeadlineMs`).
    Cause: its last stderr line, else its `spawn_error`, else `exited code=…
    signal=…`, else the deadline. The backend, model, effort and capabilities are
    restored, the record is rewritten to the old pair, a failure ledger entry is
    written, and the session is **resumed again on the old pair** (same session
    id, conversation kept, its own context reading re-seeded). If that resume
    also fails the session is left `crashed`, recorded on the old pair;
    `modelSwitchFailure.error` names both causes.
  - **Cancelled** — a kill landing on the relaunch inside the window (a Terminate)
    is the user's stop: the record is rewritten to the old pair, the ledger entry
    carries `cancelled: true` (no `error`), the session stays stopped (no
    re-resume) and `modelSwitchFailure` stays null — no failure chip. Removing
    the session mid-switch is cancelled the same way.
  - The switch's hold lasts the whole run, released in `finally`: the session stays live for `isSessionLive` (a resume cannot
    reclaim the instance), an exit delivers no EXITED wake to an owner, and REST
    respawn is refused `409`.
  - `exitIgnored` is true from the kill until confirmation (a normal
    session is not archived by the attempt; no exit cause is recorded) — the
    relaunch window rewind and prune share (architecture.md → "Relaunch window"). From
    confirmation on an exit records its cause and `launch_failed` as usual — it
    shows in `lastExit`, in `describe_session`, and in the next `send_prompt`'s
    `SESSION_NOT_LIVE` with the exit details — but, the switch still holding
    the session, its owner is not woken at the crash: the EXITED wake is delivered
    once, when the switch ends (`exit_wake`), and until then the session stays
    registered (`dropWaits`). A normal session the attempt leaves
    with no process while still suppressed (a cancel, a double failure) is
    archived in `finally`, as its exit would have been.
  - The relaunch's replay skips the jsonl's context-usage seed (`_skipUsageSeed`,
    prune's rule): that reading was measured on the old model, and the window is
    already the new one's, so the chip reads `ctx —` until the new model measures.
    `loadHistory` consumes the flag before anything else, a missing transcript
    included; the failure arm clears it before re-resuming on the old model.
  - The failure and cancel arms await the attempt's replay (`_replayDone`, the
    detached tail of `spawn()`) before writing their ledger entry or emitting,
    so the divider follows every replayed line and that replay cannot also
    splice it.
  - `prompt()` refuses `409` for the whole run (`rewriteBlocksPrompts`), the grace
    window included; `setEffort` refuses `409`.
  - The conductor view (`toConductorView`) reports the switch's `from` as `model`
    until it settles — conductors do not see `modelSwitch`, and `summary().model`
    already names the target.
- **Known limitation — confirmation is "process up + grace window".** A model the
  backend accepts at launch but rejects on its first request surfaces as an API error
  in that first turn, not as a switch failure, and the session stays recorded on
  the new model.
  Live **"Change effort"** is *not* refused here: it repoints no endpoint — every
  backend runs the same inner Claude CLI, which handles `/effort` locally, and
  `--effort` is already passed unconditionally at spawn for all of them.
- **`launch_failed`** is emitted when the subprocess terminates on its own — it
  died (daemon gone, cloud-auth 401) **or never started at all** (wrapper binary
  missing, where `stderr` is `null` and the reason is on the preceding
  `spawn_error`) — see [protocol/ws-events.md](protocol/ws-events.md#websocket-event-payloads).
- **Off-spec stream framing is coded for, not assumed away.** A gateway may frame a
  content block so its close never reaches the parser — `content_block_start` with no
  `content_block.type`, or a `type` of `"output_text"`: the block opens on its first
  `text_delta` and its `content_block_stop` emits nothing. Unhandled, that makes the soft
  interrupt a no-op against these backends, which is why
  `QuiescenceScan` retires a block on the next `${msgId}:${blockIdx}` key as well as on
  its own close — see [protocol/subprocess.md](protocol/subprocess.md) → Two-tier interrupt. Third coded-for
  off-spec trait alongside the all-zero `message_start.usage` block (above) and the
  wrapper-crash `launch_failed`. There is still **no** per-backend adapter: every
  backend runs the same `claude` CLI, so each such trait is handled once, in the shared
  parser/instance path.
- **Any bookkeeping derived from MATCHED open/close events is forgeable by a gateway**
  — the bug class to check first when a defect looks backend-specific. The interrupt,
  control-request and drain paths (`Instance.interrupt`, `_openDrainWindow`,
  `_closeDrainWindow`) never read `CLAUDE_BACKEND_ID`.
- **Real gateway captures are in `tests/fixtures/`** — `nonclaude-*.stdout.jsonl` /
  `.transcript.jsonl` (provenance and scrub in the header of
  `tests/nonclaude-usage-captures.test.mjs`). On every one, `result.usage` is that turn's
  sum of `message_delta.usage`; `message_start.usage` is a placeholder (whole context
  with output 0, an overestimate, or all zero). Some backends report
  `cache_read_input_tokens` on the delta; others never send the key and count the
  whole context as input — `src/cacheEstimate.ts` estimates their cache read.
  `scenario-zero-usage-delta.json` is an authored all-zero-start fixture. For
  cross-backend questions about what was persisted, the session jsonls are a corpus,
  attributable per session via the `backend` field of its record in `<store>/sessions.json`.
- **No `cost_usd`** is persisted for its turns (`src/costTracking.ts`): the CLI's
  `total_cost_usd` is Anthropic list pricing applied to someone else's model. Its
  tokens are persisted like a Claude turn's; a turn whose calls reported no cache read
  persists the estimated split, flagged `cache_estimated` (see protocol/ws-events.md →
  `turn_end.cacheEstimate`).
- **Own usage-window domain** — `usageDomainOfBackend()` maps `claude` to the
  monitored `anthropic` domain and every other backend to `backend:<its id>`. The
  namespace is load-bearing: ids are user-chosen, so an un-namespaced map would let a
  row named `anthropic` land in the monitored domain and be auto-stopped against a
  window it never touches. Only `anthropic` has a monitor, so a **root** tree with no
  Claude agent is exempt from the overage stop/resume flow — membership is resolved
  from the tree's root, so every member of a tree containing any Claude agent is in.
  Adding a monitor later is one `Set` entry (`src/usageWindowDomains.ts`).
- **The session record holds it** — the `backend` field of the session's record in
  `<store>/sessions.json` (`src/sessionStore.ts`), keyed by the PUBLIC id, is
  `{backend, model, contextWindowTokens}` and mirrors the running pair on **every**
  backend, `claude` included (`Instance._recordBackend`). Written at every
  spawn/resume, on a live `setModel`, and when `_trackModel` adopts a changed
  model; a rotation (`/clear`, prune) never touches it. Two things the CLI jsonl
  can't carry: which backend ran the session, and the model id in full — and the
  jsonl's newest assistant line names the **previous** model until a turn runs on
  a new one, so a cold resume reads the record's model ahead of the jsonl. A
  missing record (a session never spawned since) still reads as `claude`, with the
  model recovered from the jsonl; a `null` model means backend-known/model-unknown
  (resume falls back to the jsonl and the next spawn self-heals it).
  `contextWindowTokens` is a fallback used only when the registry can no longer
  resolve the model's window. If the recorded backend has since been REMOVED from
  the registry, resume is refused `422 BACKEND_GONE` (below). A restart model
  switch rewrites it to the new pair (at the relaunch's spawn) and back to the old
  one on failure.
- **The record also holds the switch ledger** — `modelSwitches: [{id, at, segment,
  afterUuid, from, to, ok, error?, cancelled?, fromBackend?, toBackend?}]`, one
  entry per confirmed or failed restart switch, oldest first. `fromBackend` +
  `toBackend` are present together, only on a switch that crossed backends. It is the transcript divider's durable home (the jsonl is the
  CLI's): `loadPersistedTranscript` splices each entry of the segment being read
  after the line whose `uuid` is `afterUuid` (`null` = first; always `null` when
  the segment had no conversation to resume, since its file is deleted before the
  `--session-id` relaunch) — see
  [components/sessions.md](components/sessions.md#srctranscriptts) → `src/transcript.ts`. A rewind that truncates
  an entry's anchor moves it to the last surviving line (`reanchorModelSwitches`). A
  fork does not inherit the ledger.

There is deliberately **no** per-backend health check and **no** per-backend model
catalog. A bad backend or model simply fails at spawn and surfaces as
`launch_failed`.

### Missing backends are refused, never downgraded

Falling back to `claude` when a backend id can't be resolved would launch the real
CLI against the real Anthropic account with a **foreign model id** — an opaque
failure, billed. So every path refuses instead. These are independent doors on
purpose: each closes a distinct route, and none subsumes another.

| Door | Where | Refusal |
|---|---|---|
| Create with an **explicit** unknown backend (`POST /api/instances`, restart replay) | `_doCreate`, `src/instances.ts` | `422 BACKEND_GONE` |
| Resume whose **recorded** backend was removed since | `_doCreate`, same guard | `422 BACKEND_GONE` |
| Change model onto a removed backend | `Instance.switchModel`, `src/instances.ts` | `422 BACKEND_GONE` |
| Spawn/respawn after the row was removed **under a tracked instance** | `Instance.spawn()`, `src/instances.ts` | throws, instance → `crashed` (visible), instead of taking `resolveBackendLaunch`'s identity branch |
| **Removing** a row that anything still references | `removeBackend()`, `src/appSettings.ts` | `409` — see [Settings → Backends](#settings--backends) |

## Custom models

`models.customModels: [{ label, model, backend, contextWindow, midTurnSteering }]`
— the models selectable for a substitution backend.

- Identity is the `(backend, model)` pair (`model` is the backend's own model id):
  re-adding a pair replaces that row's values and moves it to the end of the list,
  and one model id may be registered on several backends.
- **Edit** (the row button in Settings → Models, or `PATCH /api/settings/models/custom/:backend/:model`)
  changes `label`, `contextWindow` and `midTurnSteering` only, keeping the row's list
  position. The pair is read-only because tier/role bindings and session records name
  it; to change it, remove the model and add it again. A running session keeps its
  spawn-time window and steering until its next spawn or resume.
- An MCP `spawn_instance` naming such an id by the id alone is refused
  `MODEL_AMBIGUOUS` (carrying `model` + `backends:[<id>]`, registry order) until its
  `backend` argument picks one. A curated preset counts as registered on `ollama`, so
  a preset id added on another backend is ambiguous too. Tiers and roles bind pairs
  and are never ambiguous.
- The cost dashboard's per-model breakdown groups by model id alone (cost rows record
  no backend), so one id on two backends shows as one row.
- `backend` must name a substitution backend (never `claude`).
- `contextWindow` is **required** and must be a positive number of raw tokens
  (stored `Math.round`ed). It
  drives the context-usage bar and both cc-managed env vars at spawn, so a wrong
  value silently truncates or over-fills the window. Resolved by
  `contextWindowForModel(backend, model)` (`src/appSettings.ts`) — an **exact** match
  on the `(backend, model)` pair for a custom row, which is the registry key. There is no client-side mirror: the server
  ships the resolved number as `contextWindowTokens`.
- `midTurnSteering` is **required** on a stored row (migration
  `0030-backfill-mid-turn-steering` backfills `true`) and **opt-out** on the wire:
  `POST /api/settings/models/custom` stores `true` unless the body carries an
  explicit `false`. Set `false` for a model that hard-errors on — or silently
  swallows — a user message written into a running turn. Settings → Models shows it
  as the **Accepts mid-turn steering** checkbox (`#cm-steer`, checked by
  default); the list badges only the opt-out (`· no mid-turn steering`).

### The curated Ollama cloud catalog

`src/ollamaCloudModels.ts` ships a read-only catalog of Ollama cloud coding models, each with its
native `contextWindow` — bindable with no "Add" step. A preset may also carry
`midTurnSteering: false` (optional there — absent means steerable); no row declares
it today. **Scoped to the built-in
`ollama` backend only**: `backendModels(backend)` (the backend's registered models,
which `isKnownBackendModel(backend, model)` tests membership of) lists the presets
just for that row, and the picker renders the optgroup only there. A user-defined backend
has no curated catalog. `OLLAMA_CLOUD_TIER_DEFAULTS` (a per-tier UI pre-selection only — see the module for which tiers carry one) applies when a tier switches
to the `ollama` row — `DEFAULT_TIER_BACKEND` stays all-Claude.

## Capability tiers & roles

**Tiers** — `CAPABILITY_TIERS` (the tier list in `src/modelVersions.ts`) is the primary spawn vocabulary. Each binds to `{backend, model}` under
`models.tierBackend`. Defaults (`DEFAULT_TIER_BACKEND`) are all-Claude; see the module for the per-tier mapping.

`models.defaultTier` (`getDefaultSpawnTier()`, fallback `DEFAULT_SPAWN_TIER`) names **which** tier is the
default. A fresh spawn that names no model/tier/role resolves through
`defaultSpawnBinding()` = `getTierBackend(getDefaultSpawnTier())` — so it also picks up that tier's
**default effort** — on both fresh-spawn surfaces (MCP `spawn_instance`, and `POST /api/instances` when
neither `model` nor `backend` is given; absence is judged on the **trimmed** value, so `model: ""` counts
as absent). Total by construction: both halves revert on their own, so the result never has a null model.
A **resume** is excluded — it recovers the model **and backend** it last ran. Without that recovery `claude --resume` would launch on the account default (often Opus) and silently flip a Sonnet or Haiku session; an explicit `model` on the resume still wins and is canonicalized the same way.

<a id="same-row"></a>
**Same-row guarantee (`POST /api/instances`).** A fresh model-less spawn that *does* name a row uses
**that** row instead of the default tier — `role` first (`resolveRoleBackend`), else a known `tier`
(`getTierBackend`); `role` first because that is [resolveSpawnEffort's own
precedence](#default-effort). The binding and the default effort then always come from one row, but by
two different mechanisms depending on the branch:

| Branch taken | How the axes stay on one row |
|---|---|
| named `role` | `role` is forwarded **trimmed** (the exact string that resolved the binding, so `resolveSpawnEffort` recognises it). A stale `tier` alongside it needs no clearing — `resolveSpawnEffort` ranks `role` above `tier`, so `{role:'conductor', tier:'fast'}` gets the conductor row for both axes while the forwarded `tier` stays `'fast'`, unread. |
| named `tier` | `tier` is **overwritten** with the trimmed tier that resolved the binding. |
| neither | `tier` is **overwritten** with `getDefaultSpawnTier()`. |

**A named `backend` with no `model`.** Naming a backend is a choice the gate never overwrites, so the row
can only supply the *model*, and only when the row is on that same backend. Per named backend:

| Named `backend` | Row on `claude` | Row on a substitution backend |
|---|---|---|
| `claude` | model filled from the row (and that row governs effort, per the table above) | `422 BACKEND_MODEL_MISSING` — no Claude model to fill |
| a registered substitution backend | `422 BACKEND_MODEL_MISSING` (`_doCreate`'s own guard, unchanged — cc can't know which of that backend's models was meant) | same `422` — deliberately **not** filled from a matching row; that path never reached the account default, so it kept its existing refusal |
| unregistered | `422 BACKEND_GONE` | `422 BACKEND_GONE` |

No fresh-spawn path on either surface now reaches the CLI's account default: every one either resolves an
explicit `--model` or refuses. Refusal codes are documented with the endpoint in
[protocol/rest-instances.md](protocol/rest-instances.md).

**Roles** are a parallel bindable layer under `models.roleBackend`. A role binding is
**either** a tier reference `{kind:'tier', tier}` — follow whatever that tier points
at — **or** a concrete `{backend, model}`. The two are told apart by
`kind === 'tier'`; a tier reference names no backend, so it keeps `kind`.

- **Built-in**: `ROLES` (the seed role list in `src/modelVersions.ts`), each defaulting to the tier
  reference `DEFAULT_ROLE_BINDING` names for it. The Conduct button spawns via the Conductor role; built-in
  playbook stages pin the Planner and Reviewer roles, and `playbooks/*.json` names which.
- **User-custom**: `models.customRoles: [name]`, name-only (the name is the
  display), matching `^[A-Za-z][A-Za-z0-9-]*$` (≤40) and case-insensitively disjoint
  from tiers, built-in roles, family aliases, and other custom/plugin roles. Created
  bound to `powerful`.
- **Plugin-owned**: live-derived from enabled plugins, namespaced
  `<plugin-id>/<slug>`, never persisted. A manifest binding may only be a tier
  reference or `{backend:'claude', model}` — every other backend is **user-local**
  (its rows exist only in this user's settings). A **user override** of a plugin role
  *may* name any backend and is persisted under `models.roleBackend` keyed by the
  namespaced id, beating the manifest at spawn. See [plugins/manifest.md](plugins/manifest.md).

**Dead-binding revert.** A valid binding is returned **verbatim** — never silently
rewritten. Only an invalid one (unknown Claude version, a since-removed model, an
unknown backend) falls back: `getTierBackend` to the tier's default Claude backend,
`getRoleBinding` to the role default (a custom role to the default spawn tier).
`resolveRoleBackend` delegates a tier reference to `getTierBackend`, so a
role → tier → dead-model chain reverts correctly, and re-guards a plugin *manifest*
Claude id (which nothing else re-validates) against a retired catalog version.

**Changing a family default.** Moving a catalog family default moves only tiers with
no valid stored binding. A stored `models.tierBackend` entry keeps its version —
including the `{backend:'claude', model:<old family default>}` entries migrations
0016 → 0018b wrote into legacy stores. Moving such a tier means rebinding it in
Settings → Models.

### Default effort

A **second axis** on the same rows: which model a spawn runs *on* is the binding
above; how hard it *reasons* is the effort. The two vocabularies stay disjoint —
`low`/`medium`/`high`/`xhigh`/`max` (`EFFORT_LEVELS`, `src/effortLevels.ts`) never
name a tier, and no tier word is an effort level.

| Key | Shape | Default |
|---|---|---|
| `models.tierEffort` | `{<tier>: <level>}` | `DEFAULT_EFFORT` (`high`) |
| `models.roleEffort` | `{<role>: 'inherit' \| <level>}` | `inherit` |

`inherit` means *follow the bound tier* — mirroring how `resolveRoleBackend`
delegates a tier reference to `getTierBackend`, so a role has one inheritance story
for both axes. A role bound to a concrete `{backend, model}` has no tier to follow,
so its `inherit` resolves to `DEFAULT_EFFORT`. `inherit` is a role-only sentinel: a
tier has nothing to inherit from, so `setTierEffort` refuses it (400). Invalid
stored values revert on read, like the bindings.

cc passes `--effort` and `--thinking` to every Claude model with no per-model gate.
A model the CLI's own catalog marks as refusing disabled thinking is handled by the
CLI when a caller asks for `thinking: 'disabled'`.

**`resolveSpawnEffort({effort, tier, role})` (`src/appSettings.ts`) is the single
resolution point** — the effort counterpart of `resolveBackendLaunch`. Precedence:

1. an explicit `effort` (MCP `spawn_instance`, the spawn dialog's Advanced options,
   the `POST /api/instances` body) — **validated here**, so an invalid explicit
   value throws `400 invalid effort` instead of silently decaying to a default;
2. `role` → `resolveRoleEffort(role)` (explicit level, else the inherited one);
3. `tier` → `getTierEffort(tier)`;
4. `DEFAULT_EFFORT`.

Role before tier: a spawn resolves its model through one or the other, never both,
but a caller passing both gets the more specific. An unknown tier/role name falls
*through* rather than refusing — unlike a missing backend there is no billing
hazard, only a level.

`InstanceManager._doCreate` is the only caller: `tier`/`role` reach it from
`mcp/handlers.ts` `spawnInstance` (which already knows which one it resolved the
model through) and from the `POST /api/instances` body. Neither name is stored on
the `Instance` — `this.effort` holds the resolved level.

**What each relaunch path does** — only the first ever consults a tier/role default,
so a changed default moves *new spawns*, never anything already running:

| Path | Effort |
|---|---|
| Fresh spawn (dialog / Conduct / `spawn_instance` with a tier or role) | resolved through the chain above |
| Resume via `_doCreate` with no tier/role — sidebar one-click, `spawn_instance({resume})` | step 4, `DEFAULT_EFFORT`: a resume recovers its model from the jsonl/session store, not from a binding, so there is no row to inherit from |
| Restart manifest (`src/resumeRestart.ts`) | step 1 — it carries the recorded `effort` explicitly, so the session comes back at the exact level it was running at |
| `POST /api/instances/:id/fork` | step 1 — `create({… effort: inst.effort …})`, so the fork inherits the source session's level (it *does* re-enter `_doCreate`, unlike the row below) |
| `Instance.launch({resume})` — `POST /instances/:id/respawn`, crash-respawn, rewind, prune | reuses the live `this.effort`; these never re-enter `_doCreate`, so nothing is re-resolved |
| Restart model switch (`Instance.switchModel`, every pair but Claude→Claude) | a picked tier: its Settings-row effort (`getTierEffort`); a picked registered model (`{model, backend}` frame): the session's own `this.effort`. Set before the relaunch; restored on failure. The live Claude→Claude switch leaves effort alone |

**A live "Change effort"** (⋮ menu → `⚡ Change effort`, `Instance.setEffort`) moves
`this.effort` and nothing else — there is no on-disk store for effort. Every row
above that *reuses the live value* therefore comes back at the changed level:
`Instance.launch({resume})`, the fork's `createArgs`, and the restart manifest
(`drainToManifest` reads `summary().effort`). The one row it cannot reach is the
no-manifest resume — sidebar one-click — which still lands on
`DEFAULT_EFFORT`, because effort is never persisted per session. The debug
`meta.json` `effort` field is deliberately left alone: it records what the process
*launched* with. Mechanism + the idle-only refusal:
[features/session-actions.md](features/session-actions.md) → Change effort.

The client **never** resolves this chain. The `/api/settings/models` payload ships
`tierEffort` (effective, always concrete), `efforts` (the level catalog),
`defaultEffort` (`DEFAULT_EFFORT`, so a client fallback lands on the level the server
would resolve rather than the first level in the catalog), and
`roleEffort: {<role>: {effort, inheritsTo}}`, where `inheritsTo` is what `inherit`
resolves to right now — computed server-side purely so the UI can render the
`Inherit (<level>)` label. The caller-facing statement of the chain lives in the
MCP `spawn_instance` `effort` schema description.

## Context windows

Every model has exactly **one** native context window. There is no per-spawn
window choice and no routing selector.

**Claude models** declare theirs in the `src/modelVersions.ts` catalog as
`contextWindow` (raw tokens), plus an optional `launchTag` — the suffix the CLI
needs to actually reach that capacity. A model carries `launchTag` only where its
native window is a separate build with a distinct id; everything else launches
bare. The catalog is authoritative for which model is which, so those values are
not restated here.

**Substitution-backend models** declare theirs on their custom-model row
(`contextWindow`, required) or carry it in the curated Ollama preset catalog.

### Resolution

`resolveContextWindowTokens({backend, model})` in `src/appSettings.ts` is the
single place capacity is resolved: it dispatches on `backend` to either
`claudeContextWindowTokens()` (catalog) or `contextWindowForModel()` (registry).
`Instance.create()` calls it once and stores the number as
`contextWindowTokens`, which then feeds every consumer — the substitution
backend's `CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
`summary()`, the MCP projection, the header ctx chip, forks, and the resume
manifest. **Unknown capacity is `null` and renders as `ctx —`** — never a
fabricated default — except that a live model switch to an unknown model keeps
the window the session already held (first bullet below).

- **A live switch carries a known window over an unknown one.** On a live
  switch of a running session (`_trackModel`'s real-switch branch and
  `setModel`, both via `_refreshModelCapabilities({carryKnownWindow: true})`),
  a new model whose window resolves to `null` leaves `contextWindowTokens` at
  the value the session already held; a new model whose window is known takes
  that window. The carried number can mislabel capacity (a Haiku 4.5 session
  switched to an unrecognised 1M-class id keeps `200k`) — accepted so the chip
  stays populated. The rule needs a prior value: a create, a cold resume, a
  restart model switch and `_trackModel`'s silent-adopt branch resolve exactly, so a session that starts
  on an unknown model reads `null`. The `model_changed` notice and the
  context-reading drop are unaffected — only the denominator carries.

- **The substitution denominator is static.** Nothing in `src/` reads an Ollama
  `num_ctx`; the window is the custom-model row's `contextWindow`, else
  `OLLAMA_CLOUD_MODELS` (`src/ollamaCloudModels.ts`), else `null`.
- **`addCustomModel` checks `contextWindow` only for a finite value > 0**, never
  against the model's real window.
- **The fill readout does not clamp.** `currentFillPct` / `formatPct`
  (`shared/usage.ts`) render an understated window as >100%. Triage a >100% chip by
  reading the session's model and its window row first.

A binding is exactly `{backend, model}`. The session record's `backend` (in
`<store>/sessions.json`) and the resume manifest carry `contextWindowTokens` as a **fallback only**, used when the model's custom-model
row was deleted since the session last ran; live registry resolution wins
whenever it succeeds.

### Mid-turn steering capability

`resolveMidTurnSteering({backend, model})` in `src/appSettings.ts` is the single
place "can this model take a user message injected into a running turn?" is
resolved. Same precedence and matching rules as capacity above: the `claude`
backend short-circuits to `true`, a custom-model row wins over a curated preset,
the `(backend, model)` match is **exact**, and anything unknown resolves `true` (the
pre-flag behaviour). `Instance` stores it as `acceptsMidTurnSteering`, re-resolved
alongside capacity by `_refreshModelCapabilities()` whenever the model changes.
Never persisted in the session store or the resume manifest — a deleted row degrades to
`true`, which is what "nothing declared" means.

`false` changes the injection route and the wake route, both documented in
`docs/protocol/subprocess.md`: every mid-turn injection site becomes a block-edge stop + fresh turn
(`Instance.needsPostStopSteer` → `promptOrQueueSteer` → `queueSteerAfterStop`;
protocol/subprocess.md's `user` row lists which sites are routed and which are not), and an
idle wake into that session is held until its own next `turn_end`
instead of stopping it.

### Canonicalization is gated on `backend`

`canonicalizeModel(modelId, backend)` maps a reported id to its catalog id and applies the launch tag. `backend` is a
**required positional**, and that gate is the only reason this is a no-op for a
substitution model — *not* `familyOf()` returning null:

- `backend === 'claude'` → strip any terminal tag, map a dated snapshot suffix
  (`-YYYYMMDD`, how the API reports a catalog version in `message_start` and the
  jsonl, e.g. `claude-haiku-4-5-20251001`) to that version's catalog id, then
  re-apply the catalog `launchTag`. An unknown dated id stays verbatim with
  unknown capacity. The mapping is what keeps the CLI's per-turn `system/init`
  (catalog id) and the API's `message_start` (snapshot id) from registering as a
  model switch. This is also what re-tags the bare id recovered from a jsonl on a
  cold resume, so each model comes back at its own native window.
- any other backend → the id is returned **byte-exact**. A substitution model id
  is an opaque registry key that may legitimately end in `[1m]` or look
  Claude-shaped; every registry lookup matches it exactly, so normalizing it
  silently drops the context env vars and breaks `{model}` substitution.

Omitting the argument yields `undefined !== 'claude'` → verbatim, i.e. it fails
toward preserving the caller's id rather than mangling it.

## Settings → Backends

Panel (`BackendsSection`, `web/src/features/settings/BackendsSection.tsx`; route `#settings/backends`): one card per registry row showing label, id, template
(blank shows `claude`), its env pairs, and the custom models bound to it. Managed
rows carry a **built in** badge, show their template and env read-only, and have no
Remove. One shared add/edit form (id + label + template + an env textarea, one
`KEY=VALUE` per line) — for user rows only.

Removing a backend **never cascades**. The DELETE is refused **409** — message
surfaced in the panel's status line — while *either* of two things still references
the row:

- **any custom model is bound to it** (message names those model ids) — remove the
  models first;
- **any tracked instance is on it** (message names those session ids) — **archive or
  delete** those sessions first. `liveBackendUsage()` (`src/instances.ts`) counts
  every instance in `byId`, *including exited ones*: an exited instance is still
  respawnable (crash-respawn, overage auto-resume, rewind), and it is exactly that
  later relaunch that would hit the real `claude`. So **killing is not enough** — the
  kill button leaves a persistent instance in `byId` and the 409 repeats; only the
  session archive/delete paths call `instances.remove()`.

Once nothing references it, any tier/role left pointing at one of its models reverts
through the normal dead-binding path.

## Settings → Models

One row per tier, rendered **Frontier → Powerful → Balanced → Fast**, each with a
**backend select** driven by the registry (a user-added row appears here with no code
change), a **model select scoped to the chosen backend**, and a **default-effort
select**, plus a per-tier **enable switch** and **default radio** (default falls
back to the first enabled tier in order balanced → fast → powerful → frontier). The
two binding selects come from one shared `BackendPicker` and the effort select
from `EffortPicker` (both `web/src/features/settings/models/ModelsSection.tsx`) — both
reused by the Roles rows.

- **`claude`** → the Claude version list, one option per version. Each model has a
  single native context window, so there is no window sub-choice.
- **any other backend** → a curated optgroup (built-in `ollama` row only) + a
  **"Custom models"** optgroup filtered to that backend; `(add a model under Custom models)`
  when it has none.

**Custom models** fieldset: label + backend select + model id + **required** context
tokens; each row has **Edit** (loads the shared form with backend and model id locked) and **Remove**. **Roles** fieldset: one select per role listing every tier plus `Custom`
(which reveals the shared backend/model pickers), a **default-effort select** whose
first option reads `Inherit (<level>)` — the payload's `inheritsTo`, so a row is
never opaque about what it will run at — a name-only add form for custom roles, an
`×` remove on user rows, and a badge naming the plugin, on its own line under the
role name, on plugin rows. A plugin role's effort is user-settable like its binding,
persisted under `models.roleEffort` by the namespaced id.

Every mutation is a single request (POST, PATCH or DELETE) that returns the full refreshed state, re-rendered
immediately — no restart. Endpoints: [protocol/rest-settings.md](protocol/rest-settings.md#rest-endpoints-settings-voice-auth-and-costs).

**Layout** (`TiersCard`, `RolesCard` and the `WIDE` table in
`web/src/features/settings/models/ModelsSection.tsx`, which owns the breakpoints). Each list
(`ul[data-testid="tier-list"]`, `ul[data-testid="role-list"]`) is a CSS container, so a row's
form follows the width of its list, not the viewport or the sidebar.

- **Captions.** Every select sits under its own `<label for>` caption (`Captioned` → `Field`,
  `web/src/features/settings/ui.tsx`), and carries a row-specific `aria-label` that contains
  the caption's word (`Model for the Fast tier`).
- **Tiers, wide.** Once the tier list's container passes its `WIDE.tier` breakpoint, each row
  is one line on the grid `TiersCard` defines, under one shared column header, and the per-field captions and wrappers drop out (`display: contents`
  plus a hidden caption).
- **Tiers, narrow.** Below it each row stacks: an identity line (enable switch, name, and the
  default radio with its own `Default` caption), then the backend select, then the model and
  effort selects as two equal halves of one line.
- **Roles.** Roles have no column header, so their captions show at every width. Past the
  `WIDE.role` breakpoint a row is one line (name, binding, and for a **Custom** binding the
  backend, model and effort); below it the name takes its own line and the selects wrap in two
  columns. A user role's `×` remove sits on the name line when narrow and at the row's end
  when wide. A plugin role's chip takes its own line under the name, so the name keeps the label
  column's full width; a long name or plugin id truncates.
- **The model/effort pair.** Model and effort are wrapped together in one `[data-field-pair]`
  element (`BackendPicker`), which goes `display: contents` on a one-line row. A tier-bound role
  has no model select, so its effort stands alone and no pair is emitted.

Verified by `web/e2e/settings-models-layout.spec.ts` (geometry in a browser, swept across
viewports and sidebar widths: nothing overflows the page, the Settings column or the Models
section; each Claude model's name fits its select; every select and default radio shows a
caption its name contains; every control is uncovered and clear of its row's other
controls; a plugin role's name is not truncated and its chip sits below it,
left-aligned) + `web/src/features/settings/models/fieldLabels.test.tsx` (the DOM
contract) + `web/src/features/settings/models/models.test.tsx` → `Models → role label`
(the plugin chip's DOM structure).
