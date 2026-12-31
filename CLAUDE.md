@CONVENTIONS.md

## Exploring this repo

Always read `README.md` at the project root before exploring the codebase. It has up-to-date functional and technical overviews (project list behavior, worktree layout, server architecture, etc.) and will usually answer orientation questions without needing to grep the source.

When `README.md` doesn't go deep enough, load the relevant detail file — every doc named below is a layer under `CONVENTIONS.md`'s "update the most specific file" rule:
- **Feature / UI behavior** → `docs/features.md`, the index into `docs/features/*.md`
- **The web UI** → `web/`, the React UI served at `/`; its shared client modules are `shared/` files reached through the `@shared/*` alias. Build, mounts and layout: `docs/components/web.md` → `src/webBuild.ts`, `web/`
- **Backend registry (launch templates + env), custom models, tiers/roles, Claude context windows** → `docs/models.md`
- **Subprocess protocol, WebSocket messages, REST endpoints** → `docs/protocol.md`, the index into `docs/protocol/*.md`
- **Embedding cc in another app — `?view=sidebar`, framed focus pages, host messages** → `docs/embedding.md`
- **Code mode — `run_code`, the in-script `cc` API, `describe_tools`, progress/cancel** → `docs/code-mode.md`
- **`/mcp` as an application API — URL contract (caller in the path, `?format=`), JSON results and `outputSchema`, error channels, REST alias, `CONDUCTOR_MCP_URL`** → `docs/mcp-applications.md`
- **Other ccs forwarded under `/servers/<id>/` — states, header rules, when a server is cut** → `docs/protocol/servers.md`; modules: `docs/components/servers.md`
- **Showing other ccs in one page — the bar, the frames, who may write browser history, "in view"** → `docs/components/servers-ui.md`; as the user sees it: `docs/features/servers.md`
- **Instance lifecycle, on-disk state, migrations** → `docs/architecture.md`
- **What a module owns** → `docs/components.md`, the index into `docs/components/*.md`
- **Testing — the gate, suites, fakes, test slots** → `docs/testing.md`; systems, FUSE and gated real-dependency suites → `docs/testing-systems.md`; the suite hang guard → `docs/testing-hang-guard.md`
- **Project name → directory resolution** → `resolveProjectDir` in `src/projectRegistry.ts` is the single chokepoint every project path comes from, and it is ONE record read; `registerProject` is the one guarded writer. The realpath rule, the delete-means-deregister rule and the reserved-name refusal are in `docs/components/store.md` → `src/projects.ts`
- **Event log on-disk format (record kinds + fields; plugins read it)** → `docs/event-log.md`
- **Plugin manifest schema, reverse proxy + bridge protocol, `/api/plugins`, Plugin Library** → `docs/plugins.md`, the index into `docs/plugins/*.md`
- **A plugin tool that shows a page in the chat (widgets), the `[[cc:widget…]]` markers** → `docs/plugins/widgets.md`; both formats are written and read only in `shared/widget.ts`
- **Windows launcher / installer contract (installer itself is the separate code-conductor-windows project)** → `docs/windows.md`
- **Host-OS differences (spawn options, shell, kill, command splitting, path keys, feature capabilities)** → `Platform` in `src/platform/`; no `process.platform` elsewhere
- **Project-scoped I/O — git, files in a project tree, commands run in one** → take the project's `System` handle (`src/systems/`) rather than bare `node:fs`/`spawn`; `docs/architecture.md` → Conventions carries the rule and the list of sanctioned exceptions
- **The System provider wire protocol — frames, capabilities, the `exec` lifecycle, the derivations, the error taxonomy, how to write or verify a provider** → `docs/systems-protocol.md`
- **A remote worker's FUSE-union chroot — the tier table, the mount record, teardown, the boot sweep** → `src/systems/fuse/`; `docs/components/fuse.md` (the daemon: `docs/components/fuse-daemon.md`)
- **Conductor role prompt / orchestration contract** → `conventions/conductor/core.md` (always-on core) + `conventions/conductor/*.md` (toggleable conventions); composed by `src/conductorConventions.ts` (`composeCurrentConduct`), written to `.conduct/CONVENTIONS.md` by `materializeCurrentConduct` (`src/conduct.ts`) before every conductor spawn/resume from `Instance.launch` (`src/instances.ts`), and loaded via that dir's `CLAUDE.md` `@CONVENTIONS.md` import
- **Conventions (three scopes, all on `src/fragmentCatalog.ts`; sources under `conventions/<scope>/`, stores under `<store>/conventions/<scope>.json`)** → Conductor: `conventions/conductor/*` + `src/conductorConventions.ts` (regenerated into `.conduct/CONVENTIONS.md` before every spawn by `src/conduct.ts`, imported by `.conduct/CLAUDE.md` via `@CONVENTIONS.md`). Workspace: `conventions/workspace/core.md` + `conventions/workspace/*.md` + `src/workspaceConventions.ts`, composed into every project's in-tree `CONVENTIONS.md` by `src/projectClaudeMd.ts` (above the project block) and into `.conduct/CONVENTIONS.md` by `src/conduct.ts` — no file outside the projects. Project: `conventions/project/*.md` + `src/projectConventions.ts`, regenerated into each project's in-tree `CONVENTIONS.md` by `src/projectClaudeMd.ts` (selection = its line-1 `<!-- cc:conventions … -->` marker) and imported by that project's `CLAUDE.md` via `@CONVENTIONS.md` — as this repo does. Skill parts (a fragment's `<!-- cc:skill … -->` tail delivered as a generated `--plugin-dir` skill) → `shared/skillPart.ts` + `src/conventionSkills.ts`, `docs/components/playbooks.md` → Convention skill parts.

