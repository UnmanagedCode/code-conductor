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
    // Without this the CLI rejects a mid-session `set_permission_mode
    // bypassPermissions` control_request, and plan-approve cannot leave plan mode.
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
  // Sends permission prompts over stream-json as `can_use_tool`, answered in
  // _handleStdoutLine. Without a permission consumer, CLI 2.1.x strips
  // ExitPlanMode, EnterPlanMode and AskUserQuestion from a `-p` session. Verified
  // additive to --allow-dangerously-skip-permissions: normal tools stay
  // auto-allowed and rarely reach can_use_tool, where they are allowed.
  // ORCH_DISABLE_STDIO_PERMISSIONS=1 is the kill switch.
  if (process.env.ORCH_DISABLE_STDIO_PERMISSIONS !== '1') {
    args.push('--permission-prompt-tool', 'stdio');
  }
  // Auto-registers cc's own MCP server, so a session needs no `claude mcp add`.
  // `mcpServerUrl` is null when ORCH_DISABLE_MCP_AUTOREGISTER=1.
  if (this.mcpServerUrl) {
    // The PUBLIC sessionId in the URL path names the caller to the MCP server
    // (InstanceManager.liveCallerForPublicId), for caller-dependent tools and
    // wake ownership. It names the session for its whole life; the backing id
    // rotates. `?format=text` because the CLI's consumer is the model.
    if (!this.sessionId) throw new Error('spawn: public sessionId not minted');
    const url = `${this.mcpServerUrl}/${encodeURIComponent(this.sessionId)}?format=text`;
    args.push('--mcp-config', buildMcpConfigJSON({ url }));
  }
  // `--plugin-dir` roots: cc's built-in one first, then enabled cc plugins'. In
  // this args array they follow a template's trailing `--`, so every backend
  // gets them.
  for (const dir of this.claudePluginDirs) args.push('--plugin-dir', dir);
  // Then the convention skill roots the last launch() generated — none when no
  // skill part is in force, leaving argv as it is without them.
  for (const dir of this._conventionPluginDirs) args.push('--plugin-dir', dir);
  return args;
}

