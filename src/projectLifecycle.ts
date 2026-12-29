// Project lifecycle: create, adopt, retarget (setProjectRemote) and delete.
// src/projects.ts imports it and re-exports its public names, so it must never
// import src/projects.ts — nor, statically, worktrees.ts or projectClaudeMd.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { httpError } from './httpError.ts';
import { markProjectsChanged, projectsOperation } from './projectsChanged.ts';
import { forgetWorktreeLandings } from './worktreeLandings.ts';
import { projectsRoot, orchStoreRoot, projectStoreDir, localWorktreesRoot, pluginsRoot } from './storeRoot.ts';
import {
  NAME_RE, validateName, readProjectRecord,
  type ProjectLocation, type ProjectRecord,
} from './projectRecord.ts';
import {
  heldNameReason, listProjects, projectKeyCollisionReason, registerProject, writeProjectRecord,
} from './projectRegistry.ts';
import { LOCAL_SYSTEM_ID, localSystem, placementOf, systemById } from './systems/registry.ts';
import { REMOTE_ID_MAX, remoteIdDefect } from './systems/protocol.ts';
import type { System } from './systems/system.ts';
import type { WorktreeWiring } from './adoptWiring.ts';
import { samePath } from './platform/index.ts';
import { errCode, errMsg } from '../shared/basics.ts';
import type { ProjectConventionSelection } from '../shared/wireRows.ts';

// One `projects` signal once the project is whole: record, repository and seed files.
export function createProject(...args: Parameters<typeof createProjectSteps>) {
  return projectsOperation(() => createProjectSteps(...args));
}

async function createProjectSteps(
  name: string,
  { conventionsDoc = null, system: systemId = null, remoteId = null, systemPath = null }: {
    conventionsDoc?: string | null;
    // The system to place the project on, and the path on it: both or neither.
    // Omitting both creates an in-root local project. Typed `unknown` because
    // they arrive from a request body; validatePlacementInput narrows them.
    system?: unknown;
    // WHICH TARGET of that system, when it serves more than one. Optional even
    // with a system: absence means the provider's own default target.
    remoteId?: unknown;
    systemPath?: unknown;
  } = {},
): Promise<{
  name: string; path: string; system: string; remoteId: string | null;
  gitSkipped?: string;
} & GitIdentityFragment> {
  validateName(name);
  const placement = validatePlacementInput(systemId, remoteId, systemPath);
  // With a `placement`, the mkdir, `git init` and seed files below all happen
  // on that system, at the caller's path.
  const system = placement
    ? await systemById(placement.system, placement.remoteId, `project '${name}'`)
    : localSystem();
  const full = placement ? placement.systemPath : path.join(projectsRoot(), name);
  // Ask the records, not only the mkdir below: a project registered anywhere
  // holds the name, and a tree outside the projects root is invisible to it.
  if (await heldNameReason(name)) {
    throw httpError(409, `project '${name}' already exists`);
  }
  // A name is free and still unusable when the CLI's transcript directory for
  // its working directory is already taken (projectKeyCollisionReason).
  {
    const why = await projectKeyCollisionReason(
      placement?.system ?? LOCAL_SYSTEM_ID, placement?.remoteId ?? null, name, full);
    if (why) throw httpError(409, why, { code: 'TRANSCRIPT_DIR_COLLISION' });
  }
  // The projects root may not exist yet on a cold start, and `mkdir` below is
  // deliberately non-recursive — EEXIST is what proves the tree was not already
  // somebody else's. Only for a LOCAL create: cc does not invent directories on
  // another machine.
  if (!placement) await fs.mkdir(projectsRoot(), { recursive: true });
  try {
    await system.mkdir(full);
  } catch (e) {
    if (errCode(e) === 'EEXIST') {
      throw httpError(409, placement
        ? `'${full}' already exists on ${describePlacement(placement)}`
        : `project '${name}' already exists`);
    }
    // A remote failure has to name the machine: a raw SystemError carries no
    // statusCode and would surface as a bare 500 that reads as cc's own mkdir
    // failing on cc's own disk.
    if (placement) {
      throw httpError(502, `could not create '${full}' on ${describePlacement(placement)}: ${errMsg(e)}`);
    }
    throw e;
  }
  // Registered only once the directory is ours: the mkdir above proves the path
  // was not already someone else's tree, and a record written ahead of it would
  // adopt whatever was there on a refusal.
  await registerProject(name, placement
    ? { kind: 'remote', system: placement.system, remoteId: placement.remoteId, path: placement.systemPath }
    : { kind: 'local', path: full });
  // A repo from birth when git can make one, and otherwise an ordinary non-git
  // project. The mkdir above proves the dir is brand new, so make no repo check:
  // isGitRepo() walks UP, so it would answer "yes" for this empty dir whenever
  // the projects root itself sits inside a repo, and skip the init.
  //
  // NOT FATAL, and the failure is reported rather than thrown: by now the dir
  // and the record exist, so a 500 here would leave a half-created project whose
  // retry is a 409. The try wraps the CALL, not just `code`: runGit can throw
  // before it returns a result, and a timed-out init may even have run on the
  // far side, so for a throw the reason is its own text.
  const { runGit } = await import('./worktrees.ts');
  let gitSkipped: string | undefined;
  try {
    const init = await runGit(system, full, ['init', '-q']);
    if (init.code !== 0) {
      gitSkipped = `git init failed in ${full}: ${init.stderr.trim() || init.stdout.trim()}`;
    }
  } catch (e) {
    gitSkipped = errMsg(e);
  }
  if (gitSkipped !== undefined) {
    gitSkipped += ' — the project was created without a repository; its first worktree needs '
      + '`git init` and a commit first';
    console.warn(`createProject: ${gitSkipped}`);
  }
  // Seed a CLAUDE.md importing CONVENTIONS.md, the sole channel for workspace
  // and project conventions, so it is unconditional. The caller passes the
  // composed document (no circular dep on projectConventions here); a caller
  // that passes none still converges through src/projectClaudeMd.ts.
  const importLine = '@CONVENTIONS.md\n';
  const claudeMdPath = path.join(full, 'CLAUDE.md');
  // The files creation writes, for commitScaffold to force into the commit.
  // Append at each write site: a list declared up front would go stale silently.
  const scaffolded: string[] = ['CLAUDE.md'];
  try {
    await system.writeFile(claudeMdPath, importLine, { exclusive: true });
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
  }
  if (conventionsDoc != null) {
    await system.writeFile(path.join(full, 'CONVENTIONS.md'), conventionsDoc);
    scaffolded.push('CONVENTIONS.md');
  }
  // Probed ahead of the commit and whatever becomes of it: a refused or failed
  // commit leaves the first worker to make one.
  let identity: GitIdentityProbe | undefined;
  if (gitSkipped === undefined) {
    identity = await probeGitIdentity(system, full, runGit);
    await commitScaffold(system, full, runGit, scaffolded, identity);
  }
  return {
    name, path: full, system: system.id, remoteId: system.remoteId,
    // Present only when skipped — its presence is the signal.
    ...(gitSkipped === undefined ? {} : { gitSkipped }),
    ...gitIdentityFragment(identity),
  };
}

