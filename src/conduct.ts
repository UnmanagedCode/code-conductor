// Bootstrap for the hidden `.conduct` project — home of Conductor
// sessions that orchestrate other Claude sessions via MCP. The dir lives
// at `<projectsRoot>/.conduct/` and listProjects() skips it unless a caller
// opts in, so it never appears in the sidebar; the sidebar synthesises a row
// only when a live conductor instance exists.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { projectsRoot, writeFileAtomic, readProjectRecord, registerProject } from './projects.ts';
import { composeCurrentConductParts } from './conductorConventions.ts';
import { composeCurrentWorkspaceParts } from './workspaceConventions.ts';
import { writeConventionSkills } from './conventionSkills.ts';
import { ensureClaudeMdImport } from './conventionsImport.ts';
// The name is homed in the systems registry, which pins this project to the
// local system and must not import this module to do it (see the constant's
// comment there). Re-exported so `.conduct`'s name still comes from here.
import { CONDUCT_PROJECT_NAME, resolveSystem } from './systems/registry.ts';
import { errCode } from '../shared/basics.ts';

export { CONDUCT_PROJECT_NAME };

export function conductProjectPath(): string {
  return path.join(projectsRoot(), CONDUCT_PROJECT_NAME);
}

// "Is this instance a conductor?" — the one predicate, so every consumer asks
// the same question. Conductor-ness is a property of the project: `.conduct` is
// the reserved home of orchestrating sessions and nothing else lives there.
// (Distinct from `conducted`, which marks a WORKER spawned BY a conductor.)
export function isConductorInstance(inst: { project: string } | null | undefined): boolean {
  return !!inst && inst.project === CONDUCT_PROJECT_NAME;
}

// A session's kind: the word the MCP tool audience gates on (`callerKindOf`,
// src/mcp/server.ts) and the one a session's child env carries as
// CC_SESSION_KIND — one function, so the two cannot drift. A section lead is a
// `.conduct` session and reads `conductor`.
export type SessionKind = 'conductor' | 'worker';
export function sessionKindOf(inst: { project: string } | null | undefined): SessionKind {
  return isConductorInstance(inst) ? 'conductor' : 'worker';
}

// Idempotent: ensures the `.conduct` dir exists (it is the cwd of every
// conductor session, so it must be present before spawn) and that its
// `CLAUDE.md` imports the generated role doc. The doc itself is not written
// here (see conductConventionsPath).
//
// Returns {path, created}; `created` means the DIR was created, independent of
// the CLAUDE.md step.
//
// Concurrent callers share one run (the check-then-register below is not
// atomic, and two first-ever creates race on a cold store); a registration lost
// to another process is tolerated once the record resolves.
let ensuring: Promise<{ path: string; created: boolean }> | null = null;
export function ensureConductProject(): Promise<{ path: string; created: boolean }> {
  if (!ensuring) {
    const run = ensureConductProjectOnce();
    const clear = () => { if (ensuring === run) ensuring = null; };
    run.then(clear, clear);
    ensuring = run;
  }
  return ensuring;
}

async function ensureConductProjectOnce(): Promise<{ path: string; created: boolean }> {
  const dir = conductProjectPath();
  let created = false;
  // The projects root itself may not exist yet — nothing else creates it on a
  // cold start now that the project listing is store-derived.
  await fs.mkdir(projectsRoot(), { recursive: true });
  try {
    await fs.mkdir(dir, { recursive: false });
    created = true;
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
  }
  // CHECK, THEN REGISTER — never an unconditional registerProject, which
  // refuses a name it already holds. `.conduct` is a registered project like
  // any other: its record is what makes it resolve, list under
  // `includeConduct`, and take worktree-free session lookups.
  if (await readProjectRecord(CONDUCT_PROJECT_NAME) === null) {
    try {
      await registerProject(CONDUCT_PROJECT_NAME, { kind: 'local', path: dir });
    } catch (e) {
      // Another process registered it between the check and the write.
      if (errCode(e) !== 'PROJECT_EXISTS' || await readProjectRecord(CONDUCT_PROJECT_NAME) === null) throw e;
    }
  }
  // Resolved, not assumed: `.conduct` is PINNED to the local system, so this is
  // the one call that both proves and uses the pin.
  await ensureClaudeMdImport(await resolveSystem(CONDUCT_PROJECT_NAME), dir);
  return { path: dir, created };
}

// Where the composed conductor role doc is written for the CLI to read: an
// app-owned file in `.conduct`, imported by that dir's `CLAUDE.md`. Keep it on
// that channel and inside the project: a translation-proxy backend can drop an
// appended system prompt, and an `@`-import resolving outside the project root
// is gated behind a dialog that never fires in headless `-p` mode.
// materializeCurrentConduct is its only writer, so no other copy can drift from
// the live selection; the user's `CLAUDE.md` only ever gains the import line.
// More: docs/components/store.md → src/conduct.ts.
export function conductConventionsPath(): string {
  return path.join(conductProjectPath(), 'CONVENTIONS.md');
}

// Compose the current conductor role doc and write it where the conductor's
// CLAUDE.md imports it from. Self-sufficient: it ensures the dir and the import
// line first, so no spawn depends on someone having tapped Conduct earlier.
// Called from Instance.launch() for conductor instances only.
//
// With a `skillsDir`, the skill parts of the SAME two selection reads are
// written there too (src/conventionSkills.ts) and their plugin roots returned,
// so the doc and the skills a conductor launches with can never disagree.
export async function materializeCurrentConduct(skillsDir: string | null = null): Promise<string[]> {
  await ensureConductProject();
  // Workspace conventions first, role doc second: the workspace text ends with
  // a newline, so `\n${role}` leaves exactly one blank line before
  // `# Conductor role` and the role doc's generated footer stays last.
  const [workspace, role] = await Promise.all([composeCurrentWorkspaceParts(), composeCurrentConductParts()]);
  await writeFileAtomic(conductConventionsPath(), `${workspace.text}\n${role.text}`);
  if (skillsDir === null) return [];
  return writeConventionSkills(skillsDir, [
    { scope: 'workspace', skills: workspace.skills },
    { scope: 'conductor', skills: role.skills },
  ]);
}