export function buildSpawnEnvironment(this: Instance, backendEnvVars: Record<string, string>): NodeJS.ProcessEnv {
  // Host values of the context variables are stripped here (`STRIPPED`,
  // src/cliEnv.ts).
  const spawnEnv = cliEnvBase(this._platform);
  // A REMOTE-BACKED WORKER GETS ITS REMOTE'S OWN CLI CONFIG DIRECTORY, so two
  // projects at one cwd on two machines do not share a transcript directory.
  // A LOCAL session is given neither variable: pinning CLAUDE_CONFIG_DIR even to
  // its own default is NOT a no-op. The CLI reads its global config from
  // `join(CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json')`, so the session would
  // lose its projects map, trust acceptances and onboarding state.
  //
  // CREDENTIALS come through CLAUDE_SECURESTORAGE_CONFIG_DIR. Its EMPTY-STRING
  // form resolves to `join(homedir(), '.claude')`, not to the config dir, and
  // keeps the unsuffixed secure-storage service name an unpinned CLI uses (the
  // suffix follows the variable's PRESENCE, not its value). So it is correct only
  // while the host's real config dir is the default. Otherwise the explicit path
  // is needed, at the cost of a suffixed name, which matters only to a host using
  // OS secure storage.
  if (this.transcriptPlace.system !== LOCAL_SYSTEM_ID) {
    spawnEnv.CLAUDE_CONFIG_DIR = remoteConfigDir(this.transcriptPlace);
    spawnEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR =
      claudeConfigDir() === path.join(os.homedir(), '.claude') ? '' : claudeConfigDir();
    // Switches the CLI's git-state watcher from a 1 s poll, costly through the
    // union mount, to stat-on-read. Set only when undefined: an operator's `0` or
    // empty value is a real off switch, so the name must stay out of `STRIPPED`
    // (src/cliEnv.ts). Launch env only: see docs/environment.md →
    // `CLAUDE_CODE_CONFIG_WATCH_EVENTS`. Read against Claude Code 2.1.337.
    if (spawnEnv.CLAUDE_CODE_CONFIG_WATCH_EVENTS === undefined) spawnEnv.CLAUDE_CODE_CONFIG_WATCH_EVENTS = '1';
  }
  // The backend's user-configured env pairs (Settings → Backends). Applied
  // BEFORE the cc-managed context vars below so those always win — they are
  // deliberately not exposed in the Backends UI.
  Object.assign(spawnEnv, backendEnvVars);
  // cc-managed: set after the backend pairs, so neither they nor a host value
  // win. Remote workers get the same host value (docs/environment.md).
  spawnEnv.CC_PROJECTS_ROOT = path.resolve(projectsRoot());
  // Session identity for hooks / MCP servers in this session (docs/protocol/subprocess.md
  // → Session identity env). cc-managed like CC_PROJECTS_ROOT. The deletes back
  // up cliEnvBase's strip, so an outer session's value can never survive.
  if (this.sessionId) spawnEnv.CC_SESSION_ID = this.sessionId; else delete spawnEnv.CC_SESSION_ID;
  spawnEnv.CC_SESSION_KIND = sessionKindOf(this);
  if (this.conductorUrl) spawnEnv.CONDUCTOR_URL = this.conductorUrl; else delete spawnEnv.CONDUCTOR_URL;
  // CONDUCTOR_MCP_URL is for plugin backends only. A session's MCP endpoint comes
  // through --mcp-config, so an outer cc's value is deleted.
  delete spawnEnv.CONDUCTOR_MCP_URL;
  // Settings → Models → Task tools. The CLI offers TaskCreate/Get/List/Update
  // only on its own model allowlist (Claude ≤4.x) unless this is truthy. Why not
  // `--tools`/`--allowedTools`: docs/protocol/subprocess.md → Task tools.
  if (getTaskToolsEnabled()) spawnEnv.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
  // Settings → Models → Background slow MCP calls, WORKERS ONLY. Both variables are
  // deleted on every launch, the conductor's too, so only the setting decides,
  // never a host value or a backend pair. When it is on, a slow MCP call (or
  // Agent call with run_in_background:false) moves to the background
  // (docs/protocol/subprocess.md → Auto-background).
  delete spawnEnv.CLAUDE_AUTO_BACKGROUND_TASKS;
  delete spawnEnv.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS;
  const autoBackground = getAutoBackground();
  if (autoBackground.enabled && !isConductorInstance(this)) {
    spawnEnv.CLAUDE_AUTO_BACKGROUND_TASKS = '1';
    spawnEnv.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = String(autoBackground.thresholdMs);
  }
  // REDIRECTED SESSIONS ONLY: pins the CLI's tmp root to a cc-owned per-session
  // directory, so a backgrounded Bash's task file, which the worker is told to
  // `Read`, is at one known host path (docs/components/systems.md →
  // `CLAUDE_CODE_TMPDIR`).
  if (this._redirect) {
    const tmpRoot = sessionTmpDir(this.id);
    // Sync, because spawn() is: the same reason the debug-capture directory
    // beside it uses mkdirSync. chmod separately, because `mode` on mkdir is
    // masked by the process umask and the CLI checks the mode it finds.
    mkdirSync(tmpRoot, { recursive: true });
    chmodSync(tmpRoot, 0o700);
    spawnEnv.CLAUDE_CODE_TMPDIR = tmpRoot;
  }
  // Substitution backends only: gives the CLI the model's native window. Both
  // variables are needed (docs/protocol/subprocess.md).
  //
  // Read `this.contextWindowTokens`, do not re-resolve here: it is the number
  // summary() reports, and a registry row deleted mid-session must not drop the
  // variables on the next respawn.
  if (this.backend !== CLAUDE_BACKEND_ID && this.model && this.contextWindowTokens) {
    spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(this.contextWindowTokens);
    spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(this.contextWindowTokens);
  }
  // The compact-window override is for the `.conduct` session only. Do NOT gate
  // on this.conducted: that flag marks MCP-spawned WORKERS. It overwrites only
  // AUTO_COMPACT_WINDOW, so on a substitution backend the smaller of that and
  // MAX_CONTEXT_TOKENS binds: the knob cannot raise the native window.
  if (isConductorInstance(this)) {
    const cw = getConductorCompactWindow();
    if (cw.enabled) {
      spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(cw.value * 1000);
    }
  }
  return spawnEnv;
}