const GIT_IDENTITY_FIELDS = ['user.name', 'user.email'] as const;
type GitIdentityField = typeof GIT_IDENTITY_FIELDS[number];
type GitIdentityProbe = { missing: GitIdentityField[] } | { error: unknown };

// Which identity fields git has no value for in `dir`, as git resolves its
// config there. Never throws: a probe that could not run is `error`, never
// "missing".
//
// ONE `--list`, not a `--get` per field. `--get` says "unset" with exit 1, and
// runGit also returns 1 when git never started, was killed by a signal or
// overflowed the output fence. `--list` exits 0 even with no config, so 0
// always means git answered.
//
// stdout is never logged: config can hold credentials.
async function probeGitIdentity(
  system: System, dir: string, runGit: typeof import('./worktrees.ts').runGit,
): Promise<GitIdentityProbe> {
  try {
    const r = await runGit(system, dir, ['config', '--list', '-z']);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git config exited ${r.code}`);
    const values = new Map<string, string>();
    for (const entry of r.stdout.split('\0')) {
      // `key\nvalue`; a valueless key has no newline and counts as blank.
      const at = entry.indexOf('\n');
      values.set(at < 0 ? entry : entry.slice(0, at), at < 0 ? '' : entry.slice(at + 1));
    }
    return { missing: GIT_IDENTITY_FIELDS.filter(field => !values.get(field)?.trim()) };
  } catch (error) {
    console.warn(`probeGitIdentity: could not read the git identity in ${dir}: ${errMsg(error)}`);
    return { error };
  }
}

type GitIdentityFragment = { gitIdentityMissing?: GitIdentityField[]; gitIdentityHint?: string };

// What create and adopt add to their result: the keys only when a field is
// known to be unset. The hint addresses the calling agent.
function gitIdentityFragment(probe: GitIdentityProbe | undefined): GitIdentityFragment {
  if (!probe || !('missing' in probe) || probe.missing.length === 0) return {};
  const them = probe.missing.length === 1 ? 'it' : 'them';
  return {
    gitIdentityMissing: probe.missing,
    gitIdentityHint: `git has no value for ${probe.missing.join(' and ')} where this project lives. `
      + `Ask the user for ${them}, then set ${them} with \`git config --global\` through project_bash before you start a worker. `
      + 'This one write is allowed there.',
  };
}

// The scaffold commit's fallback identity. `.invalid` is reserved (RFC 2606),
// so the address is never a real mailbox. Not exported: tests assert the
// literals, which an imported constant would not pin.
const SCAFFOLD_AUTHOR_NAME = 'code-conductor';
const SCAFFOLD_AUTHOR_EMAIL = 'code-conductor@invalid';

// The body names the tool so the unfamiliar author explains itself. Do not
// list the files in it: the list would go stale when the scaffold set changes.
const SCAFFOLD_COMMIT_MESSAGE =
  'Initial commit\n\nScaffolded by code-conductor when the project was created.\n';

// `rev-parse` answers split into lines WITHOUT trimming: at a work-tree root
// `--show-cdup` prints an empty line, which is the meaningful answer and which a
// trim would turn into "no line". Removes one trailing newline, then splits.
function revParseLines(stdout: string): (string | undefined)[] {
  return stdout.replace(/\r?\n$/, '').split(/\r?\n/);
}

