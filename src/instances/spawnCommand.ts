// How Instance.spawn builds the claude CLI's argv and launch env. Runs as the
// instance (`this: Instance`) and stays synchronous, because spawn() is. spawn()
// appends --model and --resume/--session-id to the returned argv. Before adding
// a flag that carries system-prompt text, read the SINGLE-SLOT CHANNEL note in
// Instance.spawn.
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, chmodSync } from 'node:fs';
import type { Instance } from '../instances.ts';
import { buildSettingsJSON, buildMcpConfigJSON } from '../settings.ts';
import { isConductorInstance, sessionKindOf } from '../conduct.ts';
import { cliEnvBase } from '../cliEnv.ts';
import { claudeConfigDir } from '../claudeConfigDir.ts';
import { LOCAL_SYSTEM_ID } from '../systems/registry.ts';
import { remoteConfigDir, projectsRoot } from '../projects.ts';
import { getConductorCompactWindow, getTaskToolsEnabled, getAutoBackground } from '../appSettings.ts';
import { CLAUDE_BACKEND_ID } from '../modelVersions.ts';
import { sessionTmpDir } from './sessionTmp.ts';

export function buildSpawnArgs(this: Instance, launchPrefix: string[]): string[] {
  const args = [
    ...launchPrefix,
    '-p',
    '--input-format=stream-json',
    '--output-format=stream-json',
    '--verbose',
    '--include-partial-messages',
    '--include-hook-events',
    // Moves per-machine sections (cwd, env, memory paths, git status) out
    // of the system prompt into the first user message, improving
    // cross-user prompt-cache reuse. Only takes effect with the default
    // system prompt — cc passes no --system-prompt, so this always
    // applies.
    '--exclude-dynamic-system-prompt-sections',
    // Required so a mid-session `set_permission_mode bypassPermissions`
    // control_request is accepted — without it the CLI rejects the
    // switch with "session was not launched with
    // --dangerously-skip-permissions" and the plan-approve flow can't
    // leave plan mode.
    '--allow-dangerously-skip-permissions',
    '--permission-mode', this.mode,
    // `effort` is always resolved to a concrete level by the manager's
    // _doCreate (resolveSpawnEffort never returns null); the field is
    // `string | null` only because the contract allows it.
    '--effort', this.effort as string,
    '--thinking', this.thinking,
    // Hooks and the rest of the injected settings: the full layout is
    // buildSettingsJSON (src/settings.ts).
    '--settings', buildSettingsJSON({
      hookCallbackUrl: this.hookCallbackUrl ?? undefined,
      redirect: this._redirect !== null,
      shell: this._redirectPlacement?.hostShell,
      conductor: isConductorInstance(this),
    }),
  ];
  // Route tool-permission prompts over the stream-json control channel as
  // `can_use_tool` control_requests. THIS is what un-strips the interactive
  // tools (ExitPlanMode / EnterPlanMode / AskUserQuestion) under CLI 2.1.x:
  // a headless `-p` session serves the coordinator/agent tool profile with
  // those tools removed UNLESS the client presents as a permission consumer.
  // Verified additive to --allow-dangerously-skip-permissions above (normal
  // tools stay auto-allowed; only the interactive tools reach can_use_tool,
  // which we answer in _handleStdoutLine). Kill-switch:
  // ORCH_DISABLE_STDIO_PERMISSIONS=1 reverts to the fail-closed behavior.
  if (process.env.ORCH_DISABLE_STDIO_PERMISSIONS !== '1') {
    args.push('--permission-prompt-tool', 'stdio');
  }
  // Auto-register the orchestrator's own MCP server so any spawned
  // session reaches the `mcp__code-conductor__*` tools its audience admits without a prior
  // `claude mcp add` step. Disabled when ORCH_DISABLE_MCP_AUTOREGISTER=1
  // is set on the orchestrator (the URL comes through as null).
  if (this.mcpServerUrl) {
    // The worker's own PUBLIC sessionId names it in the MCP URL path, so the
    // MCP server can identify it when it calls caller-dependent tools
    // (set_idle_timeout, renew_session, set_session_title, notify_conductor) and attribute the
    // ownership edge a turn_end wake is routed along. The public id names the
    // session for its whole life: a /clear, a renewal or a prune rotates only
    // the backing id, and a restart-resume pins the same public id again.
    // InstanceManager.liveCallerForPublicId resolves it per request.
    // `?format=text` because the CLI's consumer is the model: the text view.
    if (!this.sessionId) throw new Error('spawn: public sessionId not minted');
    const url = `${this.mcpServerUrl}/${encodeURIComponent(this.sessionId)}?format=text`;
    args.push('--mcp-config', buildMcpConfigJSON({ url }));
  }
  // Session-local Claude Code plugin roots (skills et al.): cc's built-in
  // root, then those contributed by enabled cc plugins. Repeatable flag, one
  // per validated root; lands on the claude side of a template's trailing `--`
  // separator (same args array as every other claude flag), so it's correct
  // for every backend. Empty only on a broken install (no built-in root).
  for (const dir of this.claudePluginDirs) args.push('--plugin-dir', dir);
  // Then the convention skill roots the last launch() generated — none when no
  // skill part is in force, leaving argv as it is without them.
  for (const dir of this._conventionPluginDirs) args.push('--plugin-dir', dir);
  return args;
}

