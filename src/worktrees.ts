// Git worktree operations for isolated agent runs. A worktree's directory is
// derived by `worktreePathFor`. All orchestrator-owned metadata for it
// (worktree.json, attachments/, debug/) lives in the central store under
// `<projectsRoot>/.code-conductor/projects/<project>/worktrees/<key>/`
// — the worktree dir itself stays clean. The store key, the `worktreeName` and
// the directory basename are ONE string.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { httpError } from './httpError.ts';
import {
  getProject, projectStoreDir, worktreeStoreDir, worktreesStoreRoot, localWorktreesRoot, writeFileAtomic,
} from './projects.ts';
import { withLock } from './storeLock.ts';
import { markProjectsChanged } from './projectsChanged.ts';
import { LOCAL_SYSTEM_ID, isSystemRefusal, localSystem, projectPlacement, resolveSystem } from './systems/registry.ts';
import { recordWorktreeLanding, worktreeLandingRecorded, forgetWorktreeLanding } from './worktreeLandings.ts';
import { getSystem } from './appSettings.ts';
import {
  transcriptCollisionReason, transcriptCwdCollision,
} from './systems/transcriptKey.ts';
import { classifySpawnError, type FsErrorCode } from './systems/protocol.ts';
import type { ExecResult, System, SystemStat } from './systems/system.ts';
import { createKeyedQueue } from './keyedQueue.ts';
import { REBASE_PROMPT_LEAD } from '../shared/injectedTurns.ts';
import { errCode } from '../shared/basics.ts';
import { hookFailed } from '../shared/worktreeHook.ts';
import type { WorktreeHookResult, WorktreeMeta, MergeStatus, UpstreamStatus } from '../shared/wireRows.ts';

const WORKTREE_META_FILENAME = 'worktree.json';

// THE TARGET IS DELIBERATELY ABSENT. A worktree re-derives its (system,
// remoteId, path) from its parent project on every operation; a stored copy
// could go stale.
//
// Re-derivation is safe because no writer of the project record
// (`writeProjectRecord`, src/projectRegistry.ts) can change where a registered
// worktree's checkout is DERIVED (`worktreePathFor`) while the registration
// exists: each either leaves that derivation alone or refuses while
// registeredWorktreeNames is non-empty. The project's own path may still move
// when the derivation does not depend on it (a local checkout's root is cc's
// own), and the recorded `parentPath` is repaired afterwards. A hand-edited
// `project.json` bypasses this.
//
// THE STORED FIELDS BELOW ARE NOT DECORATIVE. `worktreePath` and `parentPath`
// are read back as stored, the latter driving removal and the whole merge
// lifecycle. Not every reader does so: some derive the cwd through
// `worktreePathFor` and never see a changed `worktreePath` (for one, see
// `registeredPlaces`, src/systems/transcriptKey.ts). `baseWorktree` is matched
// LITERALLY in `listDependentWorktrees`, where a reference that matches nothing
// yields an EMPTY dependents list rather than an error, so a stale one silently
// stops a guard firing.
export type { WorktreeMeta } from '../shared/wireRows.ts';

function baseStoreDir(project: string, worktreeName: string | null): string {
  return worktreeName
    ? worktreeStoreDir(project, worktreeName)
    : projectStoreDir(project);
}

export function attachmentsDir(project: string, worktreeName: string | null): string {
  return path.join(baseStoreDir(project, worktreeName), 'attachments');
}

export function debugBaseDir(project: string, worktreeName: string | null): string {
  return path.join(baseStoreDir(project, worktreeName), 'debug');
}

function metaPath(project: string, worktreeName: string): string {
  return path.join(worktreeStoreDir(project, worktreeName), WORKTREE_META_FILENAME);
}

// Collision avoidance only has to hold across a handful of worktrees per project.
function shortId(): string {
  return randomBytes(3).toString('hex');
}

// Max slug length. Long enough for a readable feature name, short enough to
// keep the key, branch and directory name manageable.
const SLUG_MAX_LEN = 40;

// A feature branch is read in `git log` for weeks, so a hash is the wrong id
// for one. The result always matches /^[a-z0-9][a-z0-9-]*$/, which is both a
// valid git ref component and a safe directory suffix — so the callers below
// need no further escaping. '' means the name has no usable characters.
function slugifyWorktreeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LEN)
    .replace(/-+$/, '');
}

function worktreeBranchName(id: string): string {
  return `code-conductor/${id}`;
}

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

// In this file, run git through `runGit`: it adds the output fence and the
// refusals that keep "git never answered" from reading as git's answer. Git is
// DERIVED from the `exec` primitive: it is not a system operation of its own, so
// a provider never implements it.
//
// `-C <cwd>` is kept alongside the exec cwd: it anchors git to the repo even
// if a provider normalises the working directory, and it makes the argv
// self-describing in a protocol trace.
//
// OUTPUT IS FENCED, NOT CAPPED. Every caller parses git's output WHOLE, so a
// cap that clipped it would hand back a short parse that reads as the truth.
// Past GIT_OUTPUT_LIMIT_BYTES the command is killed and the call FAILS with a
// non-zero code, which callers already handle, and with whatever arrived first
// still in `stdout`. The fence is not optional: cc is a single process hosting
// every worker session, and git output is unbounded in the ordinary case.
export const GIT_OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;

// A SPAWN ERROR IS NOT A GIT RESULT. Returned as `code: 1` with the transport
// diagnostic in `stderr`, it reads exactly like git having RUN and said no, so
// "the command never ran" becomes a fact about a repository: an invented
// worktree absence, or a safety check whose FAILURE reads as PASS.
//
// So it THROWS, tagged as a system refusal so that the structured vocabularies
// (merge, sync, adopt, the listings) can convert it to their own named entry. A
// marker on the result would not do: callers already treat a non-zero code as
// git's answer, so an unaudited one has to be LOUD.
//
// This covers the local system too. The exception is a command-level spawn error
// the classification attributes to this command (neither `EUNKNOWN` nor one of
// the cwd-silent codes below), which returns with the diagnostic in `stderr`
// (see the `spawnError` branch).
//
// A NAMED SPAWN CODE THAT SAYS NOTHING ABOUT WHETHER THE CWD EXISTS. A code
// belongs here when it is the kernel refusing to resolve the path rather than
// evidence of absence; ENOENT and ENOTDIR are evidence, and stay out. EACCES
// fits the wording and is left out on purpose: a spawn EACCES is ambiguous (a
// locked cwd parent, or a non-executable git binary), and the non-executable-git
// route depends on its being returned.
const SPAWN_CODES_SILENT_ON_CWD: ReadonlySet<FsErrorCode> = new Set(['ENAMETOOLONG', 'ELOOP']);

// Why a command's result is no answer from the far side, or null when it is
// one: the refusal to throw when it timed out, or never ran for a reason that is
// not about the command itself. `what` names the command in the message. A
// command-level spawn error is null here — `spawnError` is still set on it.
export function noAnswerRefusal(system: System, cwd: string, what: string, r: ExecResult): Error | null {
  // A COMMAND WHOSE ANSWER NEVER ARRIVED IS THE SAME EPISTEMIC STATE AS ONE
  // THAT NEVER RAN, so it takes the same route out (see the spawn-error
  // reasoning above). Read as git answering, the `{code:124, stdout:''}` of a
  // provider deadline would make `isGitRepo` claim "not a git repo" about a box
  // cc never got an answer from.
  // 504, and its own code: the repair is fix the provider, not fix the path.
  if (r.timedOut) {
    return httpError(504, `${what} did not answer on system '${system.id}' in ${cwd} `
      + 'before the operation deadline', { code: 'GIT_TIMED_OUT', systemRefusal: true });
  }
  if (r.spawnError) {
    // NOT every spawn failure is a transport failure: a missing cwd or a
    // non-executable git is a real, local, actionable fact about THIS command,
    // and calling it unreachability sends the reader to the wrong machine.
    //
    // WHICH it is comes from `transportFailure`, set by the wire layer that
    // knows its own code paths, NEVER from the message text: a transport
    // failure's message embeds the dying provider's stderr tail, so a provider
    // that dies of (or merely logs) an errno would be taken for the far side
    // answering about a command.
    //
    // The command-level branch is an answer deliberately: `runGit` returns it as
    // a result whose `stderr` names the cause, and a non-zero code reads as
    // UNKNOWN at every guard rather than as "passed". `local` does not set
    // `transportFailure`, but an unclassifiable spawn error (`EUNKNOWN`) or a
    // code in SPAWN_CODES_SILENT_ON_CWD throws on `local` as well
    // (docs/components/systems.md).
    const spawnCode = classifySpawnError(r.spawnError);
    if (!r.transportFailure && spawnCode !== 'EUNKNOWN' && !SPAWN_CODES_SILENT_ON_CWD.has(spawnCode)) {
      return null;
    }
    return httpError(502, `${what} could not be run on system '${system.id}' in ${cwd}: ${r.spawnError}`,
      { code: 'GIT_DID_NOT_RUN', systemRefusal: true });
  }
  return null;
}

// GIT'S OWNERSHIP REFUSAL IS NOT GIT'S ANSWER. When the uid git runs as does
// not own the repository, git refuses EVERY command in it with exit 128, the
// exit a genuine non-repo gets.
//
// The discriminator is git's own hint line, `git config --global --add
// safe.directory <path>`, printed verbatim in every locale and every git version
// that has the check, so no `LC_ALL=C` is needed. The 128 gate keeps a hook
// merely printing that text on a non-fatal exit from matching. The captured path
// is git's (the work tree's toplevel), the one the fix needs, and may differ
// from `cwd`.
//
// Tagged a system refusal, so every path that degrades "could not measure"
// handles it; the CODE lets the listings name it rather than call the system
// unreachable. cc only reports it; it never sets `safe.directory`.
export function ownershipRefusal(system: System, r: { code: number; stderr: string }): Error | null {
  if (r.code === 128) {
    const hint = /^\s*git config --global --add safe\.directory (.+?)\s*$/m.exec(r.stderr);
    if (hint) {
      const safeDir = hint[1];
      return httpError(403, `git on system '${system.id}' refused the repository at '${safeDir}': detected `
        + 'dubious ownership — it is owned by a different user than the one cc runs git as. To trust it, '
        + `run as that user on that system: git config --global --add safe.directory ${safeDir}`,
      { code: GIT_DUBIOUS_OWNERSHIP, systemRefusal: true });
    }
  }
  return null;
}

export async function runGit(system: System, cwd: string, args: string[]): Promise<GitResult> {
  const r = await system.exec({ argv: ['git', '-C', cwd, ...args] }, { cwd, maxBufferBytes: GIT_OUTPUT_LIMIT_BYTES });
  // THE SUBCOMMAND, NOT `args[0]`: the diff argv builders (src/gitDiff.ts) lead with
  // `--literal-pathspecs` and `-c core.quotePath=false`, so `args[0]` renders
  // "git -c did not answer" / "git -c could not be run" and names nothing a
  // reader can act on. First non-option that is not `-c`'s value.
  const sub = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? '';
  const refusal = noAnswerRefusal(system, cwd, `git ${sub}`, r);
  if (refusal) throw refusal;
  if (r.spawnError) return { stdout: r.stdout, stderr: r.stderr || r.spawnError, code: r.code };
  const unowned = ownershipRefusal(system, r);
  if (unowned) throw unowned;
  return { stdout: r.stdout, stderr: r.stderr, code: r.code };
}

