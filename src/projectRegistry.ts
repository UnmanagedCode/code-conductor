// The project registry: name → record resolution, the project listing, the
// record writers and the workspace registry. src/projects.ts imports it and
// re-exports its public names, so it must never import src/projects.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpError } from './httpError.ts';
import { jsonDocument } from './jsonDocument.ts';
import { markProjectsChanged, projectsOperation } from './projectsChanged.ts';
import { orchStoreRoot } from './storeRoot.ts';
import {
  NAME_RE, validateName, recordFile, readProjectRecord,
  type ProjectLocation, type ProjectRecord,
} from './projectRecord.ts';
import { CONDUCT_PROJECT_NAME, LOCAL_SYSTEM_ID, localSystem, placementOf, systemById } from './systems/registry.ts';
import { writeFileAtomic } from './systems/localSystem.ts';
import type { System } from './systems/system.ts';
import type { ProjectInfo } from '../shared/wireRows.ts';
import { samePath } from './platform/index.ts';
import { errCode, errMsg, isRecord } from '../shared/basics.ts';

// The conductor's own repo root — one level up from src/, unlike
// DEFAULT_PROJECTS_ROOT (src/storeRoot.ts) which goes two levels up to the *parent* of
// the repo (where sibling projects, including this one, live).
const SELF_PROJECT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

// Workspace names must be safe as path segments, and bounded (the UI and the
// error text depend on it). Unlike NAME_RE, the first character excludes `.`:
// NAME_RE admits `.hidden` only because `.conduct` is a real project name; do
// NOT loosen this regex to match it.
const WORKSPACE_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,39}$/;



// The conductor's own running checkout dir (the dir holding server.ts /
// package.json). Exposed so the plugin supervisor can hand it to backends as
// CONDUCTOR_PROJECT_DIR — they surface the conductor as an app even when its
// checkout isn't under projectsRoot().
export function selfProjectDir(): string {
  return SELF_PROJECT_DIR;
}

// validateName for an argument that ADDRESSES an existing project (the MCP
// tools' `project`): a regex failure also names the valid form. validateName
// stays neutral because it also guards names being created. Dot-only names pass
// the regex, so the final call is what refuses them.
export function validateProjectRef(name: string): string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw httpError(400, `invalid project name ${JSON.stringify(name)} — pass the project's NAME as list_projects prints it (^[a-zA-Z0-9._-]+$), not its path`);
  }
  return validateName(name);
}

// What the resolver hands back: where the project's tree is, and — threaded
// through every operation on that tree — the System it lives on.
export interface ResolvedProjectDir {
  path: string;
  system: System;
}

// THE resolver every project path in the app comes from: ONE record read, no
// filesystem probing, so a vanished or unreachable tree can still be
// unregistered instead of reading as a project that never existed.
//
// `adoptProject` stores a LOCAL record's `path` as the target's REALPATH, and
// that is load-bearing: the Claude CLI encodes its session dir
// (`~/.claude/projects/<encoded-cwd>/`) from `getcwd()`, always the realpath, so
// encodeCwd() must be fed the same string or every resume looks in the wrong
// directory. Claude Code's `CLAUDE.md` upward walk follows the realpath too, and
// neither has an env lever. Not every LOCAL `path` is a realpath, though: the
// other creation paths store one under projectsRoot(), in that function's
// spelling, which POSIX does not resolve.
//
// A malformed record THROWS (500, never 404): see readProjectRecord.
export async function resolveProjectDir(name: string): Promise<ResolvedProjectDir | null> {
  const record = await readProjectRecord(name);
  if (!record) return null;
  const placement = placementOf(name, record.location);
  return {
    path: placement.path,
    system: placement.system === LOCAL_SYSTEM_ID
      ? localSystem()
      : await systemById(placement.system, placement.remoteId, `project '${name}'`),
  };
}

