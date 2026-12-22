import path from 'node:path';
import { getShellEnvBundlePath, bundleShellKind } from '../../claudeShellEnv.ts';
import { orchStoreRoot } from '../../projects.ts';
import { resolveProjectCwd } from '../../worktrees.ts';
import { LOCAL_SYSTEM_ID, isSystemRefusal, systemById } from '../../systems/registry.ts';
import { enumerateAllRemotes, enumerateSystemRemotes } from '../../systems/remoteEnumeration.ts';
import { withinPosix } from '../../systems/mirror.ts';
import { transferFile } from '../../systems/transfer.ts';
import type { ExecResult, ExecSpec, System } from '../../systems/system.ts';
import { textPayload, textResult, dualResult, type DualResult, utf8Prefix } from '../../toolContent.ts';
import { TEXT_LIMITS } from '../limits.ts';
import { renderRemoteEnumeration } from '../readRenderers.ts';
import { httpError } from '../../httpError.ts';
import { shQuote } from '../../../shared/basics.ts';
import type { McpCtx } from '../handlers.ts';

// ---- project_bash / system_bash ----

const BASH_DEFAULT_TIMEOUT_MS = 120_000; // matches the built-in Bash tool's default
const BASH_MAX_TIMEOUT_MS = 600_000;     // matches the built-in Bash tool's documented max

export function clampBashTimeoutMs(timeout: unknown): number {
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) return BASH_DEFAULT_TIMEOUT_MS;
  return Math.min(timeout, BASH_MAX_TIMEOUT_MS);
}

async function claudeShellSpec(command: string): Promise<ExecSpec> {
  const bundlePath = await getShellEnvBundlePath();
  // Quoted: orchStoreRoot() derives from the user-configurable PROJECTS_ROOT.
  const wrapped = `source ${shQuote(bundlePath)} >/dev/null 2>&1; ${command}`;
  return bundleShellKind(bundlePath) === 'zsh'
    ? { argv: ['zsh', '--no-rcs', '-c', wrapped] }
    : { argv: ['bash', '--noprofile', '--norc', '-c', wrapped] };
}

// The post-exec half of project_bash / system_bash: the spawn-error payload, the
// truncation marker, and the metadata block. `place` is the identity fields the
// calling tool names its target by — {project, worktree, cwd} or
// {system, remoteId, cwd} — and is spread FIRST so the block an LLM reads as
// text leads with what the command ran against. Everything after it is
// placement-generic.
function bashPayload(place: Record<string, string | null>, r: ExecResult, outputCap: number): DualResult {
  if (r.spawnError) {
    const meta = { ...place, exitCode: null, durationMs: r.durationMs, error: true };
    const spawnError = r.spawnError;
    return dualResult({ ...meta, output: spawnError }, () => textPayload(meta, spawnError));
  }
  // headCapBytes admits the whole chunk that crosses it, so the retained output
  // can overshoot the cap by up to one chunk — cut it back here, where the
  // result budget is owed.
  const capped = utf8Prefix(r.output, outputCap);
  const truncated = r.truncated || capped.length < r.output.length;
  const output = truncated ? capped + '\n… [truncated at the output cap]' : r.output;
  const meta: Record<string, unknown> = {
    ...place,
    exitCode: r.timedOut ? null : r.code,
    durationMs: r.durationMs,
  };
  if (truncated) meta.truncated = true;
  if (r.timedOut) meta.timedOut = true;
  // The command was killed on a system whose provider cannot signal a process
  // GROUP, so only the direct child was reached. Surfaced because the caller's
  // next move depends on it: the tree it just timed out may still be holding a
  // lock, a port or the CPU, and nothing else will ever say so.
  if (r.descendantsMaySurvive) meta.descendantsMaySurvive = true;
  // Not a cap: the command exited while a background process still held its
  // output open, so what that process wrote afterwards was not read (on POSIX
  // the runner also stops the process unless it detached from the command's
  // group; on Windows it is left running).
  if (r.outputMayBeIncomplete) meta.outputMayBeIncomplete = true;
  const body = (r.outputMayBeIncomplete
    ? `${output.trimEnd()}\n… [output may be incomplete: a background process held the output open after the command exited, so output it wrote later is missing]`
    : output.trimEnd());
  return dualResult({ ...meta, output: body }, () => textPayload(meta, body));
}