## Code conventions

Where the `CONVENTIONS.md` rules land in this codebase. Rationale + examples in `docs/architecture.md` → "Conventions".

- Thin wiring: UI feature logic lives in `web/src/features/<area>/` (DOM-free logic in the `@shared` modules, the transcript model in `web/src/conversation/`); `main.tsx`/`App.tsx` only mount and start features. A feature opens another feature's dialog or view only through the `open*` APIs (`features/dialogs/api.ts`, `features/views/api.ts`) and otherwise imports only its store, action or component modules; `web/src/app/` imports no feature and reaches them through `app/events.ts`.
- One implementation across surfaces: git/worktree/diff/session logic lives once in `src/worktrees.ts` + siblings, imported by the `src/routes/` routers and `mcp/handlers.ts`.
- Single-source catalogs: `modelVersions`/`whisperModels`/`ttsModels` own the authoritative list + allow-list server-side; the client fetches them.
- Migrations go in `migrations/` (see `migrations/migrations.md`). cc has no external API clients, so the whole MCP/REST surface is unstable-by-design; the only read-time-tolerance exception is the Claude CLI's session jsonls.
- Docs indexes: `docs/features.md` and `docs/protocol.md` list their topic-file groups sorted by file name without `.md`, in code-point order (`mcp` before `mcp-results`); add a new group at its sorted place rather than appending it, so parallel branches insert at different lines.

## Testing

- `npm test` is the gate: both typecheck halves (`typecheck:node`, `typecheck:web`), then the node suite (`tests/run.mjs`), then the `web/` Vitest suite; both suites always run and the closing summary names the red one. `npm test -- <files>` routes `tests/` files to node and `web/src/` files to Vitest and typechecks only their halves. `npm test -- --changed` runs the suites a diff against main's merge-base (plus uncommitted and untracked files) selects, and everything when it cannot scope; it is a pre-merge shortcut, not a substitute for the full gate. `npm run test:node` / `test:web` run one suite after its half; bare `node tests/run.mjs` skips the typecheck.
- The node suite's runner is `node:test` + `node:assert` and adds no dependency (Termux).
- Fake-binary env var: `CLAUDE_BIN`. Real-binary smoke gate: `RUN_REAL_CLAUDE=1`.