// Commits what creation wrote, so a new project is worktree-ready
// (createWorktree refuses an unborn HEAD). Non-fatal by design: a throw would be
// a 500 over a half-created project, and the listings report `unbornHead`.
async function commitScaffold(
  system: System, full: string, runGit: typeof import('./worktrees.ts').runGit,
  scaffolded: string[], identity: GitIdentityProbe,
): Promise<void> {
  // The try must wrap the CALLS, not just their `code`: runGit throws
  // httpError(504 GIT_TIMED_OUT) / httpError(502 GIT_DID_NOT_RUN) before it
  // ever returns a result.
  try {
    // Without an identity read, cc cannot tell whether its own would override
    // a configured one.
    if ('error' in identity) throw identity.error;
    // COMMIT ONLY TO THE REPO CREATION JUST MADE, and establish that BEFORE
    // anything is staged. An ambient `GIT_DIR` can send the `git init` above to a
    // foreign repo, and the commit would then land on its branch with a tree that
    // DELETES the files it tracked (see
    // tests/project-initial-commit-foreign-repo.test.mjs).
    //
    // Both halves matter: the git dir says WHICH repository the commit would land
    // in, and an empty `--show-cdup` says `full` IS its work-tree root, so
    // `add -A` sweeps only this tree. Both answers are relative to the cwd on
    // purpose: a System's git may print absolute paths in a form cc does not
    // hold, and comparing one would refuse the project's own fresh repo. The git
    // dir is resolved against the realpath, since `full` itself can differ by a
    // symlinked ancestor.
    const real = await system.realpath(full);
    const where = await runGit(system, full, ['rev-parse', '--git-dir', '--show-cdup']);
    const [gitDir, cdup] = revParseLines(where.stdout);
    if (where.code !== 0 || gitDir === undefined
        || !samePath(path.resolve(real, gitDir), path.join(real, '.git')) || cdup !== '') {
      console.warn(`createProject: refusing the initial commit in ${full} — git resolves that `
        + `directory to a different repository (git dir '${gitDir ?? ''}', path to its work-tree `
        + `root '${cdup ?? ''}'), and committing there would write into history that is not this `
        + 'project\'s; the project was created and its HEAD is unborn, so its first worktree needs '
        + 'a commit first');
      return;
    }
    // PER FIELD, and only where unset: git has no "use this only if unset"
    // config precedence — `-c` always wins. This is the user's repo and their
    // history; overriding a name they set would be gratuitous.
    const fallback = { 'user.name': SCAFFOLD_AUTHOR_NAME, 'user.email': SCAFFOLD_AUTHOR_EMAIL };
    const idArgs = identity.missing.flatMap(field => ['-c', `${field}=${fallback[field]}`]);
    // `add -A` with NO PATHSPEC also takes whatever a future scaffold writes, but
    // it HONOURS the user's `core.excludesFile`: a global ignore of `CLAUDE.md`
    // would drop it, and a worktree off that HEAD would lose the
    // `@CONVENTIONS.md` import. Hence the second, forced add of the paths
    // creation wrote: `-A` decides the SCOPE, `-f` guarantees the FLOOR.
    //
    // The identity goes in as `-c` pairs in the argv, never a persisted config or
    // an env frame: the fallback is this one command's and must outlive nothing,
    // and a frame `env` REPLACES the far side's environment.
    //
    // No `--no-verify` and no gpgsign override: a user's hooks and signing key
    // are theirs, and a failure from one degrades below like any other.
    const steps: string[][] = [
      ['add', '-A'],
      ['add', '-f', '--', ...scaffolded],
      [...idArgs, 'commit', '-q', '-m', SCAFFOLD_COMMIT_MESSAGE],
    ];
    for (const argv of steps) {
      const r = await runGit(system, full, argv);
      // Rethrown into this function's own catch, so every failure — a non-zero
      // git and a runGit throw alike — leaves by one route and warns once.
      if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim());
    }
  } catch (e) {
    console.warn(`createProject: initial commit failed in ${full} — the project was created and its `
      + 'HEAD is unborn, so its first worktree needs a commit first: ' + errMsg(e));
  }
}

// The (system, remoteId, systemPath) triple of a creation, or null for a local
// project. The path must be absolute: a relative one would resolve against the
// provider process's working directory, which the caller cannot see.
function validatePlacementInput(
  systemId: unknown, remoteId: unknown, systemPath: unknown,
): { system: string; remoteId: string | null; systemPath: string } | null {
  const id = typeof systemId === 'string' ? systemId.trim() : '';
  const p = typeof systemPath === 'string' ? systemPath.trim() : '';
  const remote = validateRemoteId(remoteId);
  if (!id || id === LOCAL_SYSTEM_ID) {
    if (p) throw httpError(400, `systemPath '${p}' was given without a system — a path with no system is a path on cc's own machine, which is what omitting both already means`);
    if (remote) throw httpError(400, `remoteId '${remote}' was given without a system — cc's own machine is one machine, so it has no named targets`);
    return null;
  }
  if (!p) throw httpError(400, `system '${id}' was named without a systemPath — cc has no default location on another machine`);
  if (!path.isAbsolute(p)) throw httpError(400, `systemPath must be absolute (got '${p}')`);
  // Normalised because it is stored verbatim and adopt's duplicate check compares
  // it with a realpath'd string. `path.posix`, not the host's `path`: this is a
  // path on the SYSTEM, and a Windows-hosted cc must not fold it to backslashes.
  return { system: id, remoteId: remote, systemPath: normalizeSystemPath(p) };
}