// Run a shell command inside a project/worktree cwd. Read-only inspection only
// (see project_bash's description in mcp/tools.ts). `description` is a
// display-layer field, rendered by the frontend (web/src/conversation/format.ts)
// and never read here.
export async function bashProject({ project, worktree, command, timeout }: {
  project: string; worktree?: string; command: string; timeout?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('project_bash requires a non-empty command string');
  }
  const timeoutMs = clampBashTimeoutMs(timeout);
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(project, worktree);
  // Responses report the CANONICAL name, never the caller's spelling — see
  // docs/protocol/mcp.md → Input params.
  const wtName = worktreeMeta?.worktreeName ?? null;

  // Local-only BY CONSTRUCTION rather than by refusal: the bundle
  // is a file on cc's own machine reconstructing the shims of the `claude`
  // binary installed there, so sourcing it on another system would source a path
  // that is not there (or, worse, someone else's file at the same path). On a
  // non-local system the command runs in a plain login shell instead — which is
  // where that system's own toolchain lives, so there is nothing to reconstruct.
  const spec: ExecSpec = system.id === LOCAL_SYSTEM_ID
    ? await claudeShellSpec(command)
    : { shell: command };

  // `stdin: 'ignore'` is load-bearing:
  // an interactive command would otherwise hang until the timeout. The HEAD cap
  // keeps draining both streams to completion — truncate what is *shown*, let
  // the command run — matching the built-in Bash tool's semantics.
  const r = await system.exec(spec, {
    cwd, timeoutMs, stdin: 'ignore', headCapBytes: limits.bashOutput,
  });

  return bashPayload({ project, worktree: wtName, cwd }, r, limits.bashOutput);
}

// Which remoteIds registered Systems are configured for. The same caller as
// `GET /api/systems/:id/remotes`; every per-System outcome is a block in the
// text, so nothing here throws for a System that could not be enumerated.
export async function enumerateRemotes({ system }: { system?: string }) {
  const entries = system ? [await enumerateSystemRemotes(system)] : await enumerateAllRemotes();
  return dualResult({ remotes: entries }, () => textResult(renderRemoteEnumeration(entries)));
}

// The (system, remoteId) addressing system_bash and system_transfer share,
// normalised as in set_project_remote. systemById owns every named refusal.
async function addressedSystem(system: string, remoteId: string | null | undefined, subject: string)
  : Promise<{ sys: System; target: string | null }> {
  const target = remoteId === '' || remoteId === undefined ? null : remoteId;
  return { sys: await systemById(system, target, subject), target };
}

// Run a shell command on a registered system addressed DIRECTLY — no project in
// play. `systemById` is the same resolution a project on that system goes
// through, so its named refusals are identical; what differs is that the subject
// is the system itself rather than a project on it. Read-only inspection and
// the display-only `description` are as for bashProject.
export async function bashSystem({ system, remoteId, command, cwd, timeout }: {
  system: string; remoteId?: string | null; command: string; cwd?: string | null; timeout?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof system !== 'string' || !system.trim()) {
    throw new Error('system_bash requires a system id');
  }
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('system_bash requires a non-empty command string');
  }
  // `local` is cc's own machine, where the caller already has its own Bash tool
  // and this tool's whole reason — reaching a box nothing is placed on — does
  // not apply. systemById RETURNS the local handle for it rather than refusing,
  // so the refusal has to be here: without it a caller who meant a remote id and
  // mistyped it would silently run the command on cc's host and be told it
  // succeeded.
  if (system === LOCAL_SYSTEM_ID) {
    throw httpError(400,
      `system_bash does not serve system '${LOCAL_SYSTEM_ID}' — that is cc's own machine; `
      + 'use your own Bash tool for it',
      { code: 'SYSTEM_IS_LOCAL' });
  }
  const runCwd = cwd ?? '/';
  // NOT requireAbsolute: that helper's contract is that a relative path is cc's
  // OWN bug (src/systems/system.ts), and this one is a caller's bad argument. It
  // is checked HERE, before systemById, so a bad cwd is refused without first
  // launching a provider process — and so the refusal is reachable in a test
  // with no live system. System.exec's own requireAbsolute stays the backstop.
  if (!path.isAbsolute(runCwd)) {
    throw httpError(400,
      `system_bash: cwd must be an absolute path on the system, got ${JSON.stringify(runCwd)}`,
      { code: 'CWD_NOT_ABSOLUTE' });
  }
  const { sys, target } = await addressedSystem(system, remoteId, `system_bash on system '${system}'`);
  // A plain login shell, never claudeShellSpec: the shell-env bundle is a file
  // on cc's own machine, and this tool never runs there. Same `stdin:'ignore'`
  // and HEAD cap as project_bash, for the same two reasons documented there.
  const r = await sys.exec({ shell: command }, {
    cwd: runCwd,
    timeoutMs: clampBashTimeoutMs(timeout),
    stdin: 'ignore',
    headCapBytes: limits.bashOutput,
  });
  return bashPayload({ system, remoteId: target, cwd: runCwd }, r, limits.bashOutput);
}

// ---- system_transfer ----

type TransferSide = 'from' | 'to';
type EndpointArg = { system: string; remoteId: string | null; path: string };