export const GIT_DUBIOUS_OWNERSHIP = 'GIT_DUBIOUS_OWNERSHIP';

export function isGitOwnershipRefusal(e: unknown): boolean {
  return isSystemRefusal(e) && e.code === GIT_DUBIOUS_OWNERSHIP;
}

export async function isGitRepo(system: System, projectPath: string): Promise<boolean> {
  const r = await runGit(system, projectPath, ['rev-parse', '--git-dir']);
  return r.code === 0;
}

// True when `projectPath`'s HEAD points at a branch with no commits yet.
// CALL ONLY WHEN isGitRepo() IS ALREADY TRUE: outside a repo `rev-parse` also
// exits non-zero, which would read as "unborn" rather than "no repo".
export async function hasUnbornHead(system: System, projectPath: string): Promise<boolean> {
  const r = await runGit(system, projectPath, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return r.code !== 0;
}

export async function worktreeDirtyLines(system: System, worktreePath: string): Promise<{ ok: boolean; lines: string[] }> {
  const dirty = await runGit(system, worktreePath, ['status', '--porcelain']);
  if (dirty.code !== 0) return { ok: false, lines: [] };
  const lines = (dirty.stdout || '').split('\n').filter(l => l.trim().length > 0);
  return { ok: true, lines };
}

// Look up the parent repo's current branch + commit. A detached HEAD reports
// `branch: null`; createWorktree refuses it, and the merge path needs a named
// branch.
export async function getHeadBranchAndSha(system: System, projectPath: string): Promise<{ branch: string | null; sha: string }> {
  const head = await runGit(system, projectPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = head.code === 0 ? head.stdout.trim() || null : null;
  const sha = await runGit(system, projectPath, ['rev-parse', 'HEAD']);
  if (sha.code !== 0) {
    // `rev-parse HEAD` fails for more than one reason, and two of this
    // function's callers hand it a path nothing has repo-validated: the
    // `baseWorktree` branch of createWorktree (a path read straight out of a
    // store record, which readMeta's own comment says can be stale) and
    // mergeWorktreeIntoParent's `meta.parentPath`. A directory removed
    // out-of-band or a corrupt repo lands here too, so PROVE the unborn case
    // before naming it — an unborn HEAD is a symbolic ref whose target branch
    // has no commits, which neither of those other failures satisfies.
    const ref = await runGit(system, projectPath, ['symbolic-ref', '--quiet', 'HEAD']);
    const unborn = ref.code === 0
      && (await runGit(system, projectPath, ['show-ref', '--verify', '--quiet', ref.stdout.trim()])).code !== 0;
    if (unborn) {
      throw httpError(400, `${projectPath} has no commits yet — a worktree branches off HEAD, so make a first commit there first`);
    }
    // Anything else keeps git's own stderr, which is the only thing that names
    // the actual cause (a missing dir, a corrupt object store).
    throw httpError(400, `unable to resolve HEAD in ${projectPath}: ${sha.stderr.trim()}`);
  }
  return { branch, sha: sha.stdout.trim() };
}

// Atomic, because readMeta reads a torn file as `null` — and a null record is a
// worktree that vanishes from every listing, so its merge and delete 404.
async function writeMeta(project: string, worktreeName: string, meta: WorktreeMeta): Promise<void> {
  await writeFileAtomic(metaPath(project, worktreeName), JSON.stringify(meta, null, 2) + '\n');
  markProjectsChanged(project);
}

// THE read-modify-write of an existing record: re-read under the record's
// store lock, so two writers (a lock toggle, a project-move repair) cannot
// each write back a copy that predates the other's change. A record that is
// gone 404s rather than being recreated from `fn`'s idea of it.
async function updateMeta(
  project: string, worktreeName: string, fn: (meta: WorktreeMeta) => WorktreeMeta,
): Promise<WorktreeMeta> {
  const file = metaPath(project, worktreeName);
  try {
    return await withLock(file, async () => {
      const meta = await readMeta(project, worktreeName);
      if (!meta) {
        // The dir withLock just made for its lockfile is not a registration,
        // so it is not offered as a valid name in the same breath as "not found".
        const names = (await registeredWorktreeNames(project)).filter(n => n !== worktreeName);
        throw httpError(404, unknownWorktreeMessage(project, worktreeName, names));
      }
      const next = fn(meta);
      await writeMeta(project, worktreeName, next);
      return next;
    });
  } finally {
    // withLock creates the store dir to hold its lockfile BEFORE it acquires,
    // so every exit — a missing record, a failed acquire, a throw from `fn` —
    // can leave behind a dir that holds no record, and an empty dir is still a
    // registration to registeredWorktreeNames. Decided on the record itself,
    // not on how the call ended; rmdir also refuses a dir that is not empty,
    // so a dir still holding anything (another caller's lockfile, attachments)
    // is never removed.
    if (!(await fileExists(file))) await fs.rmdir(path.dirname(file)).catch(() => {});
  }
}

async function readMeta(project: string, worktreeName: string): Promise<WorktreeMeta | null> {
  let text: string;
  try { text = await fs.readFile(metaPath(project, worktreeName), 'utf8'); }
  catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
  try {
    const obj: unknown = JSON.parse(text);
    return typeof obj === 'object' && obj !== null ? obj as WorktreeMeta : null;
  } catch { return null; }
}
// Store-only read (no `git worktree list` verification) — for scans that
// must stay cheap across many projects (plugin manifest discovery). A stale
// entry's worktreePath simply won't resolve for the caller.
export { readMeta as readWorktreeMeta };

// Cap on hook output kept in memory — tail of this many bytes is retained.
// Chatty scripts (npm ci, etc.) can emit MBs; keep only the tail so the
// result field stays network-friendly.
const HOOK_OUTPUT_CAP = 16 * 1024;

async function fileExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; }
  catch { return false; }
}

export type WorktreeHookEvent = 'create' | 'merge' | 'delete';

// Each event has its own kill-switch and timeout variable, so turning off a
// slow build-on-merge never turns off the worktree setup workers depend on. The delete hook has NO kill switch: it
// guards the main checkout's data, so the only way past a failing one is to fix
// or remove the script.
const WORKTREE_HOOKS: Record<WorktreeHookEvent, { script: string; disableVar: string | null; timeoutVar: string }> = {
  create: {
    script: 'post-worktree-create.sh',
    disableVar: 'ORCH_DISABLE_POST_WORKTREE_HOOK',
    timeoutVar: 'ORCH_POST_WORKTREE_TIMEOUT_MS',
  },
  merge: {
    script: 'post-worktree-merge.sh',
    disableVar: 'ORCH_DISABLE_POST_WORKTREE_MERGE_HOOK',
    timeoutVar: 'ORCH_POST_WORKTREE_MERGE_TIMEOUT_MS',
  },
  delete: {
    script: 'pre-worktree-delete.sh',
    disableVar: null,
    timeoutVar: 'ORCH_PRE_WORKTREE_DELETE_TIMEOUT_MS',
  },
};
const WORKTREE_HOOK_TIMEOUT_MS = 120_000;

// The in-tree hook is read from the project's own system; the store is cc's own
// disk, keyed by project name, whatever system the project is on.
// A `stat` FAULT on the in-tree path THROWS: "could not ask" is not "no hook",
// and reading it as absent would silently skip the delete hook's guard.
export async function findWorktreeHook(
  system: System,
  event: WorktreeHookEvent,
  { parentPath, parentProject }: { parentPath: string; parentProject: string },
): Promise<{ path: string; source: 'in-tree' | 'store' } | null> {
  const script = WORKTREE_HOOKS[event].script;
  const inTree = path.join(parentPath, '.code-conductor', script);
  if ((await system.stat(inTree)) !== null) return { path: inTree, source: 'in-tree' };
  const inStore = path.join(projectStoreDir(parentProject), script);
  if (await fileExists(inStore)) return { path: inStore, source: 'store' };
  return null;
}