// A CACHE KEY, not an answer: a string that changes whenever a project's
// placement changes. It must not reach a System or throw: the plugin catalog's
// per-compose freshness check (src/plugins/contributions.ts) calls it, and a
// version that resolved the system would throw on every compose while a box was
// down, leaving that catalog permanently degraded. Being lossy is safe here and
// nowhere else: a wrong token only costs a recomputation, which runs the real,
// refusing resolution.
export async function placementToken(name: string): Promise<string> {
  let record: ProjectRecord | null;
  try { record = await readProjectRecord(name); }
  catch { return `${LOCAL_SYSTEM_ID}\0\0unreadable`; }
  if (!record) return `${LOCAL_SYSTEM_ID}\0\0gone`;
  const p = placementOf(name, record.location);
  return `${p.system}\0${p.remoteId ?? ''}\0${p.path}`;
}

// resolveProjectDir for the LISTINGS: a refusal is a value, so one bad entry
// never takes the page down. It deliberately catches everything, not only the
// refusals.
export async function tryResolveProject(
  name: string,
): Promise<{ system: System | null; unreachable: string | null }> {
  try {
    const resolved = await resolveProjectDir(name);
    return { system: resolved?.system ?? localSystem(), unreachable: null };
  } catch (e) {
    return { system: null, unreachable: e instanceof Error ? e.message : String(e) };
  }
}

// Why `name` is taken, or null when it is free. A name with a record is held
// even when the record is unreadable: the repair is to delete the project.
export async function heldNameReason(name: string): Promise<string | null> {
  let held: ProjectRecord | null;
  try { held = await readProjectRecord(name); }
  catch (e) {
    return `project '${name}' already exists but its record could not be read (${errMsg(e)}) — `
      + `delete it to unregister the name, or pick another name.`;
  }
  return held ? `project '${name}' already exists at ${held.location.path}.` : null;
}