// ONE spelling per directory, in the system's own path space. Exported because
// migrations/0034 closes already-stored records with the same rule, and the
// transcript guard derives `samePath` from it.
export function normalizeSystemPath(p: string): string {
  const n = path.posix.normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

// The rule itself is `remoteIdDefect` (src/systems/protocol.ts), shared with
// the wire's `remoteList` so a listed id is always one this accepts. What is
// this function's own: null and blank mean "no remote", and the trim.
export function validateRemoteId(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw httpError(400, 'remoteId must be a string or null');
  const t = v.trim();
  const defect = remoteIdDefect(t);
  if (defect === 'empty') return null;
  if (defect === 'too-long') {
    throw httpError(400, `remoteId is ${t.length} characters, above the ${REMOTE_ID_MAX}-character limit`);
  }
  if (defect === 'invalid-char') {
    throw httpError(400, `invalid remoteId ${JSON.stringify(v)} — whitespace and control characters are not allowed`);
  }
  return t;
}

// "system 's'", or "remote 'r' of system 's'" — one spelling of the placement
// in a message, so a refusal about a multi-target system says WHICH target.
function describePlacement(p: { system: string; remoteId: string | null }): string {
  return p.remoteId === null ? `system '${p.system}'` : `remote '${p.remoteId}' of system '${p.system}'`;
}

// Changing which target of its system a project is on. The guard is here, not in
// each route, so every surface that calls this inherits it.
//
// `liveInstanceIds` is a required getter with no default: src/instances.ts
// imports src/projects.ts, so this module cannot reach the manager without a
// cycle. A caller that supplies `() => []` still defeats it, so the live-session
// half of the guard is a CALLER CONTRACT. The worktree half is read inside this
// function, so no caller can bypass it, and "a worktree only ever re-derives to
// the target it was created against" rests on it (see WorktreeMeta).
//
// The refusal NAMES what must be cleared rather than clearing it: nothing the
// user did not ask about is discarded.
export async function setProjectRemote(
  name: string,
  remoteId: unknown,
  { liveInstanceIds }: { liveInstanceIds: () => string[] },
): Promise<{ name: string; system: string; remoteId: string | null; systemPath: string | null }> {
  validateName(name);
  const record = await readProjectRecord(name);
  if (!record) throw httpError(404, `project '${name}' not found`);
  const location = record.location;
  if (location.kind === 'local') {
    throw httpError(400, `project '${name}' is on cc's own machine, which is one machine — it has no named targets. `
      + `Register it on a system to give it one.`);
  }
  const next = validateRemoteId(remoteId);

  // Dynamic, as elsewhere in this module: worktrees.ts statically imports projects.ts.
  const { registeredWorktreeNames } = await import('./worktrees.ts');
  const worktrees = await registeredWorktreeNames(name);
  const instances = liveInstanceIds();
  if (worktrees.length > 0 || instances.length > 0) {
    const parts = [
      instances.length > 0 ? `${instances.length} live session(s): ${instances.join(', ')}` : null,
      worktrees.length > 0 ? `${worktrees.length} registered worktree(s): ${worktrees.join(', ')}` : null,
    ].filter(Boolean);
    throw httpError(
      409,
      `project '${name}' cannot change target while it has ${parts.join(' and ')}. `
      + `A live session's shells and union mount are coherent only against the target they were opened on, `
      + `and a worktree re-derives its target from this project. Clear them first.`,
      { code: 'PROJECT_PLACEMENT_IN_USE', systemRefusal: true, instances, worktrees },
    );
  }

  // VERIFY BEFORE PERSIST, the same shape addSystem has: a target the provider
  // does not serve refuses here, with nothing written.
  await systemById(location.system, next, `project '${name}'`);

  // Nothing local to clean up: under the FUSE-union geometry a remote session
  // reads the project's tree through the union at its real path on the system,
  // so retargeting leaves no cc-owned copy of the old target's bytes behind.

  if (next !== (location.remoteId ?? null)) await writeProjectRecord(name, { location: { ...location, remoteId: next } });
  return { name, system: location.system, remoteId: next, systemPath: location.path };
}

// The project a DELETE addresses, resolved WITHOUT reaching its system: do not
// put `getProject` in front of `deleteProject`. It resolves the system, so a
// project on a system that is down could not be unregistered, and `removeSystem`
// refuses 409 while a project still names that system.
//
// `deleteProject`'s caller first kills the project's running instances and
// removes its worktree registrations (src/routes/projects.ts). Session
// transcripts are deliberately left in place: `claude --resume` outside cc may
// still use them.
export async function getProjectForDelete(
  name: string,
): Promise<{ name: string; location: ProjectLocation | null }> {
  validateName(name);
  let record: ProjectRecord | null;
  // A MALFORMED RECORD STILL DELETES. The project exists by virtue of the file
  // being there, and deleting it is the repair for exactly that state — a
  // reader that refused here would make the broken record permanent.
  try { record = await readProjectRecord(name); }
  catch { return { name, location: null }; }
  if (!record) throw httpError(404, `project '${name}' not found`);
  return { name, location: record.location };
}

// Delete means deregister: the tree stays unless the caller passes
// `deleteDirectory`, which is refused on a system, where cc owns no area.
// Nothing here may resolve the system (see getProjectForDelete).
export async function deleteProject(
  name: string,
  { deleteDirectory = false }: { deleteDirectory?: boolean } = {},
): Promise<{ name: string; path: string; system: string; remoteId: string | null; directoryDeleted: boolean }> {
  const { location } = await getProjectForDelete(name);
  if (deleteDirectory && location?.kind === 'remote') {
    throw httpError(400, `project '${name}' is on system '${location.system}' — cc removes its record of a `
      + `tree on another machine and never the tree itself, so there is no directory for it to delete.`);
  }
  let directoryDeleted = false;
  if (deleteDirectory && location?.kind === 'local') {
    try { await localSystem().removeTree(location.path); }
    catch (e) { throw httpError(500, `failed to delete project '${name}': ${errMsg(e)}`); }
    directoryDeleted = true;
  }
  await removeProjectStoreDir(name);
  // cc's OWN worktree area for this project — always removed, whether or not
  // the tree was. Its checkouts are cc-created, and the worktree cascade has
  // already emptied it of anything registered.
  try { await fs.rm(path.join(localWorktreesRoot(), name), { recursive: true, force: true }); }
  catch { /* best-effort */ }
  const placement = location ? placementOf(name, location) : null;
  return {
    name,
    path: placement?.path ?? '',
    system: placement?.system ?? LOCAL_SYSTEM_ID,
    remoteId: placement?.remoteId ?? null,
    directoryDeleted,
  };
}

// Removes the project's whole central-store entry. Always local, on every
// branch: the store is cc's own, wherever the tree lives.
export async function removeProjectStoreDir(name: string): Promise<void> {
  forgetWorktreeLandings(name);
  try { await fs.rm(projectStoreDir(name), { recursive: true, force: true }); }
  catch { /* best-effort */ }
  markProjectsChanged(name, { reregistered: true });
}

// Is `inner` the same directory as `outer`, or inside it? Both paths must
// already be resolved. path.relative, not a string prefix: a bare prefix matches
// a sibling (`<root>-backup` "inside" `<root>`), and appending a separator then
// misses the filesystem root (`//` prefixes nothing).
function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(outer, inner);
  if (rel === '') return true;                       // the same directory
  if (path.isAbsolute(rel)) return false;            // no relative route at all
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export type AdoptResult =
  | {
    ok: true; name: string; path: string; system: string; remoteId: string | null;
    // The local-only git wiring adopt added (src/adoptWiring.ts).
    worktreeWiring: WorktreeWiring;
  } & GitIdentityFragment
  | {
    ok: false; code: string; reason: string;
    // PROJECT_EXISTS_STALE only: where the held record points, and what a
    // 'replace' would throw away with it.
    heldPath?: string;
    discards?: { attachments: number; debug: number; worktrees: number };
  };

// What to do when the name is held by a record whose path no longer resolves.
//   'relocate' — repoint that record at the new target, KEEPING its store
//                subtree (attachments, debug captures, worktree registrations).
//   'replace'  — discard the store subtree and register the target afresh.
export type StaleRecordAction = 'relocate' | 'replace';

// `adoptProject` registers an existing directory, for both REST and MCP. Every
// refusal is RETURNED with a `code`, never thrown. Every check runs BEFORE any
// filesystem mutation, so a refused adopt writes nothing.
// The refusal for a system that answered nothing, kept apart from every code
// that asserts something about the TREE: cc has no such fact here.
function unreachableDuring(systemId: string, what: string, e: unknown): AdoptResult {
  return {
    ok: false,
    code: 'SYSTEM_UNREACHABLE',
    reason: `could not ${what} on system '${systemId}': ${errMsg(e)}`,
  };
}

// One `projects` signal for an adopt, a replaced or relocated stale record included.
export function adoptProject(...args: Parameters<typeof adoptProjectSteps>) {
  return projectsOperation(() => adoptProjectSteps(...args));
}

async function adoptProjectSteps(
  name: unknown,
  target: unknown,
  { system: systemId = null, remoteId = null, onStaleRecord = null, selection = { mode: 'unset' } }: {
    system?: unknown; remoteId?: unknown; onStaleRecord?: unknown;
    // Already validated by the caller (src/mcp/handlers.ts adoptProject).
    selection?: ProjectConventionSelection;
  } = {},
): Promise<AdoptResult> {
  if (onStaleRecord !== null && onStaleRecord !== undefined
    && onStaleRecord !== 'relocate' && onStaleRecord !== 'replace') {
    return {
      ok: false, code: 'INVALID_STALE_ACTION',
      reason: `onStaleRecord must be 'relocate' or 'replace' (got ${JSON.stringify(onStaleRecord)}).`,
    };
  }
  const staleAction = (onStaleRecord ?? null) as StaleRecordAction | null;
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return { ok: false, code: 'INVALID_NAME', reason: 'project name must match ^[a-zA-Z0-9._-]+$.' };
  }
  // Dot-leading names are reserved for orchestrator-managed projects. This stops
  // an adopted project shadowing `.conduct`, a name registerProject admits.
  if (name.startsWith('.')) {
    return { ok: false, code: 'INVALID_NAME', reason: `project name '${name}' cannot start with "." — reserved for orchestrator-managed projects.` };
  }
  if (typeof target !== 'string' || target.trim() === '' || !path.isAbsolute(target)) {
    return { ok: false, code: 'INVALID_TARGET_PATH', reason: 'path must be a non-empty absolute path.' };
  }
  // There is no record yet, so the caller names the machine (absent or `local`:
  // cc's own). Probe the tree only through `system`: bare `fs` would ask cc's own
  // machine about a path on another one.
  const namedSystem = typeof systemId === 'string' ? systemId.trim() : '';
  let namedRemote: string | null;
  try { namedRemote = validateRemoteId(remoteId); }
  catch (e) { return { ok: false, code: 'INVALID_REMOTE_ID', reason: errMsg(e) }; }
  if (namedRemote && (!namedSystem || namedSystem === LOCAL_SYSTEM_ID)) {
    return {
      ok: false, code: 'INVALID_REMOTE_ID',
      reason: `remoteId '${namedRemote}' was given without a system — cc's own machine is one machine, so it has no named targets.`,
    };
  }
  const placement = (!namedSystem || namedSystem === LOCAL_SYSTEM_ID)
    ? null
    : { system: namedSystem, remoteId: namedRemote, systemPath: target };
  let system: System;
  if (placement) {
    try { system = await systemById(placement.system, placement.remoteId, `project '${name}'`); }
    catch (e) { return { ok: false, code: 'SYSTEM_UNREACHABLE', reason: errMsg(e) }; }
  } else {
    system = localSystem();
  }
  // TARGET_NOT_FOUND is a claim about the TREE: make it only when the system
  // answered "no such path", never for a transport that died mid-probe.
  let real: string;
  try { real = await system.realpath(target); }
  catch (e) {
    if (errCode(e) !== 'ENOENT') return unreachableDuring(system.id, `resolve '${target}'`, e);
    return { ok: false, code: 'TARGET_NOT_FOUND', reason: `cannot resolve '${target}': ${errMsg(e)}` };
  }
  let targetStat;
  try { targetStat = await system.stat(real); }
  catch (e) {
    if (errCode(e) !== 'ENOENT') return unreachableDuring(system.id, `stat '${real}'`, e);
    return { ok: false, code: 'TARGET_NOT_FOUND', reason: `cannot stat '${real}': ${errMsg(e)}` };
  }
  // Absent after a successful realpath is a raced deletion, not a bad shape —
  // same code the throwing form reported.
  if (!targetStat) {
    return { ok: false, code: 'TARGET_NOT_FOUND', reason: `cannot stat '${real}': no such file or directory` };
  }
  if (targetStat.kind !== 'dir') {
    return { ok: false, code: 'TARGET_NOT_A_DIRECTORY', reason: `'${real}' is not a directory.` };
  }

  // Nesting under the projects root is legal. Refused are a target that CONTAINS
  // the root (every managed project and the store inside one "project") and one
  // inside cc's own state. Keep `.plugins` in that list: a Library install's
  // post-clone step is best-effort, so a half-installed directory can sit there.
  // Skipped for a remote adopt: these are paths on cc's own machine, and would
  // refuse a good remote tree for resembling one.
  if (!placement) {
    let rootReal = projectsRoot();
    try { rootReal = await fs.realpath(rootReal); } catch { /* root may not exist yet */ }
    if (isWithin(rootReal, real)) {
      return { ok: false, code: 'TARGET_ALREADY_MANAGED', reason: `'${real}' contains the projects root '${rootReal}' — adopting it would put every managed project inside one project.` };
    }
    for (const owned of [orchStoreRoot(), localWorktreesRoot(), pluginsRoot()]) {
      let ownedReal = owned;
      try { ownedReal = await fs.realpath(owned); } catch { /* may not exist yet */ }
      if (isWithin(real, ownedReal)) {
        return { ok: false, code: 'TARGET_IS_CC_STATE', reason: `'${real}' is inside '${owned}', which is code-conductor's own state — adopt a directory cc does not manage.` };
      }
    }
  }
  // A path names a tree only together with its machine, (system, remoteId): two
  // targets each hosting `/app` are two trees, so compare the whole triple.
  const wantSystem = placement?.system ?? LOCAL_SYSTEM_ID;
  const wantRemote = placement?.remoteId ?? null;
  for (const p of await listProjects()) {
    if (p.system === wantSystem && p.remoteId === wantRemote && samePath(p.path, real)) {
      return { ok: false, code: 'TARGET_ALREADY_MANAGED', reason: `'${real}' is already adopted as project '${p.name}'${placement ? ` on ${describePlacement(placement)}` : ''}.` };
    }
  }

  // NOT A REPO IS NOT A REFUSAL: a plain directory is an adoptable non-git
  // project.
  //
  // TWO PROBES, AND THE ORDER IS LOAD-BEARING. Each answers ONE question:
  //
  //   rev-parse --show-toplevel --show-cdup
  //                    its EXIT answers "which work tree claims `real`?"; a
  //                    failure says only "none does", equally true of a plain
  //                    directory, a git dir with no work tree, and a system with
  //                    no `git` binary. Its `--show-cdup` line is empty exactly
  //                    when `real` is that work tree's root; decide from that,
  //                    never from the printed absolute toplevel, which a
  //                    System's git may spell in a form cc does not hold. (A git
  //                    dir outside its work tree prints an absolute cdup, so it
  //                    refuses too.)
  //   --git-dir        "is there a git dir at or above `real`?", asked ONLY on
  //                    that failure, where it separates those three.
  //
  // Do not merge or reorder them: the common repo-root path then costs one exec,
  // and a system with no git fails BOTH and lands in the allow branch, the case
  // this check exists to admit.
  //
  // REASON FROM THOSE TWO MEANINGS, never from a table of shapes and exit codes:
  // which shape lands in which branch is git's business and it moves (a
  // submodule's git dir ANSWERS `--show-toplevel`, and so refuses as
  // TARGET_INSIDE_REPO).
  //
  // `isGitRepo()` walks UP, so it cannot answer the FIRST question. Using it for
  // the second is sound only because no work tree answered for `real`, so the
  // walk cannot turn up a work tree.
  //
  // Git refusing the repo on ownership answers neither question, and reading it
  // as "no repo" would adopt a foreign-owned repo as a plain directory and write
  // into it, so it is a refusal of its own, carrying git's fix.
  const { runGit, isGitRepo, isGitOwnershipRefusal } = await import('./worktrees.ts');
  let top: Awaited<ReturnType<typeof runGit>>;
  let bareOrGitDir = false;
  try {
    top = await runGit(system, real, ['rev-parse', '--show-toplevel', '--show-cdup']);
    if (top.code !== 0) bareOrGitDir = await isGitRepo(system, real);
  } catch (e) {
    if (!isGitOwnershipRefusal(e)) throw e;
    return { ok: false, code: 'TARGET_DUBIOUS_OWNERSHIP', reason: errMsg(e) };
  }
  const isGit = top.code === 0;
  if (isGit) {
    const [printedTop, cdup] = revParseLines(top.stdout);
    if (cdup !== '') {
      // The toplevel as cc spells it, so the user can adopt it next: the cdup
      // resolved from `real`. A foreign absolute cdup resolves to nothing that
      // exists, and then the message names what git printed.
      let shown = printedTop ?? '';
      if (cdup !== undefined) {
        try { shown = await system.realpath(path.resolve(real, cdup)); } catch { /* name what git printed */ }
      }
      return {
        ok: false, code: 'TARGET_INSIDE_REPO',
        reason: `'${real}' is inside the git repository whose toplevel is '${shown}' — adopt that instead.`,
      };
    }
  } else if (bareOrGitDir) {
    // A repository cc cannot host a project in. Adopting a `.git` would write cc's
    // files into the internals of an enclosing repo the user never chose. A bare
    // repo reports `isGitRepo: true`, promising a git surface, while `git status`
    // fails in it (`dirtyUnknown`).
    return {
      ok: false, code: 'TARGET_NO_WORK_TREE',
      reason: `'${real}' is a git directory with no work tree (a bare repository, or a repo's own '.git') — adopt a work tree instead.`,
    };
  }

  const location: ProjectLocation = placement
    ? { kind: 'remote', system: placement.system, remoteId: placement.remoteId, path: real }
    : { kind: 'local', path: real };

  let heldRecord: ProjectRecord | null;
  try { heldRecord = await readProjectRecord(name); }
  catch (e) {
    return {
      ok: false, code: 'PROJECT_EXISTS',
      reason: `project '${name}' already exists but its record could not be read (${errMsg(e)}) — `
        + `delete it to unregister the name, or pick another name.`,
    };
  }
  if (heldRecord) {
    const verdict = await heldRecordVerdict(name, heldRecord);
    if (verdict === 'resolves') {
      return { ok: false, code: 'PROJECT_EXISTS', reason: `project '${name}' already exists at ${heldRecord.location.path}.` };
    }
    if (verdict === 'undecidable') {
      return {
        ok: false, code: 'PROJECT_EXISTS_UNRESOLVABLE',
        reason: `project '${name}' already exists at ${heldRecord.location.path}, and cc could not ask its `
          + `system whether that is still there — so it cannot tell a moved project from a machine that is `
          + `merely down. Fix the system, or delete the project to unregister the name.`,
      };
    }
    if (staleAction === null) {
      return {
        ok: false, code: 'PROJECT_EXISTS_STALE',
        reason: `project '${name}' is registered at ${heldRecord.location.path}, which no longer exists. `
          + `Pass onStaleRecord:'relocate' to repoint it at '${real}' and keep its stored state, or `
          + `onStaleRecord:'replace' to discard that state and register '${real}' afresh.`,
        heldPath: heldRecord.location.path,
        discards: await staleDiscards(name),
      };
    }
    if (staleAction === 'relocate') {
      // A WORKTREE ON A SYSTEM RE-DERIVES ITS PATH FROM ITS PARENT'S, and the
      // checkout does not move. `worktreePathFor` derives a LOCAL checkout from
      // cc's own `.worktrees` root, so the derivation is safe only when BOTH ends
      // of the relocation are local. Otherwise stored and derived paths can
      // diverge permanently, and the transcript guard, which re-derives, stops
      // covering the real checkout. Remote to local is worse still: the repair
      // below would run `git worktree repair` through cc's own handle on another
      // machine's paths, and rewrite `parentPath` to a tree neither the checkout
      // nor its gitdir is under.
      //
      // Do not narrow this to a system with no `worktreesDir`: that setting can
      // be cleared later, and the divergence would appear over a move nothing
      // refused. `'replace'` needs no such guard: it discards the registrations.
      if (heldRecord.location.kind !== 'local' || location.kind !== 'local') {
        const { registeredWorktreeNames } = await import('./worktrees.ts');
        const held = await registeredWorktreeNames(name);
        if (held.length > 0) {
          return {
            ok: false, code: 'PROJECT_PLACEMENT_IN_USE',
            reason: `project '${name}' cannot be relocated while it has ${held.length} registered `
              + `worktree(s): ${held.join(', ')}. A worktree on a system re-derives its path from this `
              + `project's, and its checkout does not move — delete them first, or pass `
              + `onStaleRecord:'replace' to discard them along with the rest of its stored state.`,
          };
        }
      }
      // The transcript-key guard, made here because this path cannot go through
      // `registerProject`: the name is held by the record being repointed. The
      // duplicate-target loop above matches only the same machine and path, and
      // `encodeCwd` folds `/` and `-` alike, so two projects could interleave
      // sessions in one CLI transcript directory. `transcriptCwdCollision` skips
      // the candidate's own identity, so the stale record cannot refuse its own
      // relocation. Pass BOTH system and remoteId: without the target the
      // candidate is compared against the provider's DEFAULT target's directory.
      const why = await projectKeyCollisionReason(
        location.kind === 'remote' ? location.system : LOCAL_SYSTEM_ID,
        location.kind === 'remote' ? location.remoteId : null,
        name, real);
      if (why) return { ok: false, code: 'TRANSCRIPT_DIR_COLLISION', reason: why };
      await writeProjectRecord(name, { location });
      // Its worktrees' back-references name the old path, in both directions.
      // Non-fatal: the record is already written, so a throw would answer 500 for a
      // relocation that succeeded, and the retry would get PROJECT_EXISTS.
      try {
        const { repairWorktreesAfterProjectMove } = await import('./worktrees.ts');
        await repairWorktreesAfterProjectMove(name);
      } catch (e) {
        console.warn(`adoptProject: '${name}' was relocated to '${real}', but its worktree `
          + `back-references could not be repaired: ${errMsg(e)}`);
      }
      const delivered = await deliverAdopted(name, real, system, isGit, selection);
      return { ok: true, name, path: real, system: location.kind === 'remote' ? location.system : LOCAL_SYSTEM_ID, remoteId: placement?.remoteId ?? null, ...delivered };
    }
    // This drops locked worktrees' registrations too, deliberately: the lock
    // guards branches against being landed or destroyed, and this touches no
    // branch, checkout or commit — only cc's records of them.
    await removeProjectStoreDir(name);
  }

  try {
    await registerProject(name, location);
  } catch (e) {
    // registerProject re-runs the name and transcript-key guards at the write —
    // its refusals are this surface's, in this surface's returned shape.
    const code = (e as { code?: unknown }).code;
    return {
      ok: false,
      code: typeof code === 'string' ? code : 'PROJECT_EXISTS',
      reason: errMsg(e),
    };
  }
  const delivered = await deliverAdopted(name, real, system, isGit, selection);
  return { ok: true, name, path: real, system: location.kind === 'remote' ? location.system : LOCAL_SYSTEM_ID, remoteId: placement?.remoteId ?? null, ...delivered };
}

