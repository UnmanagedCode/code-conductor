// Ownership of a project's in-tree `CONVENTIONS.md`; src/conventionsImport.ts
// owns how the project imports it. Regeneration touches no git state. It carries
// BOTH convention scopes:
//   - workspace ("applies to every project"), composed unconditionally from the
//     installation-wide selection in <store>/conventions/workspace.json;
//   - project (per-project pick), whose source of truth is line 1 of this very
//     file, a machine-readable marker (MARKER_RE).
//
// The project selection travels WITH the project so any cc instance (a fresh
// install, a moved/renamed project, an import into a different store) can
// regenerate from the file alone; the workspace selection deliberately does NOT
// travel — it is an installation-level choice that must not drift per project.
// Nothing here assumes the project sits under the projects root.
//
// The file is app-owned: cc overwrites it, whatever is in it. No sentinel, no
// backup, no hand-edit detection. The one safety net is a transient-failure
// guard, the only case where regeneration declines to write: see
// ensureProjectConventionsMd.

import path from 'node:path';
import { listProjects, resolveProjectDir } from './projects.ts';
import { composeProjectConventionsBlockWithMeta, getCatalog } from './projectConventions.ts';
import { composeCurrentWorkspace, composeCurrentWorkspaceParts } from './workspaceConventions.ts';
import { ensureProjectConventionsImport } from './conventionsImport.ts';
import { eolOf, firstLine, withEol } from './lineEndings.ts';
import { LOCAL_SYSTEM_ID } from './systems/registry.ts';
import type { System } from './systems/system.ts';
import { skillsOf, type CatalogList } from './fragmentCatalog.ts';
import type { ScopeSkills } from './conventionSkills.ts';
import { httpError } from './httpError.ts';
import { markProjectsChanged, projectsOperation } from './projectsChanged.ts';
import { createKeyedQueue } from './keyedQueue.ts';
import { errCode, errMsg } from '../shared/basics.ts';
import type { ProjectConventionSelection } from '../shared/wireRows.ts';

const CONVENTIONS_FILENAME = 'CONVENTIONS.md';

// Workspace conventions open with an H1 and their sections are H2s; project
// fragments are bare H2s. Concatenated without this separator, project
// conventions would read as workspace ones. Heading only — no prose.
const PROJECT_HEADING = '# Project conventions';

// What a remote project adds to every worker's system prompt. It is here rather
// than in the workspace or conductor scope because it is a fact about THIS
// project's placement, and it must arrive through the channel that already
// reaches a worker on it: this file.
//
// Keep the first sentence: it tells a worker before its first command that the
// tree and `Bash` are on a system other than cc's host. A refusal or the
// discarded-`cd` notice says so only after a call.
//
// The CLI runs chrooted at `${system.path}`, so there is one spelling of one
// file for both its file tools and the shell. Do not add a prohibition on using
// that path, which would forbid the only path that works, or a claim about where
// such a path can APPEAR.
//
// Do not add a "shell state is per agent" sentence: there is no long-lived
// shell, so nothing an agent's command sets reaches ANY later command, its own
// included.
//
// Do not add what reaches the worker at the point of use (the "push what nothing
// volunteers" rule, conventions/workspace/system-prompt-docs.md): that a
// command starts at the project root (cc's notice on a discarded `cd`,
// src/systems/toolRedirect.ts), that `Glob`/`Grep` are gone (the tool
// registry), that a file tool reaches the system only under the mirror root (the
// refusal), or that a write-back failed (the note on the tool result).
function systemDisclosure(system: { id: string; path: string }): string {
  return `# System\n\n`
    + `This project's tree is at \`${system.path}\` on system \`${system.id}\`, where \`Bash\` commands run. `
    + `That is also this session's working directory, so every tool names a file by the same path — `
    + `there is no second, local spelling of it.\n`;
}

// The disclosure argument for a project being CREATED on a system, from the two
// request fields that name its placement. One helper rather than the same
// `id === LOCAL_SYSTEM_ID ? null : …` ternary at each creation surface, which
// is exactly the shape that drifts.
export function placementDisclosure(system: unknown, systemPath: unknown): { id: string; path: string } | null {
  if (typeof system !== 'string' || !system || system === LOCAL_SYSTEM_ID) return null;
  if (typeof systemPath !== 'string' || !systemPath) return null;
  return { id: system, path: systemPath };
}