// Derived from the STORE only: a directory under the projects root is no project
// without a record, so the root can hold grouping directories, `.worktrees/` and
// `.plugins/`.
export async function listProjects(
  { includeConduct = false }: { includeConduct?: boolean } = {},
): Promise<ProjectInfo[]> {
  const projectsDir = path.join(orchStoreRoot(), 'projects');
  let names: string[];
  try { names = (await fs.readdir(projectsDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name); }
  catch (e) { if (errCode(e) === 'ENOENT') return []; throw e; }
  const out: ProjectInfo[] = [];
  for (const name of names) {
    // A hand-made directory under an unusable name has no project behind it.
    try { validateName(name); } catch { continue; }
    // `.conduct` is where conductor sessions run, not a project anyone browses.
    // The session-locating callers opt back in rather than re-synthesising it.
    if (name === CONDUCT_PROJECT_NAME && !includeConduct) continue;
    let record: ProjectRecord | null;
    try { record = await readProjectRecord(name); }
    catch (e) {
      // The row must not vanish: its name is known without parsing the file,
      // and an invisible project is an undeletable one.
      out.push({
        name, path: '', workspace: null,
        system: LOCAL_SYSTEM_ID, remoteId: null, degraded: errMsg(e),
      });
      continue;
    }
    // A store directory left behind by a deleted project (attachments, debug
    // captures) holds no record and is not a registration.
    if (!record) continue;
    const placement = placementOf(name, record.location);
    out.push({
      name, path: placement.path, workspace: record.workspace,
      system: placement.system, remoteId: placement.remoteId,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// The listProjects() entry that IS this running conductor install, compared by
// realpath so a symlinked checkout matches. Null when no listed project is it,
// e.g. when running from an unmerged worktree: callers must then skip silently,
// never guess which project is self.
export async function findSelfProject(selfDir: string = SELF_PROJECT_DIR): Promise<ProjectInfo | null> {
  let selfReal: string;
  try { selfReal = await fs.realpath(selfDir); } catch { return null; }
  for (const p of await listProjects()) {
    // A row the resolver refuses has no system to ask. The catch below is for a
    // vanished target, not for this.
    const { system } = await tryResolveProject(p.name);
    if (!system || !p.path) continue;
    let real: string;
    try { real = await system.realpath(p.path); } catch { continue; }
    if (samePath(real, selfReal)) return p;
  }
  return null;
}

// Boot seed: put the conductor's own project into `workspaceName` while it is
// assigned to none; an assigned one is never moved. Returns the project's name,
// or null if nothing was done.
export async function ensureSelfProjectWorkspace(workspaceName: string, selfDir: string = SELF_PROJECT_DIR): Promise<string | null> {
  const self = await findSelfProject(selfDir);
  if (!self || self.workspace != null) return null;
  await writeProjectMeta(self.name, { workspace: workspaceName });
  await addWorkspace(workspaceName);
  return self.name;
}

// Also validates the EXISTING name in removeWorkspace and renameWorkspace. So
// tightening WORKSPACE_RE would strand a workspace stored under a now-invalid
// name: the API could neither delete nor rename it, and recovery is hand-editing
// `<store>/workspaces.json` and the `workspace` field of each member's
// `<store>/projects/<name>/project.json`.
function validateWorkspace(workspace: unknown): string | null {
  if (workspace === null) return null;
  if (typeof workspace !== 'string') {
    throw httpError(400, 'workspace must be a string or null');
  }
  const trimmed = workspace.trim();
  if (trimmed === '') return null;
  if (!WORKSPACE_RE.test(trimmed)) {
    throw httpError(400, 'invalid workspace name (1–40 chars; letters, digits, `.`, `_`, `-` only, and cannot start with `.`)');
  }
  return trimmed;
}





// Which projects name a NON-LOCAL system, grouped by system id. Each entry
// carries its TARGET: one system can serve many targets, and the project name
// alone does not say which.
export async function projectsBySystem(): Promise<Record<string, Array<{ name: string; remoteId: string | null }>>> {
  const out: Record<string, Array<{ name: string; remoteId: string | null }>> = {};
  for (const { name, system, remoteId, degraded } of await listProjects()) {
    if (degraded || system === LOCAL_SYSTEM_ID) continue;
    (out[system] ??= []).push({ name, remoteId });
  }
  return out;
}

// Write the project's workspace. Atomic rename to avoid torn reads if the
// process dies mid-write. Existence-checked: a record is never MADE by a
// workspace assignment — registerProject is the only thing that mints one.
export async function writeProjectMeta(
  name: string,
  patch: { workspace?: string | null },
): Promise<ProjectRecord> {
  validateName(name);
  await getProject(name);
  return writeProjectRecord(name, patch);
}

// The record write. Not re-exported by projects.ts, and never unlinks the file: with presence of
// the record as the registration, removing it IS unregistering the project, and
// that is `removeProjectStoreDir`'s job alone.
export async function writeProjectRecord(
  name: string,
  patch: { workspace?: string | null; location?: ProjectLocation },
): Promise<ProjectRecord> {
  const current = await readProjectRecord(name);
  const location = patch.location ?? current?.location;
  if (!location) {
    throw httpError(500, `cannot write a record for project '${name}' without a location`);
  }
  const workspace = 'workspace' in patch
    ? validateWorkspace(patch.workspace)
    : current?.workspace ?? null;
  const next: ProjectRecord = { workspace, location };
  const onDisk: Record<string, unknown> = { ...(workspace ? { workspace } : {}), location };
  await writeFileAtomic(recordFile(name), JSON.stringify(onDisk, null, 2) + '\n');
  // Only a placement decides what the project's tree answers; a workspace does not.
  if (patch.location) markProjectsChanged(name, { reregistered: true });
  else markProjectsChanged();
  return next;
}

// Every path that brings a project into existence comes through here, so a guard
// here is an invariant. validateName admits dot-leading names (`.conduct` is
// one), so without the refusal below `create_project({name:'.worktrees'})` mints
// a project at localWorktreesRoot(): every later worktree is created inside it,
// and deleting it with `deleteDirectory` removes every checkout. `.plugins` is
// the same.
export async function registerProject(name: string, location: ProjectLocation): Promise<ProjectRecord> {
  validateName(name);
  if (name.startsWith('.') && name !== CONDUCT_PROJECT_NAME) {
    throw httpError(400, `invalid project name '${name}' (cannot start with "." — reserved for orchestrator-managed projects)`);
  }
  const held = await heldNameReason(name);
  if (held) throw httpError(409, held, { code: 'PROJECT_EXISTS' });
  const why = await projectKeyCollisionReason(
    location.kind === 'remote' ? location.system : LOCAL_SYSTEM_ID,
    location.kind === 'remote' ? location.remoteId : null,
    name, location.path);
  if (why) throw httpError(409, why, { code: 'TRANSCRIPT_DIR_COLLISION' });
  return writeProjectRecord(name, { location });
}

// ── Workspace registry ────────────────────────────────────────────────
// Membership is stored per project (`workspace` in its record). The names in
// `<store>/workspaces.json` are stored separately, so an empty workspace
// survives its last member leaving.

const workspaceNames = (list: unknown[]): string[] =>
  [...new Set(list.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));

const workspacesStore = jsonDocument<{ workspaces: string[] }>({
  file: () => path.join(orchStoreRoot(), 'workspaces.json'),
  empty: () => ({ workspaces: [] }),
  parse: raw => isRecord(raw) && Array.isArray(raw.workspaces) ? { workspaces: workspaceNames(raw.workspaces) } : null,
  // No names, no file.
  serialize: doc => {
    const workspaces = workspaceNames(doc.workspaces);
    return workspaces.length === 0 ? null : JSON.stringify({ workspaces }, null, 2) + '\n';
  },
  cached: false,
});

export async function listWorkspaces(): Promise<string[]> {
  return workspacesStore.read().workspaces;
}

export interface WorkspaceSummary {
  name: string;
  projectCount: number;
}

export async function summarizeWorkspaces(): Promise<WorkspaceSummary[]> {
  const registered = await listWorkspaces();
  const projects = await listProjects();
  const derived = new Set<string>();
  const counts = new Map<string, number>();
  for (const p of projects) {
    if (p.workspace) {
      derived.add(p.workspace);
      counts.set(p.workspace, (counts.get(p.workspace) ?? 0) + 1);
    }
  }
  const names = [...new Set([...registered, ...derived])].sort((a, b) => a.localeCompare(b));
  return names.map(name => ({ name, projectCount: counts.get(name) ?? 0 }));
}

async function updateWorkspaces<R>(change: (registry: { workspaces: string[] }) => R): Promise<R> {
  const { result, changed } = await workspacesStore.mutate(change);
  // Here, not inside `change`: in the caller's async context, so a
  // projectsOperation() folds it into its one signal.
  if (changed) markProjectsChanged();
  return result;
}

export async function addWorkspace(name: string): Promise<{ added: boolean; name: string }> {
  const v = validateWorkspace(name);
  if (!v) {
    throw httpError(400, 'workspace name is required');
  }
  return updateWorkspaces(registry => {
    if (registry.workspaces.includes(v)) return { added: false, name: v };
    registry.workspaces.push(v);
    return { added: true, name: v };
  });
}

// One `projects` signal for the whole removal, however many members it clears.
export function removeWorkspace(...args: Parameters<typeof removeWorkspaceSteps>) {
  return projectsOperation(() => removeWorkspaceSteps(...args));
}

async function removeWorkspaceSteps(name: string): Promise<{ removed: boolean; name: string; clearedProjects: string[] }> {
  const v = validateWorkspace(name);
  if (!v) {
    throw httpError(400, 'workspace name is required');
  }
  // An unreadable registry refuses here, before any member record is rewritten.
  await updateWorkspaces(() => {});
  const projects = await listProjects();
  const members = projects.filter(p => p.workspace === v).map(p => p.name);
  for (const m of members) {
    try { await writeProjectMeta(m, { workspace: null }); }
    catch (e) { console.warn(`removeWorkspace: failed clearing '${m}': ${errMsg(e)}`); }
  }
  const removed = await updateWorkspaces(registry => {
    const count = registry.workspaces.length;
    registry.workspaces = registry.workspaces.filter(n => n !== v);
    return registry.workspaces.length !== count;
  });
  return { removed: removed || members.length > 0, name: v, clearedProjects: members };
}

// Atomically rename a workspace: rewrite every member project's
// `workspace` field and swap the entry in the registry. One `projects` signal
// for the whole rename.
export function renameWorkspace(...args: Parameters<typeof renameWorkspaceSteps>) {
  return projectsOperation(() => renameWorkspaceSteps(...args));
}

async function renameWorkspaceSteps(oldName: string, newName: string): Promise<{ renamed: boolean; name: string; movedProjects: string[] }> {
  const oldV = validateWorkspace(oldName);
  const newV = validateWorkspace(newName);
  if (!oldV || !newV) {
    throw httpError(400, 'both old and new workspace names are required');
  }
  if (oldV === newV) return { renamed: false, name: newV, movedProjects: [] };
  // Queued, so an unreadable registry refuses as such (not as a 404), before
  // any member record is rewritten.
  await updateWorkspaces(registry => {
    if (!registry.workspaces.includes(oldV)) throw httpError(404, `workspace '${oldV}' not found`);
  });
  const projects = await listProjects();
  const members = projects.filter(p => p.workspace === oldV).map(p => p.name);
  for (const m of members) {
    try { await writeProjectMeta(m, { workspace: newV }); }
    catch (e) { console.warn(`renameWorkspace: failed rewriting '${m}': ${errMsg(e)}`); }
  }
  await updateWorkspaces(registry => {
    registry.workspaces = registry.workspaces.filter(n => n !== oldV).concat(newV);
  });
  return { renamed: true, name: newV, movedProjects: members };
}

// The one implementation behind REST PUT /projects/:name/workspace and MCP
// set_project_workspace: its record write and registry add are one `projects`
// signal. Workspace names are validated in writeProjectMeta.
export function setProjectWorkspace(name: string, workspace: unknown): Promise<{ name: string; workspace: string | null }> {
  return projectsOperation(async () => {
    if (name === CONDUCT_PROJECT_NAME) {
      throw httpError(400, 'the .conduct project cannot be assigned to a workspace');
    }
    const target = workspace === '' || workspace === undefined ? null : workspace;
    const meta = await writeProjectMeta(name, { workspace: target as string | null });
    if (meta.workspace) {
      // The assignment has landed either way, so the call still succeeds.
      try { await addWorkspace(meta.workspace); }
      catch (e) { console.warn(`setProjectWorkspace: '${name}' is assigned to '${meta.workspace}', which was not added to the workspace registry: ${errMsg(e)}`); }
    }
    return { name, workspace: meta.workspace ?? null };
  });
}

// Why registering project `name` would put two places in one CLI transcript
// directory, or null when it would not. A free name can still collide, because
// encodeCwd is lossy (`a.b` and `a_b` encode alike). createWorktree asks
// transcriptCwdCollision itself for worktrees.
//
// Lazy import for the projectRegistry.ts ↔ systems/transcriptKey.ts circular edge:
// that module enumerates places through listProjects, which lives here.
export async function projectKeyCollisionReason(
  systemId: string, remoteId: string | null, name: string, cwd: string,
): Promise<string | null> {
  const { transcriptCollisionReason, transcriptCwdCollision } =
    await import('./systems/transcriptKey.ts');
  const candidate = { project: name, worktree: null, system: systemId, remoteId, cwd };
  const hit = await transcriptCwdCollision(candidate);
  return hit === null ? null : transcriptCollisionReason(`project '${name}'`, candidate, hit);
}

// NOT the serialised project shape: REST and MCP spread ProjectInfo into
// response bodies, so it stays a plain record and the System handle lives here.
export interface ResolvedProject {
  name: string;
  path: string;
  system: System;
}

export async function getProject(name: string): Promise<ResolvedProject> {
  validateName(name);
  const resolved = await resolveProjectDir(name);
  if (!resolved) throw httpError(404, `project '${name}' not found`, { code: 'PROJECT_UNKNOWN' });
  return { name, path: resolved.path, system: resolved.system };
}
