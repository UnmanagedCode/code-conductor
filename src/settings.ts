// Builds the inline `--settings` JSON the orchestrator passes to every
// claude subprocess. Hooks are registered only when `hookCallbackUrl` is
// provided. Which entries a session gets and what the callback answers:
// docs/protocol/subprocess.md. The worker-tools entry goes on every session
// because launch cannot know whether, or to which stage, the session will be
// bound.
//
// The interactive tools (AskUserQuestion / ExitPlanMode / EnterPlanMode) have no
// deny hook of their own here: Instance._handleStdoutLine denies their
// `can_use_tool` request with AWAITING_INPUT_MESSAGE. The worker-tools entry
// still matches them, and never denies a tool in WORKER_TOOLS_EXEMPT
// (src/playbooks.ts).

import { READ_NUDGE_MATCHER } from './conductorReadNudge.ts';
import { TOOL_RESULT_NUDGE_MATCHER } from './toolResultNudges.ts';
import { CC_MCP_SERVER_TIMEOUT_MS } from './codeMode/limits.ts';

// Message returned to the model when the orchestrator denies an interactive
// tool's `can_use_tool` request — tells it the request was delivered despite
// the is_error flag, and to end its turn and wait for the reply.
// Shared with the can_use_tool responder in instances.ts.
export const AWAITING_INPUT_MESSAGE =
  'Delivered — the user can see your request in the orchestrator UI now. '
  + 'The tool result is flagged as an error only because the reply arrives asynchronously; the tool worked. '
  + 'Do not repeat the call, do not answer or decide it yourself, and do not start other work. '
  + "End your turn now with no further tool calls and wait for the user's reply; it arrives as a new message.";

// Earlier wordings of AWAITING_INPUT_MESSAGE that appear in persisted
// transcripts. The parser tags a tool_result matching any of them, or the
// current message, exactly as it does the current one.
export const EARLIER_AWAITING_INPUT_MESSAGES: readonly string[] = [
  'Awaiting user input via the orchestrator UI — please stop and wait for the next user message.',
  'Delivered — the user can see your request in the orchestrator UI now. '
    + 'The tool result is flagged as an error only because the reply arrives asynchronously; the tool worked. '
    + 'Do not repeat the call, do not answer or decide it yourself, and do not start other work. '
    + 'End your turn now with no further tool calls unless another message arrives meanwhile — '
    + "handle that one as normal; the user's reply comes as a later message.",
  'Delivered — the user can see your request in the orchestrator UI now. '
    + 'The tool result is flagged as an error only because the reply arrives asynchronously; the tool worked. '
    + 'Do not repeat the call, do not answer or decide it yourself, and do not start other work. '
    + "End your turn now with no further tool calls; the user's reply comes as a later message.",
];

// The mutating tools. Every local session registers the PreToolUse http hook
// on these and the broker allows them; the redirect matchers below build on
// this list.
const MUTATING_TOOL_MATCHER = 'Edit|Write|NotebookEdit|Bash';

// A session on a REMOTE system also hooks `Glob`, `Grep` and `Read`. `Glob`
// and `Grep` are a second guard (see REDIRECT_DENIED_TOOLS).
//
// `Read` needs no fetch, as the union puts a served path's bytes there. It is
// hooked to REFUSE: a Read aimed at a path the union does not serve to this
// session must meet cc's refusal rather than an -ENOENT a model reads as "the
// file is absent" (`classifyForTool`, src/systems/fuse/tierTable.ts).
//
// Every FILE_TOOLS key (src/systems/toolRedirect.ts) belongs in this matcher.
const REDIRECT_PRE_TOOL_MATCHER = `${MUTATING_TOOL_MATCHER}|Glob|Grep|Read`;

