import { spawn } from 'node:child_process';
import type { LaunchWrap } from './systems/fuse/wrap.ts';
import { hostPlatform, type Platform } from './platform/index.ts';

// The single seam through which an Instance launches its `claude` subprocess.
// `launch({command,args,cwd,env})` returns a ChildProcess-like handle:
//   .pid, .stdin (Writable), .stdout/.stderr (Readable), .kill(signal?),
//   and EventEmitter 'exit'(code,signal) / 'close'(code,signal) / 'error'(err).
// Instance.spawn() treats the return value as opaque, so the production path
// (RealClaudeLauncher) hands back a raw ChildProcess with zero behavior change,
// while tests inject an in-process implementation that runs the fake-claude
// scenario engine on the event loop (no OS process — see tests/inProcessLauncher.mjs).
export class RealClaudeLauncher {
  // THE PRODUCTION LAUNCHER SPAWNS AN OS PROCESS, which is what makes a mount
  // namespace possible at all. Read by Instance create to decide whether a
  // remote-backed session gets a union — see `inProcess` on LauncherLike.
  readonly inProcess = false;

  private readonly platform: Platform;
  constructor(platform: Platform = hostPlatform) { this.platform = platform; }

  // `wrap` is THE seam for launching the CLI somewhere other than this machine's
  // root filesystem, applied only here, immediately before spawn. The FUSE one
  // (`FuseSession.wrap`) also writes the bootstrap's two environment files, so
  // this seam is not side-effect-free. The in-process launcher tests inject runs
  // the CLI inside cc's own process, where there is no subprocess to wrap.
  //
  // The stdio triple is load-bearing and stays: spawn() builds readline over
  // proc.stdout/stderr and _sendRaw needs proc.stdin.writable. What that asks of
  // a wrapped chain is stated in src/systems/fuse/wrap.ts.
  launch({ command, args, cwd, env, wrap }: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; wrap?: LaunchWrap }): ReturnType<typeof spawn> {
    const s = wrap ? wrap({ command, args, cwd, env }) : { command, args, cwd, env };
    return spawn(s.command, s.args, { ...this.platform.spawnOptions('child'), cwd: s.cwd, env: s.env, stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

// Production default. Injected at the composition root (createServer) only when a
// caller overrides it; omitting the option keeps this real launcher.
export const defaultClaudeLauncher = new RealClaudeLauncher();

export interface ClaudeBin {
  command: string;
  prefixArgs: string[];
}

// Lives here (not instances.ts) so pure one-shot spawners — health.ts's boot
// probe, summarize.ts's summary generation, claudeShellEnv.ts's bundle-gen —
// can depend on just the launch-resolution primitives without pulling in the
// whole Instance/InstanceManager module.
export function resolveClaudeBin(platform: Platform): ClaudeBin {
  // CLAUDE_BIN may be "node /path/to/script.mjs" so callers can swap in the
  // fake CLI used by tests; split on whitespace.
  //
  // EMPTY DEFAULTS LIKE UNSET, and that is not a nicety: `docker/compose.yaml`
  // ships `CLAUDE_BIN: ${CLAUDE_BIN:-}`, which renders literally as `""`, so a
  // `??` defaulting only on `undefined` never fired on stock docker — every
  // spawn and the boot probe got `command: ''` and an ENOENT with nothing named
  // in it. `|| 'claude'` AFTER the trim so whitespace-only defaults too.
  const raw = (process.env.CLAUDE_BIN ?? '').trim() || 'claude';
  const parts = platform.splitCommand(raw);
  return { command: parts[0], prefixArgs: parts.slice(1) };
}

export interface BackendLaunch {
  command: string;
  prefixArgs: string[];
  env: Record<string, string>;
}

// THE substitution point. Given a resolved claude binary and a backend record
// (see appSettings.getBackends), returns the {command, prefixArgs, env} to spawn
// as a drop-in for `claude`; the caller then appends the SAME claude args
// (including --model) for every backend. An empty template means the resolved
// claude binary itself. The built-in `ollama` template's flags are explained in
// docs/models.md → The managed backends.
//
// `env` is the backend's user-configured pairs. Callers apply it BEFORE any
// cc-managed variable so cc-managed always wins. `{model}` is substituted into
// env VALUES (never keys) as well as into the template.
export function resolveBackendLaunch(
  backend: { id?: unknown; template?: unknown; env?: unknown } | null | undefined,
  model: string | null | undefined,
  claudeBin: ClaudeBin,
  platform: Platform,
): BackendLaunch {
  const template = typeof backend?.template === 'string' ? backend.template.trim() : '';
  const env = backendEnv(backend, model || null);
  if (!template) {
    return { command: claudeBin.command, prefixArgs: claudeBin.prefixArgs, env };
  }
  // Invariant: a substitution launch always has a concrete model — never emit
  // `--model undefined`, and never let a model-less session through on the grounds
  // that this particular template happens not to interpolate one (the model still
  // rides in the forwarded claude args and drives the context-window env). Every
  // caller (Instance.spawn(), generateSummary, generateBundle) is expected to have
  // resolved a real model before reaching here; this is the shared, single place
  // that guarantees it, mirroring _doCreate's create-time guard.
  if (!model) {
    throw new Error(`backend '${backend?.id ?? '?'}' requires a model; none resolved — rebind the tier or resume with an explicit model`);
  }
  // Substitute inside each token (not only whole tokens) so `--model={model}`
  // works as well as `--model {model}`.
  const tokens = platform.splitCommand(template).map(t => t.replaceAll('{model}', model));
  return { command: tokens[0], prefixArgs: tokens.slice(1), env };
}

// A backend's env pairs as a plain object, later keys winning. Returns {} for a
// backend with no env, so callers can spread it unconditionally. When `model`
// is given, `{model}` is substituted into each VALUE (keys are never templated)
// — the same `{model}` → tag replacement the template gets, applied here so
// resolveBackendLaunch stays the single substitution point.
export function backendEnv(backend: { env?: unknown } | null | undefined, model: string | null = null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of Array.isArray(backend?.env) ? backend.env : []) {
    if (e && typeof e === 'object') {
      const rec = e as { key?: unknown; value?: unknown };
      if (typeof rec.key === 'string' && rec.key) {
        const v = String(rec.value ?? '');
        out[rec.key] = model ? v.replaceAll('{model}', model) : v;
      }
    }
  }
  return out;
}