// Line-1 marker: `<!-- cc:conventions <inner> -->`. An empty inner is unset,
// exactly NONE_TOKEN is none, anything else is a comma-separated slug list.
// Slugs are comma-safe and can never be NONE_TOKEN: a convention slug is
// SLUG_RE (src/identifiers.ts), or a plugin's `<plugin-id>/<slug>` of two of
// them, and neither starts with `:`.
const MARKER_RE = /^<!-- cc:conventions ?(.*?) ?-->$/;
export const NONE_TOKEN = ':none';

export type { ProjectConventionSelection } from '../shared/wireRows.ts';

export function slugsOf(sel: ProjectConventionSelection): string[] {
  return sel.mode === 'selected' ? sel.slugs : [];
}

// A slug list as a selection: no slugs is unset, never none.
export function slugSelection(slugs: string[]): ProjectConventionSelection {
  return slugs.length ? { mode: 'selected', slugs } : { mode: 'unset' };
}

interface RegenerateLog {
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export function conventionsTargetPath(projectPath: string): string {
  return path.join(projectPath, CONVENTIONS_FILENAME);
}

export function buildMarker(sel: ProjectConventionSelection): string {
  if (sel.mode === 'unset') return '<!-- cc:conventions -->';
  return `<!-- cc:conventions ${sel.mode === 'none' ? NONE_TOKEN : sel.slugs.join(',')} -->`;
}

// Visible in-body note naming marker slugs that don't resolve locally. This is
// system-prompt text for every worker in the project, so it states only what
// an agent can't otherwise tell — the document is incomplete, and which slug
// is missing — no mechanics, no rationale, no imperative. Slugs keep marker
// order. The note can never be mistaken for the marker (always line 1) or for
// leftover content (the whole body is discarded before recomposition — see
// ensureProjectConventionsMd), so nothing more needs to be said here.
function unresolvedNote(missing: string[]): string {
  return `> Convention unavailable: ${missing.map(s => `\`${s}\``).join(', ')}.`;
}

// Parse the first line of a CONVENTIONS.md: its selection if it is a marker,
// else null (not our file / grandfathered). Only the exact NONE_TOKEN inner is
// none — a hand-edited `:none,foo` is a selection whose `:none` slug resolves
// to nothing.
export function parseMarker(firstLine: string | null | undefined): ProjectConventionSelection | null {
  const m = MARKER_RE.exec(firstLine ?? '');
  if (!m) return null;
  const inner = m[1].trim();
  if (inner === NONE_TOKEN) return { mode: 'none' };
  return slugSelection(inner.split(',').map(s => s.trim()).filter(Boolean));
}

// The project selection a CONVENTIONS.md holding `existing` (null: absent)
// regenerates with — its line-1 marker's, else unset. Also how
// src/conventionsCheckout.ts derives the marker cc would write from HEAD's copy.
export function selectionOf(existing: string | null): ProjectConventionSelection {
  return (existing === null ? null : parseMarker(firstLine(existing))) ?? { mode: 'unset' };
}

// The selection a PUT body field names, or a 400. `allowRepeats` is for
// `expected`, which mirrors a marker verbatim and a marker may repeat a slug.
export function selectionInput(v: unknown, field: string, { allowRepeats }: { allowRepeats: boolean }): ProjectConventionSelection {
  const mode = typeof v === 'object' && v !== null ? (v as { mode?: unknown }).mode : undefined;
  if (mode !== 'unset' && mode !== 'none' && mode !== 'selected') {
    throw httpError(400, `${field}.mode must be one of 'unset', 'none', 'selected'`);
  }
  if (mode !== 'selected') {
    if ('slugs' in (v as object)) {
      throw httpError(400, `${field} of mode '${mode}' carries no slugs`, { code: 'CONVENTIONS_NONE_WITH_SLUGS' });
    }
    return { mode };
  }
  const slugs = (v as { slugs?: unknown }).slugs;
  if (!Array.isArray(slugs) || slugs.length === 0 || !slugs.every(s => typeof s === 'string')) {
    throw httpError(400, `${field}.slugs must be a non-empty array of slug strings (use mode 'unset' or 'none' for no slugs)`);
  }
  if (!allowRepeats && new Set(slugs).size !== slugs.length) throw httpError(400, `${field}.slugs must not repeat a slug`);
  return { mode: 'selected', slugs };
}

// The selection a project is created with, from the create body's
// `conventions` and `noProjectConventions` (POST /api/projects and the
// create_project tool). Omitting both, or `conventions: []`, is unset; only
// the flag is none.
export function creationSelection({ conventions, noProjectConventions }: { conventions?: unknown; noProjectConventions?: unknown }): ProjectConventionSelection {
  if (conventions !== undefined && !(Array.isArray(conventions) && conventions.every(s => typeof s === 'string'))) {
    throw httpError(400, 'conventions must be an array of slug strings');
  }
  if (noProjectConventions !== undefined && typeof noProjectConventions !== 'boolean') {
    throw httpError(400, 'noProjectConventions must be a boolean');
  }
  const slugs = (conventions ?? []) as string[];
  if (noProjectConventions === true) {
    if (slugs.length) {
      throw httpError(400, 'noProjectConventions cannot be combined with conventions', { code: 'CONVENTIONS_NONE_WITH_SLUGS' });
    }
    return { mode: 'none' };
  }
  return slugSelection(slugs);
}

// Full CONVENTIONS.md document for a project selection.
// `missing` (marker slugs that don't resolve here) is kept in the MARKER but
// contributes a visible note instead of a body. Unknown slug outside `missing`
// → 400 (via composeProjectConventionsBlockWithMeta); callers at project
// creation rely on that.
// Also returns the project catalog's `degraded` flag, off the read the block
// composition already makes, for a caller that has a policy for it. The
// WORKSPACE block can never be the degraded one (no extraProvider — see
// src/workspaceConventions.ts), so the flag comes from the project block alone.
export async function composeProjectConventionsDocWithMeta(
  selection: ProjectConventionSelection,
  { missing = [], system = null }: { missing?: string[]; system?: { id: string; path: string } | null } = {},
): Promise<{ text: string; degraded: boolean }> {
  const marker = buildMarker(selection);
  const workspace = await composeCurrentWorkspace();          // ends with '\n'
  const gone = new Set(missing);
  const { text: body, degraded } = await composeProjectConventionsBlockWithMeta(slugsOf(selection).filter(s => !gone.has(s)));
  const note = gone.size ? `${unresolvedNote(missing)}\n` : '';
  const project = (note || body)
    ? `\n${PROJECT_HEADING}\n${note ? `\n${note}` : ''}${body}`
    : '';
  // FIRST, above the conventions: it frames how every instruction below is
  // carried out, and a worker that reads it late has already run a command.
  const placement = system ? `${systemDisclosure(system)}\n` : '';
  return { text: `${marker}\n\n${placement}${workspace}${project}`, degraded };
}

// The document alone. Every caller that has no policy for a degraded catalog
// takes this one, and a caller that does takes the WithMeta form above rather
// than reading the catalog a second time.
export async function composeProjectConventionsDoc(
  selection: ProjectConventionSelection,
  opts: { missing?: string[]; system?: { id: string; path: string } | null } = {},
): Promise<string> {
  return (await composeProjectConventionsDocWithMeta(selection, opts)).text;
}

async function readExisting(system: System, target: string): Promise<string | null> {
  try { return await system.readFile(target); }
  catch (e) { if (errCode(e) !== 'ENOENT') throw e; return null; }
}

// The skill parts a NON-conductor session launched at `cwd` is owed: those of
// the conventions whose inline parts its `CONVENTIONS.md` carries. Read through
// the session's System, so a remote project's file is the one consulted.
//   - no CONVENTIONS.md → no skills (no inline part is in force either);
//   - otherwise the live workspace selection's skills, plus the project skills
//     of the file's line-1 marker slugs, resolved off ONE catalog read. A slug
//     the catalog lacks is skipped, as the document's `missing` set is.
// Read failures other than ENOENT propagate.
export async function projectSessionConventionSkills(system: System, cwd: string): Promise<ScopeSkills[]> {
  const existing = await readExisting(system, conventionsTargetPath(cwd));
  if (existing === null) return [];
  const workspace = await composeCurrentWorkspaceParts();
  const catalog = await getCatalog();
  return [
    { scope: 'workspace', skills: workspace.skills },
    { scope: 'project', skills: skillsOf(catalog, slugsOf(selectionOf(existing))) },
  ];
}

interface WriteOptions { log?: RegenerateLog; announce?: boolean }

type WriteResult =
  | { skipped: 'no-project' }
  | { skipped: 'catalog-degraded'; missing: string[] }
  | { path: string; regenerated: true; missing: string[] };

// Regenerate one project's CONVENTIONS.md: the workspace block always, plus
// whatever the file's own marker selects for the project scope.
// The ONLY decline for an existing project: a marker slug is unresolvable AND
// the catalog is degraded (can't tell "gone" from "temporarily unreachable").
// It freezes the WHOLE file, workspace block included. Otherwise the old body is
// discarded and the file recomposed; no file, a non-marker line 1 and a
// zero-slug marker all mean unset.
// Also ensures the project imports it (ensureProjectConventionsImport) on every
// non-declining run, since a project can appear at any time (a repo dropped into
// the projects root).
// `announce: false` leaves the changed-project signal to the caller.
export async function ensureProjectConventionsMd(projectName: string, { log, announce }: WriteOptions = {}): Promise<WriteResult> {
  return writeProjectConventions(projectName, current => current, { log, announce });
}

// Adopt's write: a given selection replaces the file's marker; unset keeps the file's own, as ensureProjectConventionsMd does.
export function adoptProjectConventionsMd(projectName: string, selection: ProjectConventionSelection, { log }: { log?: RegenerateLog } = {}): Promise<WriteResult> {
  return writeProjectConventions(projectName, current => (selection.mode === 'unset' ? current : selection), { log });
}

// THE writer of a project's CONVENTIONS.md, shared by the sweep (which keeps
// the file's own selection) and the edit (which replaces it). `choose` maps the
// file's current selection to the one to write, given the catalog this write
// resolves against; it may throw to refuse, before anything is written.
//
// Writes to one project run one at a time (withProjectLock): a sweep that read
// the old marker must not land after an edit and write it back.
function writeProjectConventions(
  projectName: string,
  choose: (current: ProjectConventionSelection, catalog: CatalogList) => ProjectConventionSelection,
  opts: WriteOptions = {},
): Promise<WriteResult> {
  return withProjectLock(projectName, () => writeUnlocked(projectName, choose, opts));
}

// Each project's queue of CONVENTIONS.md writes, in this process.
const withProjectLock = createKeyedQueue();

async function writeUnlocked(
  projectName: string,
  choose: (current: ProjectConventionSelection, catalog: CatalogList) => ProjectConventionSelection,
  { log, announce = true }: WriteOptions,
): Promise<WriteResult> {
  const projects = await listProjects();
  if (!projects.some(p => p.name === projectName)) return { skipped: 'no-project' };
  // cc writes INSIDE a project tree here, so read and write through the
  // project's system, never with a bare fs call.
  //
  // resolveProjectDir, NOT resolveSystem: this needs a PATH as much as a handle,
  // and it takes both from one record read. Do not use the listing row's path:
  // it is empty when cc cannot read the record, and composes to a bare filename,
  // which a System refuses (requireAbsolute, src/systems/system.ts).
  // readProjectRecord (src/projectRecord.ts) is what refuses a record with no
  // path.
  const resolved = await resolveProjectDir(projectName);
  if (!resolved) return { skipped: 'no-project' };
  const { path: projPath, system } = resolved;
  const target = conventionsTargetPath(projPath);

  const existing = await readExisting(system, target);
  const catalog = await getCatalog();
  const selection = choose(selectionOf(existing), catalog);

  // Resolve against the local catalog. Unresolvable slugs (a custom convention
  // absent on this instance, a disabled/absent plugin, a retired seed) stay in
  // the marker — so the text returns verbatim if they do — but drop out of the
  // body in favour of a visible note. The resolvable ones refresh normally.
  const bySlug = new Map(catalog.map(e => [e.slug, e]));
  const missing = slugsOf(selection).filter(s => !bySlug.has(s));
  // A degraded catalog (see CatalogList) can't tell "genuinely gone" from
  // "temporarily unreachable" for a slug it's about to drop. Degradation only
  // ever OMITS catalog entries — it never alters the body of one that's still
  // present — so it matters only when `missing` is non-empty here: otherwise the
  // composed output is identical to what a healthy catalog would produce, and
  // declining the write would freeze a project over a failure that has nothing
  // to do with it.
  if (catalog.degraded && missing.length > 0) {
    if (log?.log) log.log(`CONVENTIONS.md left as-is for '${projectName}': catalog degraded, unresolvable ${missing.join(', ')}`);
    return { skipped: 'catalog-degraded', missing };
  }

  await ensureProjectConventionsImport(system, projPath);
  const content = await composeProjectConventionsDoc(selection, {
    missing,
    // `resolved.path` IS the path on the system for a remote project, and null
    // placement for a local one — so a local project's document is unchanged.
    system: system.id === LOCAL_SYSTEM_ID ? null : { id: system.id, path: projPath },
  });
  await system.writeFile(target, withEol(content, eolOf(existing)));
  // The listing reports each project's selection (GET /api/projects).
  if (announce) markProjectsChanged(projectName);
  if (log?.log) {
    log.log(missing.length
      ? `CONVENTIONS.md regenerated without unresolvable ${missing.join(', ')}: ${target}`
      : `CONVENTIONS.md regenerated: ${target}`);
  }
  return { path: target, regenerated: true, missing };
}

// Replace a project's selection (the sidebar's Edit conventions…) with any of
// the three states; a `selected` one is written verbatim, in request order.
// `expected` is the selection the caller last saw: a file whose selection has
// changed since — another mode, or other slugs — is refused 409, so a stale
// dialog cannot drop a slug written meanwhile nor confuse unset with none. A
// slug the catalog lacks can only be KEPT from the current marker, never
// introduced (400), and keeping one while the catalog is degraded is refused
// 503, as the sweep declines it; unset and none keep no slug, so never 503.
export async function setProjectConventions(
  projectName: string,
  selection: ProjectConventionSelection,
  expected: ProjectConventionSelection,
  { log }: { log?: RegenerateLog } = {},
): Promise<{ ok: true; path: string; selection: ProjectConventionSelection; unresolved: string[] }> {
  const r = await writeProjectConventions(projectName, (current, catalog) => {
    if (!sameSelection(current, expected)) {
      throw httpError(409, `the conventions of '${projectName}' changed since they were read: now ${describe(current)}`);
    }
    const known = new Set([...catalog.map(e => e.slug), ...slugsOf(current)]);
    const unknown = slugsOf(selection).find(s => !known.has(s));
    if (unknown !== undefined) throw httpError(400, `unknown convention slug '${unknown}'`);
    return selection;
  }, { log });
  if ('regenerated' in r) return { ok: true, path: r.path, selection, unresolved: r.missing };
  if (r.skipped === 'no-project') throw httpError(404, `project '${projectName}' not found`);
  throw httpError(503,
    `the convention catalog is incomplete, so ${r.missing.join(', ')} cannot be told apart from a removed `
    + `convention; CONVENTIONS.md was left as it is. Uncheck ${r.missing.length > 1 ? 'them' : 'it'} or try again later.`,
    { code: 'CONVENTIONS_CATALOG_DEGRADED' });
}

function sameSelection(a: ProjectConventionSelection, b: ProjectConventionSelection): boolean {
  if (a.mode !== 'selected' || b.mode !== 'selected') return a.mode === b.mode;
  return a.slugs.length === b.slugs.length && a.slugs.every((s, i) => s === b.slugs[i]);
}

function describe(sel: ProjectConventionSelection): string {
  if (sel.mode === 'selected') return sel.slugs.join(', ');
  return sel.mode === 'none' ? 'no project conventions (chosen)' : 'unset';
}

// Boot / post-mutation fan-out over every project. Per-project try/catch so one
// bad project can't abort the sweep. `.conduct` is excluded by listProjects().
// One `projects` hint for the whole sweep (src/projectsChanged.ts).
export async function regenerateAllProjectConventions({ log }: { log?: RegenerateLog } = {}): Promise<Array<{ name: string; [key: string]: unknown }>> {
  return projectsOperation(async () => {
    const projects = await listProjects();
    const results: Array<{ name: string; [key: string]: unknown }> = [];
    for (const p of projects) {
      try { results.push({ name: p.name, ...(await ensureProjectConventionsMd(p.name, { log })) }); }
      catch (e) {
        if (log?.warn) log.warn(`CONVENTIONS.md regenerate failed for '${p.name}': ${errMsg(e)}`);
        results.push({ name: p.name, error: errMsg(e) });
      }
    }
    return results;
  });
}
