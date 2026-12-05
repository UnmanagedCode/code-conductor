// Resolves a parsed `#open/file/` link (shared/linkKinds.ts FileLinkParams) to
// the FileTarget every handler receives. A link naming a project resolves
// through resolveProjectCwd, the one project/worktree resolver (its 404s and
// System refusals pass through); one with an absolute path is matched to the
// deepest local project or worktree containing it and then resolved exactly as
// the explicit spelling would be. Lexical only: symlinks are not followed and
// the file need not exist — the handler decides. docs/plugin-ui.md → Open links.
import path from 'node:path';
import type { FileLinkParams, FileTarget } from '../../shared/linkKinds.ts';
import { resolveProjectCwd, registeredWorktreeNames, readWorktreeMeta } from '../worktrees.ts';
import { listProjects } from '../projectRegistry.ts';
import { LOCAL_SYSTEM_ID } from '../systems/registry.ts';
import { hostPlatform } from '../platform/index.ts';
import { httpError } from '../httpError.ts';

type Root = { project: string; worktree: string | null; dir: string };

// Every local project's main checkout and store-registered worktree checkout.
// Store-only (no git): an absolute link is matched against where cc believes
// the trees are, and the explicit resolution that follows verifies the pick.
async function localRoots(): Promise<Root[]> {
  const out: Root[] = [];
  for (const p of await listProjects()) {
    if (p.system !== LOCAL_SYSTEM_ID || p.degraded || !p.path) continue;
    out.push({ project: p.name, worktree: null, dir: p.path });
    for (const key of await registeredWorktreeNames(p.name)) {
      const meta = await readWorktreeMeta(p.name, key).catch(() => null);
      if (meta?.worktreeName && meta.worktreePath) out.push({ project: p.name, worktree: meta.worktreeName, dir: meta.worktreePath });
    }
  }
  return out;
}

// `abs` relative to `dir` when `dir` contains it (or is it), else null.
function within(dir: string, abs: string): string | null {
  const rel = path.relative(hostPlatform.pathKey(dir), hostPlatform.pathKey(abs));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return path.relative(dir, abs);
}

async function resolveInProject(params: FileLinkParams & { project: string }): Promise<FileTarget> {
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(params.project, params.worktree);
  const flavour = system.id === LOCAL_SYSTEM_ID ? path : path.posix;
  // One spelling per target: no trailing '/', and the root itself is '.' (normalize keeps `./` and `src/`).
  const norm = path.posix.normalize(params.path);
  const rel = norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
  return {
    project: params.project,
    worktree: worktreeMeta?.worktreeName ?? null,
    system: system.id,
    remoteId: system.remoteId,
    root: cwd,
    path: rel,
    absPath: flavour.join(cwd, ...rel.split('/')),
    line: params.line, endLine: params.endLine, col: params.col, endCol: params.endCol,
  };
}

export async function resolveFileTarget(params: FileLinkParams): Promise<FileTarget> {
  if (params.project !== null) return resolveInProject({ ...params, project: params.project });
  if (!path.isAbsolute(params.path)) {
    throw httpError(400, "'path' must be absolute on cc's host when no 'project' is given", { code: 'LINK_INVALID' });
  }
  const abs = path.resolve(params.path);
  let best: { root: Root; rel: string } | null = null;
  for (const root of await localRoots()) {
    const rel = within(root.dir, abs);
    if (rel !== null && (!best || hostPlatform.pathKey(root.dir).length > hostPlatform.pathKey(best.root.dir).length)) best = { root, rel };
  }
  if (best) {
    const rel = best.rel === '' ? '.' : best.rel.split(path.sep).join('/');
    return resolveInProject({ ...params, project: best.root.project, worktree: best.root.worktree, path: rel });
  }
  return {
    project: null, worktree: null, system: LOCAL_SYSTEM_ID, remoteId: null, root: null,
    path: abs, absPath: abs,
    line: params.line, endLine: params.endLine, col: params.col, endCol: params.endCol,
  };
}
