// The local-only git wiring `adopt_project` adds to a git target, so the files
// cc writes there (CONVENTIONS.md, CLAUDE.local.md) never show in `git status`
// and every worktree still loads the conventions:
//   - the three names in the repo's shared `info/exclude`;
//   - a `post-worktree-create` hook (src/adoptedWorktreeHook.sh) that links them
//     into new worktrees, seeded only when the project has no create hook.
// All tree I/O goes through the project's System. The store-hook check is
// local-only — the store is cc's own disk, whatever system the project is on.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { System } from './systems/system.ts';
import { findWorktreeHook, runGit } from './worktrees.ts';
import { errCode, errMsg } from '../shared/basics.ts';

// No trailing slash, so each entry also matches the symlink the hook creates.
// Git patterns, which use `/` on every host.
export const ADOPT_EXCLUDES = ['CONVENTIONS.md', 'CLAUDE.local.md', '.code-conductor'].map(name => `/${name}`);

const HOOK_ASSET_PATH = path.join(import.meta.dirname, 'adoptedWorktreeHook.sh');
const HOOK_RELATIVE = path.join('.code-conductor', 'post-worktree-create.sh');

export type WorktreeWiring =
  | { status: 'seeded'; hook: string }
  | { status: 'present'; hook: string }
  | { status: 'skipped'; hook: string; source: 'in-tree' | 'store' }
  | { status: 'not-git' }
  | { status: 'failed'; reason: string };

// `existing` (null: absent) with the missing `entries` appended one per line,
// or null when nothing is missing.
export function withExcludeEntries(existing: string | null, entries: string[]): string | null {
  const have = new Set((existing ?? '').split('\n').map(l => l.replace(/\r$/, '')));
  const missing = entries.filter(e => !have.has(e));
  if (missing.length === 0) return null;
  const lead = existing !== null && existing !== '' && !existing.endsWith('\n') ? '\n' : '';
  return `${existing ?? ''}${lead}${missing.map(e => `${e}\n`).join('')}`;
}

// Add ADOPT_EXCLUDES to the common dir's info/exclude (the file every worktree
// of the repo honours, whichever one `dir` is).
export async function ensureExcludeEntries(system: System, dir: string): Promise<void> {
  const r = await runGit(system, dir, ['rev-parse', '--git-path', 'info/exclude']);
  if (r.code !== 0) throw new Error(`git rev-parse --git-path info/exclude failed: ${(r.stderr || r.stdout).trim()}`);
  const file = path.resolve(dir, r.stdout.trim());
  let existing: string | null = null;
  try { existing = await system.readFile(file); }
  catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
  const next = withExcludeEntries(existing, ADOPT_EXCLUDES);
  if (next === null) return;
  await system.mkdir(path.dirname(file), { recursive: true });
  await system.writeFile(file, next, { atomic: true });
}

async function classifyExisting(
  system: System, project: string, dir: string, asset: string,
): Promise<WorktreeWiring | null> {
  const found = await findWorktreeHook(system, 'create', { parentPath: dir, parentProject: project });
  if (!found) return null;
  const bytes = found.source === 'in-tree' ? await system.readFile(found.path) : await fs.readFile(found.path, 'utf8');
  return bytes === asset
    ? { status: 'present', hook: found.path }
    : { status: 'skipped', hook: found.path, source: found.source };
}

// Seed cc's create hook unless the project already has one (in-tree or store);
// a hook someone else wrote is never written over.
export async function seedWorktreeHook(system: System, project: string, dir: string): Promise<WorktreeWiring> {
  const asset = await fs.readFile(HOOK_ASSET_PATH, 'utf8');
  const existing = await classifyExisting(system, project, dir, asset);
  if (existing) return existing;
  const hook = path.join(dir, HOOK_RELATIVE);
  await system.mkdir(path.dirname(hook), { recursive: true });
  try {
    await system.writeFile(hook, asset, { exclusive: true });
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
    // Someone seeded between the lookup and the write: report what is there.
    const raced = await classifyExisting(system, project, dir, asset);
    if (raced) return raced;
    throw e;
  }
  return { status: 'seeded', hook };
}

// Non-fatal, like the conventions delivery: the project record is what makes an
// adoption stand, so a failure here is reported and warned, never thrown.
export async function wireAdoptedTree(
  system: System, project: string, dir: string, isGit: boolean,
): Promise<WorktreeWiring> {
  if (!isGit) return { status: 'not-git' };
  try {
    await ensureExcludeEntries(system, dir);
    return await seedWorktreeHook(system, project, dir);
  } catch (e) {
    console.warn(`adoptProject: git wiring not written into '${dir}': ${errMsg(e)}`);
    return { status: 'failed', reason: errMsg(e) };
  }
}