// Does the path a held record names still exist? Three answers, because "cc
// could not ask" is not "it is gone": offering relocation on an unreachable
// system would repoint a perfectly good project because a box was down.
async function heldRecordVerdict(
  name: string, record: ProjectRecord,
): Promise<'resolves' | 'stale' | 'undecidable'> {
  const placement = placementOf(name, record.location);
  let system: System;
  try {
    system = placement.system === LOCAL_SYSTEM_ID
      ? localSystem()
      : await systemById(placement.system, placement.remoteId, `project '${name}'`);
  } catch { return 'undecidable'; }
  try {
    const stat = await system.stat(placement.path);
    return stat?.kind === 'dir' ? 'resolves' : 'stale';
  } catch { return 'undecidable'; }
}

// What a 'replace' would throw away with the store subtree. Counts, not names:
// the caller needs to know whether anything is at stake, and the names are one
// `ls` away in a directory the refusal has already located.
async function staleDiscards(name: string): Promise<{ attachments: number; debug: number; worktrees: number }> {
  const count = async (dir: string): Promise<number> => {
    try { return (await fs.readdir(dir)).length; } catch { return 0; }
  };
  const store = projectStoreDir(name);
  return {
    attachments: await count(path.join(store, 'attachments')),
    debug: await count(path.join(store, 'debug')),
    worktrees: await count(path.join(store, 'worktrees')),
  };
}

// Writes the conventions now, so the first write into the user's tree happens in
// the call they authorised. The git wiring goes FIRST, so the exclude entries
// exist before the files land and the tree never reads dirty. Non-fatal: the
// record is what makes the adoption stand, and the boot sweep retries the
// conventions.
async function deliverAdopted(
  name: string, real: string, system: System, isGit: boolean, selection: ProjectConventionSelection,
): Promise<{ worktreeWiring: WorktreeWiring } & GitIdentityFragment> {
  const { wireAdoptedTree } = await import('./adoptWiring.ts');
  const worktreeWiring = await wireAdoptedTree(system, name, real, isGit);
  try {
    const { adoptProjectConventionsMd } = await import('./projectClaudeMd.ts');
    await adoptProjectConventionsMd(name, selection);
  } catch (e) {
    console.warn(`adoptProject: CONVENTIONS.md not written into '${real}': ${errMsg(e)}`);
  }
  let identity: GitIdentityProbe | undefined;
  if (isGit) {
    const { runGit } = await import('./worktrees.ts');
    identity = await probeGitIdentity(system, real, runGit);
  }
  return { worktreeWiring, ...gitIdentityFragment(identity) };
}