export function buildSpawnEnvironment(this: Instance, backendEnvVars: Record<string, string>): NodeJS.ProcessEnv {
  // Each family runs at one fixed context window, pinned via the model id
  // itself (Sonnet carries the CLI-native `[1m]` suffix; Opus/Haiku are
  // bare — see canonicalizeModel in modelVersions.ts). Strip any ambient
  // CLAUDE_CODE_DISABLE_1M_CONTEXT so a user-level export can't silently
  // downgrade our 1M Opus/Sonnet sessions to 200k. Also strip any ambient
  // CLAUDE_CODE_AUTO_COMPACT_WINDOW / CLAUDE_CODE_MAX_CONTEXT_TOKENS
  // inherited from the conductor's own process env — only the blocks below
  // (the backend's own env, the substitution-backend native window, the
  // .conduct override) are allowed to set them, and they must run after this
  // strip so their values win.
  const spawnEnv = cliEnvBase(this._platform);
  // A REMOTE-BACKED WORKER GETS ITS REMOTE'S OWN CLI CONFIG DIRECTORY, so the
  // transcript directory the CLI derives from its cwd is scoped by a root
  // that already differs per machine. Two projects at `/root/app3` on two
  // boxes stop being one directory. A LOCAL session is given neither
  // variable: pinning CLAUDE_CONFIG_DIR even to its own default is NOT a
  // no-op — the CLI's global config resolver is
  // `join(CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json')`, so setting it
  // moves `~/.claude.json` to `<configDir>/.claude.json` and the session
  // loses its projects map, trust acceptances and onboarding state.
  //
  // CREDENTIALS COME THROUGH THE SECOND LEVER, not through the farm: the
  // EMPTY-STRING form resolves to `join(homedir(), '.claude')` — not to the
  // config dir — and, because the secure-storage service name is suffixed on
  // the variable's PRESENCE rather than its value, the empty form also keeps
  // the unsuffixed name an unpinned CLI uses. It is therefore correct only
  // while the host's real config dir is the default; the explicit path is
  // what the other branch needs, at the cost of a suffixed service name that
  // matters only to a host using OS secure storage.
  if (this.transcriptPlace.system !== LOCAL_SYSTEM_ID) {
    spawnEnv.CLAUDE_CONFIG_DIR = remoteConfigDir(this.transcriptPlace);
    spawnEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR =
      claudeConfigDir() === path.join(os.homedir(), '.claude') ? '' : claudeConfigDir();
    // THE CLI'S GIT-STATE WATCHER, switched to stat-on-read. On Linux it
    // otherwise arms a 1 s `fs.watchFile` on `.git/HEAD`, `config`,
    // `refs/remotes/origin/HEAD` and the branch ref. The union mounts with
    // zero attr/entry/negative timeouts (`MOUNT_OPTS`), so every tick of every
    // live worker re-resolves each ancestor on the remote — idle or not — and
    // the daemon's per-tgid STAT cache does not absorb a 1 s poll. Launch env
    // only: a project `.claude/settings.json` `env` is applied after the
    // watcher arms. The CLI parses the value as a boolean, so an operator's
    // `0` or empty value is a real off switch and is kept (as is a backend
    // pair, assigned below). It must stay out of `STRIPPED` (`cliEnv.ts`).
    // Read against Claude Code 2.1.337.
    if (spawnEnv.CLAUDE_CODE_CONFIG_WATCH_EVENTS === undefined) spawnEnv.CLAUDE_CODE_CONFIG_WATCH_EVENTS = '1';
  }
  // The backend's user-configured env pairs (Settings → Backends). Applied
  // BEFORE the cc-managed context vars below so those always win — they are
  // deliberately not exposed in the Backends UI.
  Object.assign(spawnEnv, backendEnvVars);
  // cc-managed, and set after the backend pairs so neither they nor a host
  // value win. Consumers (harness/pluginDir.mjs) append `.plugins/<name>`.
  // Remote workers get the same host value: their CLI runs on this machine,
  // and their redirected Bash runs on the remote without cc's env.
  spawnEnv.CC_PROJECTS_ROOT = path.resolve(projectsRoot());
  // Session identity for hooks / MCP servers in this session (docs/protocol/subprocess.md
  // → Session identity env). cc-managed like CC_PROJECTS_ROOT. The deletes back
  // up cliEnvBase's strip, so an outer session's value can never survive.
  if (this.sessionId) spawnEnv.CC_SESSION_ID = this.sessionId; else delete spawnEnv.CC_SESSION_ID;
  spawnEnv.CC_SESSION_KIND = sessionKindOf(this);
  if (this.conductorUrl) spawnEnv.CONDUCTOR_URL = this.conductorUrl; else delete spawnEnv.CONDUCTOR_URL;
  // No session gets CONDUCTOR_MCP_URL: its own MCP endpoint comes through
  // --mcp-config, and a worker chains cc calls through `run_code`
  // (docs/code-mode.md). The variable names a plugin backend's server, so an
  // outer cc's value is deleted and never leaks into a session.
  delete spawnEnv.CONDUCTOR_MCP_URL;
  // Settings → Models → Task tools. The CLI offers TaskCreate/Get/List/Update
  // only on its own model allowlist (Claude ≤4.x) unless this is truthy; the env
  // var is the opt-in with no permission side effects (`--tools`/`--allowedTools`
  // naming a task tool also opts in, but those restrict the tool set / add
  // allow-rules). Unset when off, so the launch is exactly what it was without
  // the setting.
  if (getTaskToolsEnabled()) spawnEnv.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
  // Settings → Models → MCP auto-background, WORKERS ONLY (never the
  // conductor). cc-managed on every launch: an inherited host value or a
  // backend pair is deleted first, so the setting alone decides. The CLI
  // ignores the threshold without the flag; with it, an MCP call (and an Agent
  // call with run_in_background:false) running past the threshold moves to the
  // background and the CLI starts its own turn when it completes. Measured
  // against Claude Code 2.1.316.
  delete spawnEnv.CLAUDE_AUTO_BACKGROUND_TASKS;
  delete spawnEnv.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS;
  const autoBackground = getAutoBackground();
  if (autoBackground.enabled && !isConductorInstance(this)) {
    spawnEnv.CLAUDE_AUTO_BACKGROUND_TASKS = '1';
    spawnEnv.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = String(autoBackground.thresholdMs);
  }
  // REDIRECTED SESSIONS ONLY: pin the CLI's per-uid tmp root to a cc-owned
  // per-session directory.
  //
  // A backgrounded Bash's tool result tells the worker, verbatim, to `Read`
  // the task file it names under that root — a path on THIS machine.
  //
  // WHY THE PIN: it gives that output ONE known host path, which the rest of
  // the redirect is declared against. `sessionTmpDir(id)` is a `localRoots`
  // `allow` in `_doCreateResolved`, so the union serves it from the
  // orchestrator's own filesystem (host tier) and the file-tool hook lets
  // `Read` name it — the worker's task output means the same thing to the CLI
  // and to cc. It is also the `sessionTmpDir` the redirect refuses a forwarded
  // Bash for naming, since Bash runs on the system where the path is not. The
  // per-uid default the CLI would otherwise use is in neither, and what the
  // union does with that unpinned path is not established here.
  //
  // Per session, and 0700, so one session's task output is not another's; the
  // CLI validates the override's ownership and mode.
  if (this._redirect) {
    const tmpRoot = sessionTmpDir(this.id);
    // Sync, because spawn() is: the same reason the debug-capture directory
    // beside it uses mkdirSync. chmod separately, because `mode` on mkdir is
    // masked by the process umask and the CLI checks the mode it finds.
    mkdirSync(tmpRoot, { recursive: true });
    chmodSync(tmpRoot, 0o700);
    spawnEnv.CLAUDE_CODE_TMPDIR = tmpRoot;
  }
  // SUBSTITUTION-backend sessions: honour the model's native context window so
  // the CLI auto-compacts at the real limit instead of its ~200k default.
  // AUTO_COMPACT_WINDOW alone is not enough: the CLI clamps it to
  // Math.min(modelWindow, AUTO_COMPACT_WINDOW), and its internal per-model
  // table defaults any unrecognized model (every non-Claude id) to a 200k
  // assumed window — silently capping our value back down. MAX_CONTEXT_TOKENS
  // overrides that assumed window directly for non-Claude models, so both
  // vars are set to the same raw token count. An unknown window (null) leaves
  // both unset (CLI default). These two are cc-MANAGED: implicit to every
  // substitution backend, never applied to plain `claude`.
  // Runs for both fresh spawns and every resume path (single spawn() method;
  // backend + model are recovered before this block).
  //
  // Reads the capacity resolved once at create() rather than re-resolving
  // here, so the number in the child's env is the same one summary(), the MCP
  // projection, and the ctx chip report. A mid-session registry deletion can
  // therefore cannot silently drop the env var on the next respawn.
  if (this.backend !== CLAUDE_BACKEND_ID && this.model && this.contextWindowTokens) {
    spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(this.contextWindowTokens);
    spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(this.contextWindowTokens);
  }
  // Apply the compact-window override ONLY to the Conduct orchestrator session
  // (project === '.conduct'). Do NOT gate on this.conducted — that flag marks
  // MCP-spawned *worker* agents that the orchestrator spawns, which is the
  // opposite of the orchestrator session itself. This only overwrites
  // AUTO_COMPACT_WINDOW, never MAX_CONTEXT_TOKENS, so when the conductor role
  // itself runs on a substitution backend and both blocks apply, the effective window is
  // min(MAX_CONTEXT_TOKENS, AUTO_COMPACT_WINDOW) — the knob wins only when
  // it's smaller than the native window; otherwise the native window still
  // binds, same as docs/protocol/subprocess.md's "remains the binding minimum".
  if (isConductorInstance(this)) {
    const cw = getConductorCompactWindow();
    if (cw.enabled) {
      spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(cw.value * 1000);
    }
  }
  return spawnEnv;
}
