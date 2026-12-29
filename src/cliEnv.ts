import type { Platform } from './platform/index.ts';

// THE BASE ENVIRONMENT EVERY `claude` SUBPROCESS cc STARTS FROM.
//
// cc spawns the CLI from three places — a session (src/instances.ts), the
// one-shot summariser (src/summarize.ts) and the shell-env probe
// (src/claudeShellEnv.ts) — and every one of them begins `{ ...process.env }`,
// copying the host environment wholesale (card 2026-0384). A variable the
// operator happens to have exported therefore reaches the CLI unless something
// removes it, and the three sites had three different ideas of which ones to
// remove.

// Host variables that must never reach a cc-spawned CLI.
//
// The three context ones: cc resolves a session's context window from its
// {backend, model}, so an ambient value would silently downgrade a 1M session
// to 200k. They are deleted BEFORE the per-session blocks, so what those set
// wins.
//
// `CLAUDE_CODE_PROJECT_DIR_NAME` matters outside sessions too, so its delete is
// UNCONDITIONAL: it renames the CLI's transcript directory outright, so a
// host-set value would land every session on this orchestrator — local and
// remote, plus the summariser's scratch run, which spawns in its own dir so its
// jsonl never surfaces as a project — in ONE directory. cc never sets it.
//
// The session identity trio: an outer cc session's identity (this cc running
// inside one) never reaches a CLI this cc spawns (docs/protocol/subprocess.md →
// Session identity env).
const STRIPPED = [
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
  'CC_SESSION_ID',
  'CC_SESSION_KIND',
  'CONDUCTOR_URL',
] as const;

export function cliEnvBase(platform: Platform): NodeJS.ProcessEnv {
  // The host's own variables go on top, so an explicit operator value wins.
  const env = { ...platform.cliEnv(), ...process.env };
  for (const k of STRIPPED) delete env[k];
  return env;
}