// Run a worktree lifecycle hook with the cwd its caller passes: the new worktree
// on create, the merge target on merge, the worktree being deleted on delete.
// An in-tree script (`<parentPath>/.code-conductor/<script>`, read from the
// parent checkout at run time — need not be committed) wins over the store one
// (`<projectStoreDir>/<script>`, out of the tracked tree); see findWorktreeHook.
// Every hook gets the `CC_*` vars built from `meta`; `vars` appends the
// event's own. Always resolves when `system.exec` does — `source` records which
// location ran. Exported so a test can drive it with a fake `System`.
export async function runWorktreeHook(
  system: System,
  event: WorktreeHookEvent,
  meta: WorktreeMeta,
  { cwd, vars = {} }: { cwd: string; vars?: Record<string, string> },
): Promise<WorktreeHookResult> {
  const hook = WORKTREE_HOOKS[event];
  if (hook.disableVar !== null && process.env[hook.disableVar] === '1') {
    return { ran: false, skipped: 'disabled' };
  }

  // A lookup that FAULTED is reported as an errored hook on every event, never
  // as "none" — see findWorktreeHook.
  let found: Awaited<ReturnType<typeof findWorktreeHook>>;
  try {
    found = await findWorktreeHook(system, event, { parentPath: meta.parentPath, parentProject: meta.parentProject });
  } catch (e) {
    return { ran: false, error: true, output: `could not look up ${hook.script}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const scriptPath = found?.path ?? null;
  const source = found?.source ?? null;
  if (!scriptPath) return { ran: false };

  // A STORE-SOURCED HOOK IS LOCAL-ONLY. The script is a path in cc's own store:
  // the project's system would find nothing there (exit 127, looking like a
  // broken hook) or run whatever file sits at that path on the system. Shipping
  // the body across would need a cc-owned place to put a file on the system, and
  // there is none (a worker reads the project's tree through the union at its
  // real path). Reported rather than silently skipped. An IN-TREE hook is
  // unaffected.
  if (source === 'store' && system.id !== LOCAL_SYSTEM_ID) {
    return { ran: false, source, skipped: 'STORE_HOOK_LOCAL_ONLY' };
  }

  // NO CHMOD. The script runs as `bash <script>`, so its exec bit is never
  // read, and setting it on a tracked in-tree hook is a mode change git
  // reports: the target reads dirty, and the next merge into it is refused
  // PARENT_DIRTY.

  const timeoutMs = Number(process.env[hook.timeoutVar]) || WORKTREE_HOOK_TIMEOUT_MS;
  // THE `CC_*` VARS RIDE IN ARGV, through `env(1)` — the same idiom the derived
  // operations use for `LC_ALL=C`. That ADDS them to the environment of the
  // machine the hook runs on rather than replacing it, which is the whole point:
  // a hook is a build step, so it needs that machine's PATH and toolchain. They
  // are argv entries, not shell words, so a value containing a space or an `=`
  // crosses intact.
  const hookArgv = [
    'env',
    `CC_WORKTREE_PATH=${meta.worktreePath}`,
    `CC_PROJECT_NAME=${meta.parentProject}`,
    `CC_BRANCH=${meta.branch}`,
    `CC_BASE_BRANCH=${meta.baseBranch}`,
    `CC_PARENT_PATH=${meta.parentPath}`,
    ...Object.entries(vars).map(([k, v]) => `${k}=${v}`),
    'bash', scriptPath,
  ];

  // A timeout kills bash's whole process group where the system can
  // (`descendantsMaySurvive` reports where it could not) — a hook running
  // `npm ci` would otherwise leave grandchildren orphaned. This hook keeps its
  // OWN result shaping rather than the shared one: it reports `timedOut` as a
  // flag with a null exitCode instead of the runner's 124 convention.
  const r = await system.exec({ argv: hookArgv }, {
    cwd, timeoutMs, cap: HOOK_OUTPUT_CAP,
  });

  if (r.spawnError) {
    // REPORTS ONLY — deliberately does not classify, and must stay that way.
    // `ran: true` is load-bearing: hookResultLabel reads it as "failed to
    // start (<duration>)" rather than a bare "failed", and the merge success
    // toast names a post-merge hook only when `ran || skipped`, so collapsing
    // this into "did not run" would drop that line rather than fix anything.
    // It invents no fact about the tree either; the message is quoted, not
    // interpreted.
    return { ran: true, source, exitCode: null, durationMs: r.durationMs, output: r.spawnError, error: true };
  }

  let output = r.output;
  if (r.truncated) {
    const nl = output.indexOf('\n');
    output = '… [truncated]\n' + (nl >= 0 ? output.slice(nl + 1) : output);
  }

  const result: WorktreeHookResult = {
    ran: true,
    source,
    exitCode: r.timedOut ? null : r.code,
    durationMs: r.durationMs,
    output: output.trimEnd(),
  };
  if (r.truncated) result.truncated = true;
  if (r.timedOut) result.timedOut = true;
  if (r.descendantsMaySurvive) result.descendantsMaySurvive = true;
  return result;
}

// Merge hooks run one at a time per project: two merges landing at once would
// otherwise run two builds against overlapping trees.
const mergeHookQueue = createKeyedQueue();

// Extra merge-hook vars for a target, from the running server: set by
// server.ts start() to bootCommitHookVars (src/bootCommit.ts), unset otherwise.
let mergeHookVars: ((targetPath: string) => Record<string, string>) | null = null;
export function setMergeHookVarsProvider(fn: ((targetPath: string) => Record<string, string>) | null): void {
  mergeHookVars = fn;
}

// The merge event's hook, run after a merge has landed. Queued per parent
// project, so the script is resolved at run time and an in-tree copy is read
// from the target AFTER the merge. The timeout bounds the hook's own run, not
// the wait in the queue: N merges queued behind each other can block up to N
// times the timeout.
//
// NEVER THROWS. Past this point the merge has landed, and a throw would reach
// mergeWorktreeIntoParent's catch — SYSTEM_UNREACHABLE with mayHaveCompleted,
// or a 500 — for a merge that definitely completed. `system.exec` itself never
// rejects, so what this catches is a stat, a store-path or a programming
// error, reported as an errored hook.
async function runMergeHook(system: System, meta: WorktreeMeta, preSha: string, postSha: string): Promise<WorktreeHookResult> {
  try {
    return await mergeHookQueue(meta.parentProject, () => runWorktreeHook(system, 'merge', meta, {
      cwd: meta.parentPath,
      vars: {
        CC_PRE_MERGE_SHA: preSha,
        CC_POST_MERGE_SHA: postSha,
        // Only a target on THIS machine: the node running cc, and what the
        // server says about its own checkout. Read when the hook's turn comes.
        ...(system.id === LOCAL_SYSTEM_ID ? { CC_SERVER_NODE: process.execPath, ...mergeHookVars?.(meta.parentPath) } : {}),
      },
    }));
  } catch (e) {
    return { ran: false, error: true, output: e instanceof Error ? e.message : String(e) };
  }
}

// The pre-delete stat of a worktree's checkout. A FAULT is a system refusal in
// runGit's vocabulary — 504 when the answer never arrived, 502 otherwise, with
// `systemRefusal` — under a code naming this step, so a delete against a system
// that does not answer fails the way its git steps would, not as a bare 500.
async function statCheckout(system: System, meta: WorktreeMeta): Promise<SystemStat | null> {
  try { return await system.stat(meta.worktreePath); }
  catch (e) {
    const timedOut = errCode(e) === 'ETIMEDOUT';
    throw httpError(
      timedOut ? 504 : 502,
      `could not check worktree '${meta.worktreeName}'s checkout ${meta.worktreePath} on system '${system.id}' `
      + `before its pre-delete hook${timedOut ? ': the system did not answer before the operation deadline' : `: ${e instanceof Error ? e.message : String(e)}`}`
      + ` — nothing was deleted`,
      { code: timedOut ? 'PRE_DELETE_STAT_TIMED_OUT' : 'PRE_DELETE_STAT_FAILED', systemRefusal: true },
    );
  }
}

// The delete event's hook, run before cc removes a worktree's directory — so a
// project can detach links (a Windows junction is followed by the delete) that
// point into its main checkout. Called only once every refusal has passed.
//
// A FAILING HOOK REFUSES THE DELETE, 409 PRE_DELETE_HOOK_FAILED, with nothing
// touched; `force` does not override it, because the hook protects ANOTHER
// checkout, not this worktree's own work. A checkout that is already gone has
// nothing to detach: the hook is skipped (`NO_CHECKOUT`) rather than spawned in
// a missing cwd, which would leave the worktree undeletable. "Could not ask" is
// not "absent": see statCheckout.
export async function requirePreDeleteHook(system: System, meta: WorktreeMeta): Promise<WorktreeHookResult> {
  const st = await statCheckout(system, meta);
  if (st === null) return { ran: false, skipped: 'NO_CHECKOUT' };
  // SOMETHING IS THERE, BUT NOT A CHECKOUT: not "already gone", and nothing cc
  // created, so the delete refuses rather than remove it or skip the hook.
  if (st.kind !== 'dir') {
    throw httpError(
      409,
      `worktree '${meta.worktreeName}' was not deleted: its checkout path ${meta.worktreePath} on system `
      + `'${system.id}' is a ${st.kind === 'other' ? 'special file' : st.kind}, not a directory, so its pre-delete `
      + `hook cannot run there. Inspect it, remove it by hand, and retry.`,
      { code: 'CHECKOUT_NOT_A_DIRECTORY' },
    );
  }
  const r = await runWorktreeHook(system, 'delete', meta, { cwd: meta.worktreePath });
  if (!hookFailed(r)) return r;
  const status = r.skipped === 'STORE_HOOK_LOCAL_ONLY'
    ? `is a store hook, which cannot run on system '${system.id}'`
    : r.timedOut ? 'timed out'
    : !r.ran ? `could not be looked up (${r.output ?? 'unknown error'})`
    : r.error ? `could not start (${r.output ?? 'unknown error'})`
    : `exited ${r.exitCode}`;
  const script = WORKTREE_HOOKS.delete.script;
  const where = r.source === 'store'
    ? `${path.join(projectStoreDir(meta.parentProject), script)} (cc's project store)`
    : path.join(meta.parentPath, '.code-conductor', script);
  throw httpError(
    409,
    `worktree '${meta.worktreeName}' was not deleted: its pre-delete hook ${status}. `
    + `force does not skip this hook — fix or remove ${where}, where cc reads it at delete time, and retry.`,
    { code: 'PRE_DELETE_HOOK_FAILED', preWorktreeDelete: r },
  );
}

interface CreateWorktreeResult extends WorktreeMeta {
  postWorktreeCreate: WorktreeHookResult;
}

interface CreateWorktreeOptions {
  // worktreeName of another worktree of the same project to base this one on
  // ("a feature branch"): this worktree syncs against, and merges into, that
  // worktree instead of the project root.
  baseWorktree?: string;
  name?: string;
  lock?: boolean;
}

// Create a fresh worktree off the base's current HEAD — the project root by
// default, or another worktree when `baseWorktree` names one.
export async function createWorktree(
  projectName: string,
  { baseWorktree, name, lock }: CreateWorktreeOptions = {},
): Promise<CreateWorktreeResult> {
  const proj = await getProject(projectName);
  const system = proj.system;
  if (!(await isGitRepo(system, proj.path))) {
    throw httpError(400, `project '${projectName}' is not a git repository`);
  }
  // Resolve the base: either the project root or another worktree. A base
  // worktree is resolved through the store records, never by assembling a path —
  // getProject validates only the name charset and that the directory exists, so
  // it would happily resolve a worktree dir name.
  let basePath = proj.path;
  let baseLabel = `project '${projectName}'`;
  let baseWorktreeName: string | undefined;
  if (baseWorktree !== undefined) {
    const base = await requireWorktree(projectName, baseWorktree, 'base worktree');
    // Chains nest to any depth, with no cycle check: `baseWorktree` is written
    // only by the meta literal below, at creation, naming a record that already
    // exists, so the graph is a DAG. A re-parenting API would end that. For how
    // depth meets the dependents guards, see listDependentWorktrees.
    basePath = base.worktreePath;
    baseWorktreeName = base.worktreeName;
    baseLabel = `worktree '${baseWorktree}'`;
  }
  const head = await getHeadBranchAndSha(system, basePath);
  if (!head.branch) {
    // git worktree add can work off a detached HEAD, but tracking down
    // "what was the base" later is messy. Refuse cleanly instead.
    throw httpError(400, `${baseLabel} is on a detached HEAD; check out a branch before creating a worktree`);
  }

  // That one-string identity is what makes listWorktrees' `path.basename`
  // live-prune correct.
  let id: string;
  if (name !== undefined) {
    id = slugifyWorktreeName(name);
    if (!id) {
      throw httpError(400, `worktree name '${name}' has no usable characters — use letters or digits`);
    }
  } else {
    id = shortId();
  }
  const worktreePath = worktreePathFor({ name: projectName, path: proj.path, system: system.id }, id);
  const branch = worktreeBranchName(id);

  // THE TRANSCRIPT DIRECTORY THIS WORKTREE WOULD LAND IN, checked before any
  // git state is touched: a project registered at this checkout's path can
  // already hold it.
  //
  // THE MACHINE COORDINATE COMES OFF THE HANDLE. A transcript directory is
  // keyed on (system, remoteId, cwd), so a candidate missing the target would
  // be compared against the provider's DEFAULT target. The handle is the
  // project's own, so `system.remoteId` IS the record's target.
  const candidate = {
    project: projectName, worktree: id, system: system.id,
    remoteId: system.remoteId, cwd: worktreePath,
  };
  const keyHit = await transcriptCwdCollision(candidate);
  if (keyHit) {
    throw httpError(
      409,
      transcriptCollisionReason(`worktree '${id}' of project '${projectName}'`, candidate, keyHit),
      { code: 'TRANSCRIPT_DIR_COLLISION' },
    );
  }

  // A random short id realistically never collides, but a slug does ('auth'
  // twice). This pre-check buys a clean 409 instead of a 500 from git, NOT
  // cleanup: on a branch collision git fails before creating the directory.
  //
  // The branch ref is the only thing worth checking: dir name and branch derive
  // from the same slug and a registered worktree always still has its branch, so
  // a directory collision implies this one. It also catches a leftover branch
  // with no worktree (`removeWorktree`'s best-effort branch delete can leave
  // one), which a directory check cannot see.
  const existingBranch = await runGit(system, proj.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (existingBranch.code === 0) {
    throw httpError(
      409,
      `branch '${branch}' already exists in project '${projectName}' — ` +
        `either that worktree is still registered, or it was deleted and left the branch behind. ` +
        `Pick another name, or delete the branch.`,
    );
  }

  // Branch off the captured SHA, so later activity on the base branch cannot
  // drift our base.
  const add = await runGit(system, proj.path, ['worktree', 'add', worktreePath, '-b', branch, head.sha]);
  if (add.code !== 0) {
    throw httpError(500, `git worktree add failed: ${add.stderr.trim() || add.stdout.trim()}`);
  }

  const meta: WorktreeMeta = {
    parentProject: projectName,
    parentPath: basePath,
    worktreeName: id,
    worktreePath,
    branch,
    baseBranch: head.branch,
    baseSha: head.sha,
    // Written only when set, so a root-based record keeps its existing shape.
    // Canonical, never the caller's spelling: this is the foreign key
    // listDependentWorktrees matches on.
    ...(baseWorktreeName !== undefined ? { baseWorktree: baseWorktreeName } : {}),
    createdAt: new Date().toISOString(),
    // Last, where setWorktreeLock's spread-then-set puts it, so a record locked at
    // creation is byte-identical to the same record locked by hand.
    ...(lock === true ? { locked: true as const } : {}),
  };
  await writeMeta(projectName, id, meta);
  // The post-worktree-create hook runs AFTER the worktree dir + branch +
  // metadata are written, BEFORE the instance subprocess is created — so a slow
  // hook never interferes with the 5 s control-request timeout. Non-fatal: a
  // failure is reported in the result and does not roll back the worktree.
  const postWorktreeCreate = await runWorktreeHook(system, 'create', meta, { cwd: meta.worktreePath });
  return { ...meta, postWorktreeCreate };
}

// List the worktrees registered for a project: STORE-DERIVED, with git only as a
// FILTER that prunes a worktree removed outside cc. When git cannot answer, no
// filter is applied and every registration lists. Never gate the enumeration on
// `isGitRepo`: a project on a down system would show no worktrees, and the
// delete dialog would offer to unregister zero of them.
export async function listWorktrees(projectName: string): Promise<WorktreeMeta[]> {
  let live: Set<string> | null = null;
  try {
    const proj = await getProject(projectName);
    if (await isGitRepo(proj.system, proj.path)) {
      const r = await runGit(proj.system, proj.path, ['worktree', 'list', '--porcelain']);
      if (r.code === 0) live = liveWorktreeNames(r.stdout);
    }
  } catch (e) {
    // Only a system refusal degrades to "no filter". Anything else is a real
    // fault and must not be swallowed into a silently unfiltered listing.
    if (!isSystemRefusal(e)) throw e;
  }

  const all = await registeredWorktrees(projectName);
  return live ? all.filter(w => live.has(w.worktreeName)) : all;
}

// The worktree names a `git worktree list --porcelain` answer holds.
export function liveWorktreeNames(porcelain: string): Set<string> {
  return new Set(
    porcelain.split('\n')
      .filter(l => l.startsWith('worktree '))
      .map(l => path.basename(l.slice('worktree '.length))),
  );
}

// Every worktree REGISTRATION of a project, oldest first: a read of cc's own
// store that reaches no system and filters by nothing git reports.
export async function registeredWorktrees(projectName: string): Promise<WorktreeMeta[]> {
  const out: WorktreeMeta[] = [];
  for (const key of await registeredWorktreeNames(projectName)) {
    const meta = await readMeta(projectName, key).catch(() => null);
    if (meta && meta.parentProject === projectName) out.push(meta);
  }
  out.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  return out;
}

// WHERE A WORKTREE'S DIRECTORY GOES, in one place: `createWorktree` and the
// transcript-collision guard derive it with this same call, so the guard cannot
// disagree with the thing it guards.
//
// Only the ROOT varies. Locally it is cc's own `.worktrees` wherever the
// project's tree lives, because the user's parent directory is not cc's to
// scatter checkouts in. cc owns no area on another machine, so there the default
// is beside the project's tree.
export function worktreePathFor(
  proj: { name: string; path: string; system: string }, key: string,
): string {
  if (proj.system === LOCAL_SYSTEM_ID) {
    return path.join(localWorktreesRoot(), proj.name, key);
  }
  const configured = getSystem(proj.system)?.worktreesDir;
  const base = configured ?? path.posix.join(path.posix.dirname(proj.path), '.worktrees');
  return path.posix.join(base, proj.name, key);
}

// The worktree names REGISTERED under this project, read from cc's own store
// and nothing else.
//
// Different from listWorktrees in the way that matters to a GUARD: it neither
// reaches the system nor filters by what git currently reports, so no caller,
// and no system being down, can change its answer. A registration is what makes
// a worktree re-derive its target from the parent project — so a registration
// is what has to be gone before that target may move.
export async function registeredWorktreeNames(projectName: string): Promise<string[]> {
  try {
    return (await fs.readdir(worktreesStoreRoot(projectName), { withFileTypes: true }))
      .filter(e => e.isDirectory()).map(e => e.name).sort();
  } catch { return []; }
}

export async function getWorktree(projectName: string, worktreeName: string): Promise<WorktreeMeta | null> {
  const all = await listWorktrees(projectName);
  return all.find(w => w.worktreeName === worktreeName) ?? null;
}

// The unknown-worktree refusal text, in one place: it lists what IS valid —
// the project's worktrees by exact name — since the match stays exact and a
// near-miss (a slug, a branch) is the usual cause.
export function unknownWorktreeMessage(
  projectName: string, worktreeName: string, names: string[], what = 'worktree',
): string {
  return `${what} '${worktreeName}' not found under project '${projectName}' — `
    + (names.length ? `its worktrees, by exact name: ${names.join(', ')}` : `project '${projectName}' has no worktrees`);
}

// getWorktree, or a 404 naming the project's worktrees — both from ONE
// listWorktrees read, so the list cannot disagree with the miss.
export async function requireWorktree(
  projectName: string, worktreeName: string, what?: string,
): Promise<WorktreeMeta> {
  const all = await listWorktrees(projectName);
  const hit = all.find(w => w.worktreeName === worktreeName);
  if (hit) return hit;
  throw httpError(404, unknownWorktreeMessage(projectName, worktreeName, all.map(w => w.worktreeName), what),
    { code: 'WORKTREE_UNKNOWN' });
}

// THE ONE project-or-worktree resolver: every `project_*` MCP tool, the REST
// diff surface and the REST commits family resolve their cwd here, which makes
// it the single place they pick up the System that cwd lives on — a worktree is
// on the same system as its parent project by construction, and for a project
// on a system the worktree's tree is the ONLY thing that can name it (nothing
// under cc's projects root carries that name).
export async function resolveProjectCwd(projectName: string, worktreeName?: string | null): Promise<{ cwd: string; worktreeMeta: WorktreeMeta | null; projectPath: string; system: System }> {
  const proj = await getProject(projectName);
  if (worktreeName) {
    // 404, not a bare Error: on REST this is an addressing miss like any other
    // unknown name, and MCP reads `.message` either way.
    const wt = await requireWorktree(projectName, worktreeName);
    return { cwd: wt.worktreePath, worktreeMeta: wt, projectPath: proj.path, system: proj.system };
  }
  return { cwd: proj.path, worktreeMeta: null, projectPath: proj.path, system: proj.system };
}

// A PROJECT'S TREE MOVED; ITS WORKTREES DID NOT. Both directions of the
// back-reference between them are absolute paths into the OLD location, and
// both break silently:
//   - each checkout's `.git` file holds `gitdir: <old main>/.git/worktrees/<id>`
//     and the repo's own `worktrees/<id>/gitdir` points back at the checkout, so
//     `git -C <worktree> status` dies while `git worktree list` still lists it;
//   - `worktree.json`'s `parentPath` names the old main checkout, which is what
//     removal, the whole merge lifecycle and merge status all run git in.
// `git worktree repair` fixes the first pair from the new main checkout — the
// checkouts live in cc's own `.worktrees/` and have not moved — and the second
// is a local store write. BEST-EFFORT: the relocation itself already stands,
// and a new path that is a different repository (or no repository) is a state
// the user chose, so this warns rather than undoing it.
//
// Only a ROOT-based row's `parentPath` is rewritten: a derived worktree's names
// its BASE's checkout, which did not move.
export async function repairWorktreesAfterProjectMove(projectName: string): Promise<void> {
  const keys = await registeredWorktreeNames(projectName);
  if (keys.length === 0) return;
  const proj = await getProject(projectName);
  const metas: WorktreeMeta[] = [];
  for (const key of keys) {
    const meta = await readMeta(projectName, key).catch(() => null);
    if (meta) metas.push(meta);
  }
  const paths = metas.map(m => m.worktreePath).filter((p): p is string => typeof p === 'string' && p !== '');
  if (paths.length > 0) {
    try {
      const r = await runGit(proj.system, proj.path, ['worktree', 'repair', ...paths]);
      if (r.code !== 0) {
        console.warn(`repairWorktreesAfterProjectMove: git could not repair '${projectName}' worktree `
          + `back-references from ${proj.path}: ${r.stderr.trim() || r.stdout.trim()}`);
      }
    } catch (e) {
      console.warn(`repairWorktreesAfterProjectMove: git could not be run in ${proj.path}: `
        + `${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const meta of metas) {
    if (meta.baseWorktree !== undefined) continue;
    if (meta.parentPath === proj.path) continue;
    // Through updateMeta, so a lock toggled since the read above survives.
    await updateMeta(projectName, meta.worktreeName, m => ({ ...m, parentPath: proj.path }));
  }
}

// Set or clear the user's lock (see WorktreeMeta.locked). Browser-only by
// construction: src/routes/worktrees.ts is its one importer and no MCP handler reaches it,
// so no agent can unlock a worktree, and an agent can lock one only at
// creation (createWorktree's `lock`) (pinned by
// tests/worktree-lock.test.mjs). Returns the stored state, not the requested one.
export async function setWorktreeLock(
  projectName: string, worktreeName: string, locked: boolean,
): Promise<{ worktree: string; locked: boolean }> {
  const meta = await requireWorktree(projectName, worktreeName);
  const next = await updateMeta(projectName, meta.worktreeName, m => {
    const out: WorktreeMeta = { ...m };
    if (locked) out.locked = true;
    else delete out.locked;
    return out;
  });
  return { worktree: next.worktreeName, locked: next.locked === true };
}

// The shared refusal for a worktree the user has locked. Minted once, like
// dependentsRefusal: both audiences act identically — only the user can unlock,
// from the UI — so the wording names the UI control rather than a tool. The
// deleting clause tells an agent what to do instead, since force is exactly
// what it would otherwise try next.
export function worktreeLockedRefusal(
  meta: Pick<WorktreeMeta, 'worktreeName' | 'baseBranch'>, verb: 'merging' | 'deleting',
): { ok: false; code: 'WORKTREE_LOCKED'; reason: string } {
  const blocked = verb === 'merging'
    ? `merging it into '${meta.baseBranch}'`
    : 'deleting it from here — force does not override the lock; to retire a worker on it, '
      + 'kill the worker and leave the worktree in place';
  return {
    ok: false,
    code: 'WORKTREE_LOCKED',
    reason: `worktree '${meta.worktreeName}' is locked by the user, which blocks ${blocked}. `
      + 'Only the user can unlock it, from the lock toggle in its commit history view in the cc UI. '
      + 'Syncing it is unaffected.',
  };
}

// Every worktree that descends from this one: the whole subtree, DEEPEST FIRST.
// The predicate is over worktree RECORDS, not live instances: killing a child's
// worker is not enough, because a surviving child whose base sha was rewritten
// under it is broken, so the worktree must be deleted before its base moves.
//
// TRANSITIVE FOR THE MESSAGE, NOT FOR THE GATE: a subtree is empty exactly when
// the direct-child set is, so the walk permits and refuses nothing new. It names
// the real blocker on the first call: given direct children only, the caller
// would delete one and be refused for its child. Deepest first is the order
// they have to go in.
//
// `seen` terminates a hand-edited cycle that createWorktree cannot produce.
// Order is guaranteed only ACROSS levels (deeper before shallower), not among
// siblings, which are independent and delete cleanly in any order.
export async function listDependentWorktrees(projectName: string, worktreeName: string): Promise<string[]> {
  const all = await listWorktrees(projectName);
  // `worktreeName` must be the registered key: `baseWorktree` is matched
  // LITERALLY (see the header comment above WorktreeMeta's export).
  const root = worktreeName;
  const seen = new Set<string>([root]);
  const levels: string[][] = [];
  let frontier = new Set<string>([root]);
  while (frontier.size > 0) {
    const next: string[] = [];
    for (const w of all) {
      if (seen.has(w.worktreeName)) continue;
      if (w.baseWorktree === undefined || !frontier.has(w.baseWorktree)) continue;
      seen.add(w.worktreeName);
      next.push(w.worktreeName);
    }
    if (next.length > 0) levels.push(next);
    frontier = new Set(next);
  }
  return levels.reverse().flat();
}

// The shared refusal for "this worktree is somebody's base". Minted once here
// rather than per surface: unlike WORKTREE_BEHIND (where the REST user clicks
// Sync and the conductor calls sync_worktree), both audiences act identically —
// delete the subtree, deepest first — so the wording names no button and no
// tool, and it hands back `dependents` in the order they must go. Evaluated on the worktree being synced,
// merged, or deleted, NEVER on the worktree being merged INTO: it is this
// worktree's own history that must not be rewritten under its children, and a
// --no-ff merge onto it appends rather than rewrites. Applying it to a merge
// target would deadlock any feature with more than one child.
export function dependentsRefusal(
  worktreeName: string,
  dependents: string[],
  verb: 'syncing' | 'merging' | 'deleting',
): {
  ok: false; code: 'WORKTREE_HAS_DEPENDENTS'; dependents: string[]; reason: string;
} {
  const consequence = verb === 'deleting'
    ? 'deleting it would delete the branch its children are based on'
    : `${verb} it would rewrite the base its children were created from`;
  return {
    ok: false,
    code: 'WORKTREE_HAS_DEPENDENTS',
    dependents,
    reason: `worktree '${worktreeName}' is the base for ${dependents.length} other worktree(s), ` +
      `directly or further down the chain, and ${consequence}. ` +
      `Delete them first, in this order: ${dependents.join(', ')} ` +
      `(killing their workers is not enough).`,
  };
}

// Remove a worktree and its branch. Without `force` it refuses if the working
// tree has uncommitted changes, so the user can't silently throw away
// in-progress agent work, or if another worktree is based on this one — the
// branch delete would take that child's base out from under it. With or without
// `force` it refuses if the delete hook fails (requirePreDeleteHook). Every
// refusal precedes every removal, and the hook runs after the others, so a
// refused delete leaves the directory, the branch,
// and the store entry intact and a refused-for-another-reason delete never runs
// the hook.
export async function removeWorktree(
  projectName: string,
  worktreeName: string,
  { force = false }: { force?: boolean } = {},
): Promise<WorktreeMeta & { preWorktreeDelete: WorktreeHookResult }> {
  const meta = await requireWorktree(projectName, worktreeName);
  const system = await resolveSystem(projectName);
  const parentPath = meta.parentPath;

  if (!force) {
    // Dependents first: a clean tree does not unblock this one, so checking it
    // second would name a blocker the caller can clear and still be refused.
    const dependents = await listDependentWorktrees(projectName, meta.worktreeName);
    if (dependents.length > 0) {
      throw httpError(409, dependentsRefusal(worktreeName, dependents, 'deleting').reason);
    }
    const dirty = await worktreeDirtyLines(system, meta.worktreePath);
    // A check that FAILED is not a check that passed: a `git status` that never
    // answered must not fall through to `git worktree remove --force` and
    // delete a tree whose dirtiness was never measured. Unknown refuses; force
    // is the deliberate override.
    if (!dirty.ok) {
      throw httpError(
        409,
        `could not check whether worktree '${worktreeName}' has uncommitted changes on system `
        + `'${system.id}' — refusing rather than deleting a worktree cc has not measured; `
        + `pass force=true to delete it anyway`,
      );
    }
    if (dirty.lines.length > 0) {
      throw httpError(
        409,
        `worktree '${worktreeName}' has uncommitted changes — commit / discard them, or pass force=true`,
      );
    }
  }

  // After every other refusal, before anything is removed; `force` runs it too.
  const preWorktreeDelete = await requirePreDeleteHook(system, meta);

  // `--force` is safe: the tree was validated clean above (or the caller opted
  // into force), and it keeps git from refusing on minor leftover state.
  //
  // A removal whose answer never arrived may have landed, and one git reports
  // failed goes on to drop the worktree's registration all the same, so both can
  // leave a change behind that no store write below announces.
  const rm = await runGit(system, parentPath, ['worktree', 'remove', '--force', meta.worktreePath])
    .catch((e: unknown) => { markProjectsChanged(projectName); throw e; });
  if (rm.code !== 0) {
    const left = await runGit(system, parentPath, ['worktree', 'list', '--porcelain']).catch(() => null);
    if (left?.code !== 0 || !liveWorktreeNames(left.stdout).has(meta.worktreeName)) markProjectsChanged(projectName);
    throw httpError(500, `git worktree remove failed: ${rm.stderr.trim() || rm.stdout.trim()}`);
  }
  // THE REGISTRATION GOES HERE, BEFORE THE BRANCH DELETE, because that step can
  // THROW (runGit's system refusal, on `local` too). Dropped after it, the throw
  // would leave cc's record of a worktree git had already forgotten:
  // listWorktrees prunes it while registeredWorktreeNames still counts it, so
  // setProjectRemote would refuse 409 naming a worktree no listing displays.
  //
  // THE BOUND ON THAT GUARANTEE: dropWorktreeStoreEntry swallows its own `fs.rm`
  // failure, so a failing local store write still strands the registration,
  // silently. The ordering buys the GIT steps and nothing further.
  await dropWorktreeStoreEntry(projectName, meta.worktreeName);
  // The branch delete is best-effort: GIT'S NO is tolerated and the exit code
  // stays unread. A system refusal is not, since hiding it would report a
  // transport failure as a clean removal. It is re-raised ANNOTATED, because the
  // removal above already succeeded and the bare refusal reads as a failed
  // delete; statusCode / code / systemRefusal are carried through, so both
  // surfaces map it as they did.
  //
  // THE MESSAGE ASSERTS ONLY WHAT THIS CODE MEASURED, which is `rm.code`. It
  // does not say "unregistered", because the store-entry drop reports nothing
  // back. The branch's fate is hedged because GIT_DID_NOT_RUN means the delete
  // never started, but GIT_TIMED_OUT means only that the ANSWER never arrived.
  const delArgs = ['branch', force ? '-D' : '-d', meta.branch];
  try {
    await runGit(system, parentPath, delArgs);
  } catch (e) {
    if (!isSystemRefusal(e)) throw e;
    const refusal = e as Error & { statusCode?: number; code?: string };
    throw httpError(
      refusal.statusCode ?? 502,
      `worktree '${meta.worktreeName}' was removed, but its branch `
      + `'${meta.branch}' may still exist: ${refusal.message}`,
      { code: refusal.code, systemRefusal: true },
    );
  }
  return { ...meta, preWorktreeDelete };
}

// Read `git rev-list --left-right --count <left>...<right>` from `cwd` and
// parse the pair. LEFT is BEHIND (commits on <left> missing from <right>),
// RIGHT is AHEAD. Returns { ahead: null, behind: null } on a non-zero exit or
// unparseable output — the shared "unknown" shape both callers render as
// "no indicator".
async function parseAheadBehind(system: System, cwd: string, left: string, right: string): Promise<MergeStatus> {
  const r = await runGit(system, cwd, ['rev-list', '--left-right', '--count', `${left}...${right}`]);
  return r.code === 0 ? leftRightCount(r.stdout) : { ahead: null, behind: null };
}

// The pair a `rev-list --left-right --count` answer holds, or both null when it
// is not one.
export function leftRightCount(stdout: string): MergeStatus {
  const parts = stdout.trim().split(/\s+/);
  if (parts.length !== 2) return { ahead: null, behind: null };
  const behind = Number.parseInt(parts[0], 10);
  const ahead = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return { ahead: null, behind: null };
  return { ahead, behind };
}

// Compare the worktree branch to its captured base branch from inside the
// parent repo (worktrees share the same gitdir, so the branch is visible from
// there). { ahead: null, behind: null } when the comparison fails (base branch
// renamed/deleted, ref missing, etc.) — callers treat null as "unknown" and
// render no indicator.
export async function getWorktreeMergeStatus(system: System, meta: WorktreeMeta): Promise<MergeStatus> {
  if (!meta?.parentPath || !meta?.baseBranch || !meta?.branch) {
    return { ahead: null, behind: null };
  }
  return parseAheadBehind(system, meta.parentPath, meta.baseBranch, meta.branch);
}

// True when a merge of this worktree is on record AND the branch has no commits
// left ahead of its base — work committed after the landing is not "landed".
// An unreadable comparison (ahead null) is false. Read it BEFORE removeWorktree
// deletes the branch.
export async function worktreeWorkLanded(projectName: string, meta: WorktreeMeta): Promise<boolean> {
  if (!worktreeLandingRecorded(projectName, meta.worktreeName, meta.createdAt)) return false;
  const status = await getWorktreeMergeStatus(await resolveSystem(projectName), meta);
  return status.ahead === 0;
}

// Compare the project's currently-checked-out branch against its configured
// upstream (whatever `git branch --set-upstream-to` picked — usually
// `origin/<branch>`, matching what `git status` reports). Reads cached remote
// refs only — never runs `git fetch` — so numbers reflect the last manual
// fetch/pull. Callers treat the all-null shape as "no indicator to render".
export async function getProjectUpstreamStatus(system: System, projectPath: string): Promise<UpstreamStatus> {
  const headRef = await runGit(system, projectPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (headRef.code !== 0) return { ahead: null, behind: null, upstream: null };
  const branch = headRef.stdout.trim();
  if (!branch) return { ahead: null, behind: null, upstream: null };
  const upRef = await runGit(system, projectPath, [
    'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}',
  ]);
  if (upRef.code !== 0) return { ahead: null, behind: null, upstream: null };
  const upstream = upRef.stdout.trim();
  if (!upstream) return { ahead: null, behind: null, upstream: null };
  const st = await parseAheadBehind(system, projectPath, upstream, branch);
  // ahead and behind are always set or nulled together, so one test covers both.
  // On a parse failure the resolved upstream ref is DISCARDED, not reported.
  if (st.ahead === null) return { ahead: null, behind: null, upstream: null };
  return { ...st, upstream };
}

interface MergeFailure {
  ok: false;
  code: string;
  reason?: string;
  behind?: number;
  baseBranch?: string;
  dependents?: string[];
}

interface MergeSuccess {
  ok: true;
  output: string;
  newSha: string;
  worktreeFastForwarded: boolean;
  postWorktreeMerge: WorktreeHookResult;
}

// Merge the worktree's branch into the parent repo. --no-ff always produces a
// merge commit, so each worktree's contribution is one revertable commit in the
// parent's history. The worktree's own branch is then fast-forwarded up to it
// (best-effort), so a kept worktree is not left permanently one commit behind.
// A merge that can't proceed is RETURNED as {ok:false, code, reason}, not
// thrown. After a merge lands, runMergeHook runs the project's post-merge hook,
// which never changes `ok`.
export async function mergeWorktreeIntoParent(
  projectName: string,
  worktreeName: string,
  { allowDirty = false }: { allowDirty?: boolean } = {},
): Promise<MergeSuccess | MergeFailure> {
  // THE WHOLE BODY sits inside this try, so a system that goes away at any step
  // is reported, not just one unreachable AT ENTRY: callers here are promised a
  // RETURNED refusal carrying a code they render.
  //
  // `mergeStarted`: `git merge` is NOT atomic across a kill. The orphaned command
  // can complete the merge commit AFTER cc has reported failure, leaving the
  // parent's HEAD moved, MERGE_HEAD set, and the worktree branch never
  // fast-forwarded. So once step 7 is issued, a refusal must say the merge MAY
  // have landed.
  let mergeStarted = false;
  // Refs may have moved and nobody has been told. Cleared by git answering that
  // nothing moved, or by the mark.
  let unannounced = false;
  try {
    return await runMerge();
  } catch (e) {
    if (unannounced) markProjectsChanged(projectName);
    if (!isSystemRefusal(e)) throw e;
    return {
      ok: false,
      code: 'SYSTEM_UNREACHABLE',
      reason: (e as Error).message + (mergeStarted
        ? ' — the merge had already been started on the system, so it MAY have completed there; '
          + 'check the parent repo before retrying'
        : ''),
      ...(mergeStarted ? { mayHaveCompleted: true as const } : {}),
    };
  }

  async function runMerge(): Promise<MergeSuccess | MergeFailure> {
  const meta = await requireWorktree(projectName, worktreeName);
  // 0. Refuse if the user has locked this worktree. First of all the gates:
  //    a locked feature worktree always has children, and the dependents
  //    refusal below would send the caller off to DELETE them — a destructive
  //    step — only to be refused for the lock afterwards. It needs no git, so
  //    it also runs ahead of resolveSystem. Keyed on the worktree being MERGED,
  //    never on the one being merged INTO: a child lands into a locked base.
  if (meta.locked === true) return worktreeLockedRefusal(meta, 'merging');
  const system = await resolveSystem(projectName);
  // 1. Refuse if another worktree is based on this one. Step 8 below
  //    fast-forwards this worktree's own branch, which IS what the children were
  //    created from, so their baseSha stops being its tip. That leaves them
  //    behind rather than broken, but the base is not allowed to move at all
  //    while children exist. Checked ahead of the behind-gate deliberately:
  //    merging requires a prior sync, which also refuses, so a worktree with
  //    dependents and a moved base would report WORKTREE_BEHIND and send the
  //    caller to a sync_worktree that refuses for the real reason. Evaluated on
  //    the worktree being MERGED, never on the one being merged INTO (see
  //    dependentsRefusal).
  const dependents = await listDependentWorktrees(projectName, meta.worktreeName);
  if (dependents.length > 0) {
    return dependentsRefusal(worktreeName, dependents, 'merging');
  }
  // 2. Refuse if the worktree branch is behind its base — the merge would
  //    still work, but conflicts would surface on the parent side instead of
  //    being resolved inside the worktree (where the agent can help). Checked
  //    before the branch-mismatch / dirty gates.
  //    Returns data fields only; each caller maps the code to its own
  //    audience-specific reason string (REST "click Sync first" / MCP "call
  //    sync_worktree first").
  const status = await getWorktreeMergeStatus(system, meta);
  if (status.behind != null && status.behind > 0) {
    return { ok: false, code: 'WORKTREE_BEHIND', behind: status.behind, baseBranch: meta.baseBranch };
  }
  // 3. Parent must currently be on the captured base branch — otherwise
  //    the merge would land work somewhere unexpected. A worktree base
  //    satisfies this by construction: its HEAD *is* its own branch, which is
  //    exactly this worktree's baseBranch.
  const head = await getHeadBranchAndSha(system, meta.parentPath);
  if (head.branch !== meta.baseBranch) {
    return {
      ok: false,
      code: 'BASE_BRANCH_MISMATCH',
      reason: `parent repo is on '${head.branch}', but this worktree was branched from '${meta.baseBranch}'. ` +
        `Switch the parent back to '${meta.baseBranch}' before merging.`,
    };
  }
  // 4. Parent's working tree must be clean — `git merge` refuses
  //    otherwise, but the error message is friendlier from us. Note there is no
  //    override: a worktree used as a base is a merge target, so it has to be
  //    kept clean.
  // A parent left MID-MERGE reads as dirty to `status`, and "commit or stash
  // them" is a repair that does not apply to it — so it is checked first and
  // named for what it is. This is the state a merge killed mid-flight leaves
  // behind, which is exactly when a caller most needs the right instruction.
  const midMerge = await runGit(system, meta.parentPath, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  if (midMerge.code === 0) {
    return {
      ok: false,
      code: 'PARENT_MID_MERGE',
      reason: `parent repo is in the middle of a merge (MERGE_HEAD is set) — finish it with 'git commit', `
        + `or abandon it with 'git merge --abort', before merging again`,
    };
  }
  const dirty = await runGit(system, meta.parentPath, ['status', '--porcelain']);
  // A status that FAILED is not a clean one: the merge must not go into a tree
  // whose state was never read.
  if (dirty.code !== 0) {
    return {
      ok: false,
      code: 'PARENT_STATUS_UNKNOWN',
      reason: `could not read the parent repo's working-tree state (git status exited ${dirty.code}: `
        + `${dirty.stderr.trim() || 'no output'}) — refusing rather than merging into a tree cc has not measured`,
    };
  }
  if (dirty.stdout.trim().length > 0) {
    return {
      ok: false,
      code: 'PARENT_DIRTY',
      reason: `parent repo has uncommitted changes — commit or stash them before merging`,
    };
  }
  // 5. The worktree's own tree must be clean too — only committed work gets
  //    merged, so uncommitted/untracked changes there would silently not
  //    land.
  if (!allowDirty) {
    const wtDirty = await worktreeDirtyLines(system, meta.worktreePath);
    // Same rule as removeWorktree's gate and PARENT_STATUS_UNKNOWN: a check that
    // FAILED is not a check that passed. An unreadable tree must not merge,
    // silently leaving behind the uncommitted work this step exists to protect.
    // `allowDirty:true` is the deliberate override.
    if (!wtDirty.ok) {
      return {
        ok: false,
        code: 'WORKTREE_STATUS_UNKNOWN',
        reason: `could not read the worktree's own working-tree state — refusing rather than merging `
          + `while uncommitted work there might be silently left behind; pass allowDirty:true to merge anyway`,
      };
    }
    if (wtDirty.lines.length > 0) {
      return {
        ok: false,
        code: 'WORKTREE_DIRTY',
        reason: `worktree has uncommitted or untracked changes that would not be included in the merge — ` +
          `commit them first, or pass allowDirty:true to merge anyway`,
      };
    }
  }
  // 6. Nothing to do if the branch has no commits ahead of its base — a
  //    --no-ff merge here would either no-op ("Already up to date") or,
  //    depending on git version/state, still be a pointless call.
  if (status.ahead != null && status.ahead === 0) {
    return {
      ok: false,
      code: 'NOTHING_TO_MERGE',
      reason: `worktree branch has no commits ahead of '${meta.baseBranch}' — nothing to merge`,
    };
  }
  // 7. Attempt the merge. --no-edit keeps git from hanging on an editor.
  // PAST THIS LINE cc can no longer be sure nothing happened (see `mergeStarted`).
  mergeStarted = true;
  unannounced = true;
  const merge = await runGit(system, meta.parentPath, ['merge', '--no-ff', '--no-edit', meta.branch]);
  if (merge.code !== 0) {
    unannounced = false;
    return {
      ok: false,
      code: 'MERGE_FAILED',
      reason: (merge.stderr.trim() || merge.stdout.trim() ||
        `git merge --no-ff ${meta.branch} failed`),
    };
  }
  const newHead = await runGit(system, meta.parentPath, ['rev-parse', 'HEAD']);
  recordWorktreeLanding(projectName, meta.worktreeName, meta.createdAt);
  // 8. Fast-forward the worktree's own branch up to the merge commit. The
  //    worktree branch is one of that commit's two parents, so it's always
  //    an ancestor of the new HEAD — --ff-only can't fail on divergence.
  //    Must run from inside the worktree dir: the branch is checked out
  //    there, not in the parent repo, so `git branch -f` from the parent
  //    would refuse. Best-effort — the merge already succeeded and the
  //    parent is correct regardless of whether this step lands, so a
  //    failure here (e.g. a worktree tree that went dirty mid-merge) must
  //    not turn the overall result into a failure.
  const ff = await runGit(system, meta.worktreePath, ['merge', '--ff-only', meta.baseBranch]);
  const newSha = newHead.stdout.trim();
  // Announced here and not at the end: the hook may run for minutes.
  unannounced = false;
  markProjectsChanged(projectName);
  // 9. PRE is the HEAD the gates above measured.
  const postWorktreeMerge = await runMergeHook(system, meta, head.sha, newSha);
  return {
    ok: true,
    output: merge.stdout.trim() || merge.stderr.trim(),
    newSha,
    worktreeFastForwarded: ff.code === 0,
    postWorktreeMerge,
  };
  }
}

type SyncResult =
  | { ok: true; action: 'already-in-sync'; ahead: number; behind: number }
  | { ok: true; action: 'fast-forwarded'; ahead: 0; behind: 0; newSha: string }
  | { ok: true; action: 'rebased'; ahead: number; behind: 0; newSha: string }
  | { ok: true; action: 'commit-required' | 'rebase-conflict'; ahead: number; behind: number;
      branch: string; baseBranch: string; baseSha: string; rebasePrompt: string }
  | { ok: false; code: 'WORKTREE_HAS_DEPENDENTS'; dependents: string[]; reason: string }
  | { ok: false; reason: string };

// One builder for both blocked results so the two call sites below cannot drift.
function rebaseBlocked(meta: WorktreeMeta, action: 'commit-required' | 'rebase-conflict',
                       ahead: number, behind: number): SyncResult {
  return {
    ok: true, action, ahead, behind,
    branch: meta.branch, baseBranch: meta.baseBranch, baseSha: meta.baseSha,
    rebasePrompt: buildRebasePrompt(meta, action === 'commit-required' ? 'dirty' : 'conflict'),
  };
}

// Bring a worktree's branch up to date with the parent's baseBranch, by the
// cheapest path that works (see SyncResult for the outcomes). A dirty worktree
// that is not behind is 'already-in-sync', never 'commit-required'.
// Prompts nobody: the two blocked results carry a rendered `rebasePrompt` for
// the caller to dispatch (or not) as its own explicit act.
export async function syncWorktree(projectName: string, worktreeName: string): Promise<SyncResult> {
  // Same rule as the merge: callers are promised a RETURNED refusal carrying a
  // reason they render, so a system refusal thrown by any git step below is
  // returned, not rethrown.
  //
  // `unannounced`: as in the merge, refs may have moved and nobody has been told.
  let unannounced = false;
  try {
    return await runSync();
  } catch (e) {
    if (unannounced) markProjectsChanged(projectName);
    if (!isSystemRefusal(e)) throw e;
    return { ok: false, reason: (e as Error).message };
  }

  async function runSync(): Promise<SyncResult> {
  const meta = await requireWorktree(projectName, worktreeName);
  const system = await resolveSystem(projectName);
  // Refuse before anything is computed or touched if another worktree is based
  // on this one: every sync path below rewrites or moves this branch, which is
  // the base they were created from. Checked first, and unconditionally on
  // ahead/behind, so the outcome never depends on whether the base happened to
  // move — a caller must not learn this constraint only sometimes.
  const dependents = await listDependentWorktrees(projectName, meta.worktreeName);
  if (dependents.length > 0) {
    return dependentsRefusal(worktreeName, dependents, 'syncing');
  }
  const { ahead, behind } = await getWorktreeMergeStatus(system, meta);
  if (ahead == null || behind == null) {
    return {
      ok: false,
      reason: `couldn't compare worktree branch '${meta.branch}' to '${meta.baseBranch}' (base branch may have been deleted or renamed)`,
    };
  }
  if (behind === 0) {
    return { ok: true, action: 'already-in-sync', ahead, behind };
  }
  // Dirty working tree → agent must commit/discard before any rebase can
  // proceed (git rebase refuses a dirty tree).
  const dirty = await worktreeDirtyLines(system, meta.worktreePath);
  if (!dirty.ok) {
    return { ok: false, reason: `git status failed inside worktree '${meta.worktreePath}'` };
  }
  if (dirty.lines.length > 0) {
    return rebaseBlocked(meta, 'commit-required', ahead, behind);
  }
  unannounced = true;
  if (ahead === 0) {
    const merge = await runGit(system, meta.worktreePath, ['merge', '--ff-only', meta.baseBranch]);
    unannounced = false;
    if (merge.code !== 0) {
      return {
        ok: false,
        reason: (merge.stderr.trim() || merge.stdout.trim() ||
          `git merge --ff-only ${meta.baseBranch} failed inside worktree`),
      };
    }
    markProjectsChanged(projectName);
    const newHead = await runGit(system, meta.worktreePath, ['rev-parse', 'HEAD']);
    return {
      ok: true,
      action: 'fast-forwarded',
      ahead: 0,
      behind: 0,
      newSha: newHead.stdout.trim(),
    };
  }
  // --rebase-merges is load-bearing, not a nicety: a worktree that other
  // worktrees merged into carries their merge commits, and a bare `git rebase`
  // FLATTENS those — silently, looking like a clean sync — collapsing the
  // nested `base <- merge <- merge <- …` history this exists to produce, however
  // deep the chain runs. It works off the commit graph, not branch names, so it
  // still recreates a merge whose side branch has since been deleted. Keep it in step
  // with buildRebasePrompt below: if only one of the two carries the flag, the
  // conflict path undoes what the automated path preserved.
  const rebase = await runGit(system, meta.worktreePath, ['rebase', '--rebase-merges', meta.baseBranch]);
  unannounced = false;
  if (rebase.code === 0) {
    markProjectsChanged(projectName);
    const newHead = await runGit(system, meta.worktreePath, ['rev-parse', 'HEAD']);
    return {
      ok: true,
      action: 'rebased',
      ahead,
      behind: 0,
      newSha: newHead.stdout.trim(),
    };
  }
  // Abort unconditionally — safe no-op if rebase never started.
  await runGit(system, meta.worktreePath, ['rebase', '--abort']);
  return rebaseBlocked(meta, 'rebase-conflict', ahead, behind);
  }
}

// The prompt text a caller sends to the worktree's agent when git could not land
// the sync itself, one brief per blocker. Neither brief asserts any history the
// sender observed: a dispatch can arrive against a worktree whose state has
// since moved (see the /rebase-prompt route), so the conflict brief states the
// request and the one invariant that always holds (the orchestrator aborts a
// failed rebase) and tells the agent to verify the rest. Both briefs keep
// --rebase-merges in step with syncWorktree's own rebase above.
export function buildRebasePrompt(meta: WorktreeMeta, blocker: 'dirty' | 'conflict'): string {
  const rebaseStep = `Run \`git rebase --rebase-merges ${meta.baseBranch}\` inside this worktree so the work sits on top of the parent's current ${meta.baseBranch}. Keep \`--rebase-merges\`: without it any merge commit on this branch is silently flattened.`;
  const steps = blocker === 'dirty'
    ? [
        `This worktree has uncommitted changes, so it cannot be rebased onto ${meta.baseBranch} yet.`,
        ``,
        `Please:`,
        `1. Commit any meaningful uncommitted changes in the worktree (ignore noise).`,
        `2. ${rebaseStep}`,
      ]
    : [
        `This worktree needs to be rebased onto ${meta.baseBranch} by hand, and you are being asked to do it.`,
        `Start with \`git status\`: the tree should be clean with no rebase in progress — the orchestrator aborts a failed rebase rather than leaving one half-applied. If it turns out the branch needs nothing, say so instead of forcing a rebase.`,
        ``,
        `Please:`,
        `1. ${rebaseStep}`,
        `2. Resolve any conflicts as they come up (\`git status\` lists them, \`git rebase --continue\` after each).`,
      ];
  return [
    REBASE_PROMPT_LEAD,
    `Worktree branch: ${meta.branch}`,
    `Originally branched from: ${meta.baseBranch} at ${meta.baseSha.slice(0, 12)}`,
    ``,
    ...steps,
    `3. If you hit conflicts you can't resolve with high confidence, STOP and use AskUserQuestion to consult the user before continuing.`,
    `4. When the rebase is clean, run \`git status\` to confirm, then reply with the line "REBASE_DONE" on its own so I can fast-forward the parent.`,
  ].join('\n');
}

// Remove every orchestrator-owned worktree under a project, for the
// project-delete cascade. A guard refusal propagates and aborts the delete
// (see the comments below); only a fault after a removal is warned and kept
// going.
export async function removeAllWorktreesForProject(projectName: string): Promise<void> {
  // A SYSTEM REFUSAL HERE IS NOT AN EMPTY WORKTREE LIST. `listWorktrees` is
  // store-derived and swallows git's own refusal to answer, so the only things
  // that reach this catch are a project that does not resolve (its record is
  // gone or unreadable — deleting it is the repair, and there is nothing to
  // guard) and a `runGit` system refusal: git could not be RUN, or never
  // answered. The second must not read as "no worktrees": every dirty,
  // dirty-unknown and dependents guard below is driven off this list, so
  // swallowing it skips all of them silently and deletes a project whose
  // worktrees cc never measured.
  let known: WorktreeMeta[] = [];
  try { known = await listWorktrees(projectName); }
  catch (e) { if (isSystemRefusal(e)) throw e; /* the project itself is gone */ }
  // Deleting a project on a non-local system unregisters it and never touches
  // the tree, and `git worktree remove --force` plus `git branch -D` would touch
  // it, in the user's own repo on their own machine. So there the registrations
  // go and the directories and branches stay.
  // A record cc cannot READ has no location to act on, and deleting the project
  // is the repair for exactly that state, so the registrations go with no dirty
  // or dependents guard. Only hookSweptCheckouts can refuse here, for a checkout
  // deleteProject's sweep would remove.
  let placement: Awaited<ReturnType<typeof projectPlacement>> | 'unreadable';
  try { placement = await projectPlacement(projectName); }
  catch { placement = 'unreadable'; }
  if (placement === 'unreadable' || (placement && placement.system !== LOCAL_SYSTEM_ID)) {
    await hookSweptCheckouts(projectName, new Set());
    for (const key of await registeredWorktreeNames(projectName)) {
      await dropWorktreeStoreEntry(projectName, key);
    }
    return;
  }

  // THE CASCADE REFUSES, AND THE REFUSAL PROPAGATES. `force: true` skips the
  // whole `if (!force)` block in removeWorktree — all three guards — and would
  // throw away a worktree's uncommitted work without measuring it. So every
  // guard runs here and its 409 reaches the caller.
  const system = await resolveSystem(projectName);
  // Registrations git no longer lists are not in `known`, but deleteProject's
  // sweep still removes their directories: hook them before anything goes.
  await hookSweptCheckouts(projectName, new Set(known.map(w => w.worktreeName)));
  for (const wt of known) {
    // Dependents first, and for EVERY row including one with nothing left on
    // disk: a child whose base disappears is genuinely broken.
    const dependents = await listDependentWorktrees(projectName, wt.worktreeName);
    if (dependents.length > 0) {
      throw httpError(409, dependentsRefusal(wt.worktreeName, dependents, 'deleting').reason,
        { code: 'WORKTREE_HAS_DEPENDENTS' });
    }
    // A CHECKOUT THAT IS NOT THERE HAS NOTHING TO PROTECT. Its dirty check
    // cannot answer, and refusing on that would make a project whose tree
    // vanished out-of-band permanently undeletable. Only a MEASURED dirty state,
    // or a failed check on a checkout that DOES exist, refuses.
    //
    // A checkout that EXISTS under a parent that is no longer a repo still gets
    // the delete hook before its registration drops, because deleteProject
    // sweeps its directory afterwards; a failing hook aborts the cascade with
    // the registration still in place.
    if (!(await checkoutIsProtectable(system, wt))) {
      await cascadePreDeleteHook(system, wt);
      await dropWorktreeStoreEntry(projectName, wt.worktreeName);
      continue;
    }
    try {
      await removeWorktree(projectName, wt.worktreeName, { force: false });
    } catch (e) {
      // A REFUSAL BEFORE THE REMOVAL PROPAGATES; a fault AFTER it does not.
      // removeWorktree drops the registration between `git worktree remove`
      // and the best-effort branch delete, so whether the registration is
      // still there is the state that says which happened — and it says so
      // without matching on message text. A post-removal branch-delete
      // refusal must not abort the cascade: the worktree is already gone and
      // nothing is left stranded.
      if ((await registeredWorktreeNames(projectName)).includes(wt.worktreeName)) throw e;
      console.warn(`removeAllWorktreesForProject: '${wt.worktreeName}' of '${projectName}' `
        + `was removed, but a later step failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// THE DELETE HOOK FOR CHECKOUTS deleteProject's SWEEP WOULD REMOVE UNHOOKED.
// deleteProject `fs.rm`s `<localWorktreesRoot>/<project>` whatever cc's records
// say, so registrations are read from the store, not the git-filtered listing:
// one git no longer lists, or one of a project whose record cannot be read, is
// still swept. `except` names the registrations the caller hooks itself. A
// failing hook aborts the cascade before anything is dropped, though earlier
// hooks have already run and a retry repeats them (hooks must be idempotent).
// The checkout is cc's own, on this machine, so the hook runs on
// `localSystem()` whatever the project's record says or fails to.
async function hookSweptCheckouts(projectName: string, except: Set<string>): Promise<void> {
  const root = path.join(localWorktreesRoot(), projectName);
  for (const key of await registeredWorktreeNames(projectName)) {
    if (except.has(key)) continue;
    const meta = await readMeta(projectName, key).catch(() => null);
    if (!meta?.worktreePath) continue;
    const rel = path.relative(root, meta.worktreePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    await cascadePreDeleteHook(localSystem(), meta);
  }
}

// The cascade's delete hook: requirePreDeleteHook, except that a non-directory
// at the checkout path is skipped rather than refused CHECKOUT_NOT_A_DIRECTORY.
// It has no checkout and no links, and deleteProject's `fs.rm` removes it
// safely, so a stray file never makes a project undeletable. An explicit
// single-worktree delete keeps the refusal.
async function cascadePreDeleteHook(system: System, meta: WorktreeMeta): Promise<void> {
  if ((await statCheckout(system, meta))?.kind !== 'dir') return;
  await requirePreDeleteHook(system, meta);
}

// Is there anything here a dirty check could be about? Both halves are needed:
// a vanished checkout holds no uncommitted work, and a parent that is no longer
// a repo cannot be asked about one (nor can `git worktree remove` run in it).
//
// "COULD NOT ASK" IS NOT "NOTHING TO PROTECT". `system.stat` answers absence
// with `null` and throws only on a real fault, and `isGitRepo` throws a system
// refusal when git could not be spawned or never answered. Reading either throw
// as `false` would drop the registration with the dirty check skipped. So a
// fault PROPAGATES and the cascade refuses.
async function checkoutIsProtectable(system: System, wt: WorktreeMeta): Promise<boolean> {
  if ((await system.stat(wt.worktreePath))?.kind !== 'dir') return false;
  return isGitRepo(system, wt.parentPath);
}

// cc's own central-store entry for one worktree — always local.
async function dropWorktreeStoreEntry(projectName: string, worktreeName: string): Promise<void> {
  forgetWorktreeLanding(projectName, worktreeName);
  try { await fs.rm(worktreeStoreDir(projectName, worktreeName), { recursive: true, force: true }); }
  catch { /* best-effort */ }
  markProjectsChanged(projectName);
}

const COMMITS_DEFAULT_LIMIT = 100;
const COMMITS_MAX_LIMIT = 500;

interface CommitRow {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  relativeDate: string;
  isoDate: string;
  parents: string[];
  // Reachable from HEAD but not from `aheadOf` — i.e. this exact commit is part
  // of what `aheadCount` counts. Always false when `aheadOf` is null (no base,
  // so nothing is claimed about any commit). NOT derivable from the row's
  // position: see the aheadSet comment in getProjectCommits.
  ahead: boolean;
}

// Return the commit history of a project's current branch (HEAD), or that of
// `worktree` when one is named, newest first in TOPOLOGICAL order (a parent
// never precedes any of its children). The frontend computes the graph lanes
// from each commit's `parents`.
// aheadCount/aheadOf: how many commits are ahead of the base (upstream or
// worktree base branch), or null when unknown/not applicable; each commit's own
// `ahead` says whether IT is one of them.
export async function getProjectCommits(
  projectName: string,
  { limit = COMMITS_DEFAULT_LIMIT, worktree }: { limit?: number; worktree?: string | null } = {},
): Promise<{
  project: string;
  // The canonical dir name of the worktree that was read, echoed only when one
  // was named — as getWorktreeDiff already does, so a caller's bare-slug
  // spelling never comes back as the answer.
  worktreeName?: string;
  // Echoed alongside worktreeName, and only then: whether the user has locked
  // that worktree. The commits view's Lock toggle reads its state from here.
  locked?: boolean;
  branch: string | null;
  commits: CommitRow[];
  truncated: boolean;
  limit: number;
  // `undefined` when `git status` did not answer — absent rather than `false`,
  // because "no uncommitted changes" is a positive claim about the tree.
  // `uncommittedUnknown` is set in exactly that case, so a consumer that only
  // checks truthiness is not silently told the tree is clean.
  hasUncommitted: boolean | undefined;
  uncommittedUnknown?: true;
  aheadCount: number | null;
  aheadOf: string | null;
}> {
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(projectName, worktree);
  // Spread into every return so the echo cannot drift between the early exits
  // and the answer.
  const named = worktreeMeta
    ? { worktreeName: worktreeMeta.worktreeName, locked: worktreeMeta.locked === true }
    : {};
  const n = Number(limit);
  const cap = Math.max(1, Math.min(COMMITS_MAX_LIMIT, Number.isFinite(n) ? Math.floor(n) : COMMITS_DEFAULT_LIMIT));
  if (!(await isGitRepo(system, cwd))) {
    return {
      project: projectName, ...named, branch: null, commits: [], truncated: false, limit: cap,
      hasUncommitted: false, aheadCount: null, aheadOf: null,
    };
  }
  const head = await runGit(system, cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = head.code === 0 ? (head.stdout.trim() || null) : null;

  // Detect uncommitted changes (staged or unstaged). A status that did NOT
  // answer is reported as unknown rather than as `false`: "no uncommitted
  // changes" is a positive claim about the tree, and the realistic trigger is
  // runGit's own output fence firing on a pathological working tree — precisely
  // the tree least safe to describe as clean.
  const statusR = await runGit(system, cwd, ['status', '--porcelain']);
  const hasUncommitted = statusR.code === 0
    ? (statusR.stdout || '').split('\n').some(l => l.trim().length > 0)
    : undefined;

  // Determine how many commits are "ahead" of the base (not how many LEADING
  // commits: the ahead set is not a contiguous prefix of the log — see below).
  // Upstream tracking wins; a worktree's recorded base branch is the fallback.
  let aheadCount: number | null = null;
  let aheadOf: string | null = null;
  const upstreamStatus = await getProjectUpstreamStatus(system, cwd);
  if (upstreamStatus.ahead !== null) {
    aheadCount = upstreamStatus.ahead;
    aheadOf = upstreamStatus.upstream;
  } else {
    if (worktreeMeta) {
      const mergeStatus = await getWorktreeMergeStatus(system, worktreeMeta);
      if (mergeStatus.ahead !== null) {
        aheadCount = mergeStatus.ahead;
        aheadOf = worktreeMeta.baseBranch;
      }
    }
  }

  // WHICH commits are ahead, not just how many. The set is NOT a prefix of the
  // log: --topo-order fixes only parents-after-children, and among commits that
  // are neither ancestor nor descendant of one another git falls back to
  // committer date, so merging a moved-on base back into your branch interleaves
  // already-merged commits among ahead ones (`makeNonPrefixWorktree` in
  // tests/project-commits.test.mjs).
  //
  // Resolved from `aheadOf`, the ref the count above was measured against, so
  // both answer about the same BASE. On the worktree path the count is measured
  // off the recorded branch ref but this set off HEAD, so a detached HEAD inside
  // a worktree can make the two disagree; the flags are the more truthful half.
  // aheadCount counts the WHOLE ahead set, so the flags add up to it only when
  // `truncated` is false.
  const aheadSet = new Set<string>();
  if (aheadOf) {
    const rl = await runGit(system, cwd, ['rev-list', 'HEAD', `^${aheadOf}`]);
    if (rl.code === 0) {
      for (const line of rl.stdout.split('\n')) {
        const sha = line.trim();
        if (sha) aheadSet.add(sha);
      }
    } else {
      // The base answered for the count but not for the set; reporting one
      // without the other would let the two disagree. Claim neither.
      aheadCount = null;
      aheadOf = null;
    }
  }

  // --topo-order, not git's default committer-date order: the frontend's lane
  // assignment (computeGraph, web/src/features/views/graph.ts) requires that no parent precede
  // its child. A rebase stamps a whole branch with one committer second, the date
  // sort key goes constant, and the emitted order degenerates — branch points
  // then attach to the wrong rows, and lanes end abruptly where the rail gives
  // up on a parent already drawn above (computeGraph's `seen` guard).
  const r = await runGit(system, cwd, [
    'log', '--topo-order', `--max-count=${cap + 1}`,
    '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1f%aI%x1f%P',
  ]);
  if (r.code !== 0) {
    // `git log` exits non-zero for TWO unrelated reasons, and only ONE of them
    // is legitimately an empty history: a repo with no commits yet. The other is
    // git not answering — and rendering that as "this repo has no commits" is
    // the same read-side defect as an unreadable status rendering as clean.
    //
    // The discriminator is asked ONLY on this failure path, so the normal case
    // pays nothing for it.
    if (!(await hasUnbornHead(system, cwd))) {
      throw httpError(502, `could not read the commit history of '${projectName}' on system `
        + `'${system.id}': git log exited ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ''}`);
    }
    return {
      project: projectName, ...named, branch, commits: [], truncated: false, limit: cap,
      hasUncommitted, ...(hasUncommitted === undefined ? { uncommittedUnknown: true as const } : {}),
      aheadCount, aheadOf,
    };
  }
  const rows = r.stdout.split('\n').filter(Boolean).map((line) => {
    const [sha, shortSha, subject, author, relativeDate, isoDate, parentField] = line.split('\x1f');
    const parents = parentField ? parentField.trim().split(' ').filter(Boolean) : [];
    return {
      sha: sha ?? '', shortSha: shortSha ?? '', subject: subject ?? '',
      author: author ?? '', relativeDate: relativeDate ?? '', isoDate: isoDate ?? '',
      parents, ahead: aheadSet.has(sha ?? ''),
    };
  });
  const truncated = rows.length > cap;
  const commits = truncated ? rows.slice(0, cap) : rows;
  return {
    project: projectName, ...named, branch, commits, truncated, limit: cap,
    hasUncommitted, ...(hasUncommitted === undefined ? { uncommittedUnknown: true as const } : {}),
    aheadCount, aheadOf,
  };
}