// AND ITS CONSUMER IS `SessionRedirect.postToolUse`, which reports a reconcile
// that refused AFTER the tool already returned success — the push cc issues
// from the daemon's `flush` can fail, and `additionalContext` is the only
// channel that puts that in front of the worker in band rather than in a log.
//
// `Read` IS ABSENT FROM THIS ONE and present in the pre-tool matcher above,
// and the asymmetry is the point: a read-only open pushes nothing, so it has
// no reconcile to report.
const REDIRECT_POST_TOOL_MATCHER = MUTATING_TOOL_MATCHER;

// The search tools, which CANNOT be redirected. A PreToolUse hook rewrites
// input and has no channel to substitute a result, so cc cannot run the search
// on the system and hand back the answer. Nor can `Grep` be left to the union:
// a marked CLI's `Grep` spawns an unmarked `rg`, which the union routes as a
// stranger, so it would search the wrong side (UNREDIRECTABLE_TOOLS,
// src/systems/toolRedirect.ts).
//
// MEASURED (claude 2.1.250, cc's exact launch flags): a headless `-p` session
// does not carry Glob or Grep at all, and `ToolSearch` cannot surface them, so
// today this denial removes nothing. It is kept because the tool profile is
// undocumented and has already moved once. It is one of two independent guards:
// the redirection policy (src/systems/toolRedirect.ts) also denies both by
// name at the hook.
const REDIRECT_DENIED_TOOLS = ['Glob', 'Grep'];

// The worker-tools entry: every tool, and the query value the hook-callback
// route branches on.
export const WORKER_TOOLS_MATCHER = '*';
export const WORKER_TOOLS_POLICY = 'worker-tools';

// Per-hook timeout (seconds) for the http hooks. Generous because the redirect
// path needs the headroom: `SessionRedirect.postToolUse` awaits the daemon
// settle. A CLI-side hook timeout counts as a failed hook (below).
export const HOOK_HTTP_TIMEOUT_S = 660;

// A FAILED HOOK IS NON-BLOCKING TO THE CLI: it runs the tool with the original
// input, which for a redirected session means on cc's own machine. So the
// redirect's PreToolUse entry asks the CLI to block instead. An empty 2xx or
// `{}` is not a failure and still lets the call through, so the route must
// answer a redirected call with a decision.
//
// NEEDS Claude Code 2.1.295 or later: an older CLI ignores `onFailure`.
//
// The CLI prints the hook URL, fragment included, in the blocked call's error
// and does not send the fragment to the server, so the fragment is how the
// worker is told that nothing ran.
const REDIRECT_FAILED_FRAGMENT = 'redirect-failed-nothing-was-run';