const ENDPOINT_KEYS = new Set(['system', 'remoteId', 'path']);

// The endpoint's shape, or the reason it is not one. The schema is shallow
// (validateArgs checks no nested properties), so the shape is checked here.
// The path is used VERBATIM — no lexical normalisation, because the far side's
// kernel resolves `..` after a symlink differently from path.normalize and the
// OS's answer is the true one.
function endpointDefect(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'must be an object {system, remoteId?, path}';
  const o = v as Record<string, unknown>;
  const unknown = Object.keys(o).filter(k => !ENDPOINT_KEYS.has(k));
  if (unknown.length) return `unknown key(s) ${unknown.map(k => JSON.stringify(k)).join(', ')} — allowed: system, remoteId, path`;
  if (typeof o.system !== 'string' || !o.system.trim()) return '`system` must be a non-empty registry id';
  if (o.remoteId !== undefined && o.remoteId !== null && typeof o.remoteId !== 'string') return '`remoteId` must be a string or null';
  if (typeof o.path !== 'string') return '`path` must be a string';
  if (!path.posix.isAbsolute(o.path)) return `\`path\` must be absolute on that system, got ${JSON.stringify(o.path)}`;
  if (o.path.endsWith('/')) return `\`path\` must name a file, not end in '/', got ${JSON.stringify(o.path)}`;
  if (o.path.includes('\0')) return '`path` must not contain a NUL';
  return null;
}

// Copy ONE regular file from one System to another — `local` accepted on either
// side — or move it with `move:true`. The ordering and every engine refusal live
// in transferFile (src/systems/transfer.ts); this adds validation, addressing
// and the store guard, and returns every expected failure as a soft refusal
// carrying the `side` it is about.
export async function systemTransfer({ from, to, overwrite = false, move = false }: {
  from: unknown; to: unknown; overwrite?: boolean; move?: boolean;
}) {
  const sides: [TransferSide, unknown][] = [['from', from], ['to', to]];
  for (const [side, v] of sides) {
    const defect = endpointDefect(v);
    if (defect) return { ok: false, code: 'ENDPOINT_INVALID', side, reason: `system_transfer: \`${side}\` ${defect}` };
  }
  const ends = { from: from as EndpointArg, to: to as EndpointArg };
  for (const [side, e] of Object.entries(ends) as [TransferSide, EndpointArg][]) {
    // placementOf pins `local` to remoteId null, so ignoring one here would run
    // against cc's host when the caller meant a remote.
    if (e.system === LOCAL_SYSTEM_ID && e.remoteId !== undefined && e.remoteId !== null && e.remoteId !== '') {
      return {
        ok: false, code: 'SYSTEM_NO_REMOTES', side,
        reason: `system_transfer: \`${side}\` names remote '${e.remoteId}' on system '${LOCAL_SYSTEM_ID}', `
          + 'which is cc\'s own machine and serves no named targets',
      };
    }
  }
  // An ACCIDENT guard, not a sandbox: cc writes its store under its own locks
  // and caches, so bytes written — or a file removed — behind its back are lost
  // or corrupt state. Lexical, so an alias through a symlink gets past it.
  // Copying out of the store is allowed.
  const store = orchStoreRoot();
  const guarded: [TransferSide, EndpointArg][] = move ? [['from', ends.from], ['to', ends.to]] : [['to', ends.to]];
  for (const [side, e] of guarded) {
    if (e.system === LOCAL_SYSTEM_ID && withinPosix(e.path, store) !== null) {
      return {
        ok: false, code: 'PATH_IN_CC_STORE', side,
        reason: `system_transfer: \`${side}\` '${e.path}' is inside cc's own store (${store}); `
          + (side === 'to' ? 'cc does not write into it' : 'a file may be copied out of it, not moved'),
      };
    }
  }
  const resolved: Partial<Record<TransferSide, { sys: System; target: string | null }>> = {};
  for (const [side, e] of Object.entries(ends) as [TransferSide, EndpointArg][]) {
    try {
      resolved[side] = await addressedSystem(e.system, e.remoteId, `system_transfer ${side} on system '${e.system}'`);
    } catch (err) {
      if (!isSystemRefusal(err)) throw err;
      return { ok: false, code: err.code, side, reason: err.message };
    }
  }
  const src = resolved.from as { sys: System; target: string | null };
  const dst = resolved.to as { sys: System; target: string | null };
  const r = await transferFile({ sys: src.sys, path: ends.from.path }, { sys: dst.sys, path: ends.to.path }, { move, overwrite });
  if (!r.ok) return r;
  return {
    from: { system: ends.from.system, remoteId: src.target, path: ends.from.path },
    to: { system: ends.to.system, remoteId: dst.target, path: ends.to.path },
    bytes: r.bytes,
    mode: r.mode,
    moved: r.moved,
  };
}