// `redirect` marks a worker session whose project lives on another system
// (src/systems/toolRedirect.ts). It widens the hook surface rather than
// replacing it: its entries follow the ones every session has, which are
// unchanged by it. `conductor` appends the read-nudge entry AFTER the base one,
// for the same reason: a worker's settings do not depend on it. The worker-tools
// entry is appended after all of them, so every other entry keeps its index.
// `shell` is cc's own bash (`RedirectPlacement.hostShell`), used only with
// `redirect`.
export function buildSettingsJSON({ hookCallbackUrl, redirect = false, conductor = false, shell }: { hookCallbackUrl?: string; redirect?: boolean; conductor?: boolean; shell?: string } = {}): string {
  const httpHook = (url: string) => [{ type: 'http', url, timeout: HOOK_HTTP_TIMEOUT_S }];
  const preToolUse: unknown[] = [];
  // AUTO MODE IS OFF FOR EVERY SESSION cc spawns, unconditionally (no toggle):
  // cc drives each session's permission mode itself (`--permission-mode`, the
  // plan-approve flow). A session cannot turn it back on: `--settings` (flag
  // settings) outranks the user and project settings.json, and the CLI merges
  // this key restrictively with "disable" as its only valid value.
  // MEASURED (claude 2.1.330): top-level `disableAutoMode` is in the settings
  // schema and read by the CLI's auto-mode gate.
  const out: Record<string, unknown> = { hooks: { PreToolUse: preToolUse }, disableAutoMode: 'disable' };
  if (hookCallbackUrl) {
    preToolUse.push(redirect
      ? {
        matcher: REDIRECT_PRE_TOOL_MATCHER,
        hooks: httpHook(`${hookCallbackUrl}#${REDIRECT_FAILED_FRAGMENT}`).map(h => ({ ...h, onFailure: 'block' })),
      }
      : { matcher: MUTATING_TOOL_MATCHER, hooks: httpHook(hookCallbackUrl) });
    if (conductor) preToolUse.push({ matcher: READ_NUDGE_MATCHER, hooks: httpHook(hookCallbackUrl) });
    const workerToolsUrl = new URL(hookCallbackUrl);
    workerToolsUrl.searchParams.set('policy', WORKER_TOOLS_POLICY);
    preToolUse.push({ matcher: WORKER_TOOLS_MATCHER, hooks: httpHook(workerToolsUrl.toString()) });
    const postToolUse: unknown[] = [{ matcher: TOOL_RESULT_NUDGE_MATCHER, hooks: httpHook(hookCallbackUrl) }];
    if (redirect) postToolUse.push({ matcher: REDIRECT_POST_TOOL_MATCHER, hooks: httpHook(hookCallbackUrl) });
    (out.hooks as Record<string, unknown>).PostToolUse = postToolUse;
  }
  // Not `--disallowedTools`: that flag is variadic and swallows the following
  // prompt argument.
  if (redirect) out.permissions = { deny: REDIRECT_DENIED_TOOLS };
  // THE CLI'S DYNAMIC GIT INSTRUCTIONS stay off for a redirected session. The
  // CLI shells out to that git itself, unmarked and outside cc's
  // remote-forwarded Bash, and an unmarked caller never reaches the REMOTE tree:
  // it resolves in `VIEW_HOST` (src/systems/fuse/policy.h), where the `project`
  // pins are struck, so it gets the ORCHESTRATOR's own file where there is one
  // and `-ENOENT` where there is none. Guidance from either is worse than none,
  // and from the first it is about a DIFFERENT REPOSITORY. The cwd chain changes
  // only WHERE that spawn dies: at its first read of a remote file rather than
  // at its chdir.
  //
  // Chosen over CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: 2.1.250 reads that var as
  // `e !== undefined ? !e : settings.includeGitInstructions ?? true`, so "0"
  // disables while an EMPTY STRING re-enables.
  if (redirect) out.includeGitInstructions = false;
  // THE SHELL THE CLI STARTS THE BASH FORWARDER WITH. The CLI picks a shell from
  // the filesystem it sees, preferring a zsh, and then starts that path on THIS
  // machine — so without a choice made here a zsh only the system has fails
  // every Bash call. The worker's command never runs in this shell; it runs in
  // the system's.
  //
  // HERE AND NOT IN THE LAUNCH ENV: a settings file's `env` entry replaces the
  // launch value, and a project's own `.claude/settings.local.json` counts.
  // `--settings` outranks the user, project and local files.
  // MEASURED (claude 2.1.354) by arms C and D of
  // tests/fuse-worker-shell.real.test.mjs.
  if (redirect && shell) out.env = { CLAUDE_CODE_SHELL: shell };
  return JSON.stringify(out);
}

// Builds the inline `--mcp-config` JSON the orchestrator passes to every
// claude subprocess so the spawned session sees the orchestrator's own
// MCP server (mounted at POST /mcp) without a prior `claude mcp add`
// step. The server name must stay `code-conductor` — tool names are
// prefixed `mcp__code-conductor__*`, and changing the name would break any
// in-flight transcripts and tool-allowlist patterns.
export const CC_MCP_SERVER_NAME = 'code-conductor';
export function buildMcpConfigJSON({ url, name = CC_MCP_SERVER_NAME }: { url?: string; name?: string } = {}): string {
  return JSON.stringify({
    mcpServers: { [name]: { type: 'http', url, timeout: CC_MCP_SERVER_TIMEOUT_MS } },
  });
}
