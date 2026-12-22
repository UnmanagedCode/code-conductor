import path from 'node:path';
import { isGitRepo, isGitOwnershipRefusal, hasUnbornHead, getWorktreeMergeStatus, worktreeDirtyLines, runGit, resolveProjectCwd } from '../../worktrees.ts';
import type { System } from '../../systems/system.ts';
import { textPayload, textResult, dualResult, type DualResult, utf8Prefix } from '../../toolContent.ts';
import { TEXT_LIMITS } from '../limits.ts';
import { renderProjectStatus } from '../readRenderers.ts';
import { httpError } from '../../httpError.ts';
import type { McpCtx } from '../handlers.ts';

// The top-level directory listing, hiding dotfiles, for project_status's quick
// "what's in this dir?" snapshot.
async function listTopLevelEntries(system: System, cwd: string): Promise<Array<{ name: string; kind: string }>> {
  try {
    const entries = await system.readDir(cwd);
    return entries
      .filter(e => !e.name.startsWith('.'))
      .map(e => ({ name: e.name, kind: e.kind === 'dir' ? 'dir' : (e.kind === 'file' ? 'file' : 'other') }))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch {
    return [];
  }
}

// Read-only project / worktree introspection. Returns the cwd, git state
// (branch + head + dirty + recent commits), top-level files, and — for
// worktrees — the mergeStatus + a diff stat vs the base branch.
export async function projectStatus({ project, worktree, logLimit = 20 }: { project: string; worktree?: string; logLimit?: number }, { limits = TEXT_LIMITS }: McpCtx = {}) {
  const { cwd, worktreeMeta, system } = await resolveProjectCwd(project, worktree);
  const out: {
    project: string; worktree: string | null; cwd: string;
    files: Array<{ name: string; kind: string }>;
    isGitRepo?: boolean;
    gitRefusal?: string;
    unbornHead: boolean;
    branch?: string | null;
    head?: { sha: string | null; subject: string | null } | null;
    dirty?: string[];
    // `git status` did not answer. Absent on every ordinary read, so its
    // presence always means the dirty list below is missing rather than empty.
    dirtyUnknown?: true;
    dirtyTotal?: number;
    dirtyTruncated?: boolean;
    recentCommits?: string[];
    baseBranch?: string;
    baseSha?: string;
    mergeStatus?: { ahead: number | null; behind: number | null };
    diffStat?: string;
  } = {
    project,
    worktree: worktreeMeta?.worktreeName ?? null,
    cwd,
    files: await listTopLevelEntries(system, cwd),
    isGitRepo: false,
    unbornHead: false,
  };
  let repo: boolean;
  try { repo = await isGitRepo(system, cwd); }
  catch (e) {
    if (!isGitOwnershipRefusal(e)) throw e;
    // The files were listed without git; everything below needs it.
    delete out.isGitRepo;
    out.gitRefusal = (e as Error).message;
    return dualResult(out, () => textResult(renderProjectStatus(out)));
  }
  if (!repo) return dualResult(out, () => textResult(renderProjectStatus(out)));
  out.isGitRepo = true;
  out.unbornHead = await hasUnbornHead(system, cwd);
  const branchR = await runGit(system, cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  out.branch = branchR.code === 0 ? branchR.stdout.trim() || null : null;
  const headR = await runGit(system, cwd, ['log', '-1', '--pretty=%H%n%s']);
  if (headR.code === 0) {
    const [sha, ...subj] = headR.stdout.trim().split('\n');
    out.head = { sha: sha ?? null, subject: subj.join('\n') || null };
  } else {
    out.head = null;
  }
  // Dirty lines (porcelain). For worktrees, filter out our own dotdir.
  //
  // A status that did NOT answer is reported as unknown, never as an empty
  // list: "nothing is dirty" is a positive claim about the tree, which a failed
  // check cannot support. The realistic trigger is git's own output fence firing
  // on a pathological tree — precisely the tree least safe to describe as clean.
  if (worktreeMeta) {
    const d = await worktreeDirtyLines(system, cwd);
    if (d.ok) out.dirty = d.lines; else out.dirtyUnknown = true;
  } else {
    const d = await runGit(system, cwd, ['status', '--porcelain']);
    if (d.code === 0) out.dirty = d.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    else out.dirtyUnknown = true;
  }
  // Cap the dirty list so a pathological working tree can't blow up the
  // response (mirrors project_read / project_diff's bounded-output pattern).
  // JSON lists it whole: git's output fence (GIT_OUTPUT_LIMIT_BYTES) bounds it.
  const dirty = out.dirty ?? [];
  const dirtyCap = limits.dirtyCap ?? Infinity;
  if (dirty.length > dirtyCap) {
    out.dirtyTotal = dirty.length;
    out.dirty = dirty.slice(0, dirtyCap);
    out.dirtyTruncated = true;
  } else {
    out.dirtyTruncated = false;
  }
  if (typeof logLimit === 'number' && Number.isInteger(logLimit) && logLimit > 0) {
    const logR = await runGit(system, cwd, ['log', `-${logLimit}`, '--pretty=%h %s']);
    out.recentCommits = logR.code === 0
      ? logR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
      : [];
  }
  if (worktreeMeta) {
    out.baseBranch = worktreeMeta.baseBranch;
    out.baseSha = worktreeMeta.baseSha;
    out.mergeStatus = await getWorktreeMergeStatus(system, worktreeMeta).catch(() => ({ ahead: null, behind: null }));
    const diffR = await runGit(system, cwd, ['diff', '--stat', `${worktreeMeta.baseBranch}...HEAD`]);
    out.diffStat = diffR.code === 0 ? diffR.stdout.trim() : '';
  }
  return dualResult(out, () => textResult(renderProjectStatus(out)));
}

// Path-traversal-guarded file read. Capped at maxBytes so this stays cheap to
// call from an LLM loop.
export async function projectRead({ project, worktree, relativePath,
  maxBytes, lineNumbers = false, offset = 1, limit }: {
  project: string; worktree?: string; relativePath: string;
  maxBytes?: number; lineNumbers?: boolean; offset?: number; limit?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new Error('relativePath required');
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error('relativePath must be project-relative (no absolute paths)');
  }
  const { cwd, system } = await resolveProjectCwd(project, worktree);
  const resolved = path.resolve(cwd, relativePath);
  const rel = path.relative(cwd, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`relativePath escapes project root: ${relativePath}`);
  }
  const stat = await system.stat(resolved);
  if (!stat) {
    throw httpError(404, `file not found: ${relativePath}`);
  }
  if (stat.kind === 'dir') {
    throw new Error(`'${relativePath}' is a directory — use project_status to list it`);
  }
  if (stat.kind !== 'file') {
    throw new Error(`'${relativePath}' is not a regular file`);
  }
  // The schema bounds maxBytes to [1, limits.readBody] — the format's read cap,
  // also its default; validateArgs refuses anything larger, so nothing here
  // clamps it.
  const cap = maxBytes ?? limits.readBody;

  // Always read up to cap bytes first, so the fast path never loads a huge file.
  const buf = await system.readFileBytes(resolved, { length: Math.min(stat.size, cap) });
  const truncatedByBytes = stat.size > cap;

  // Best-effort text detection.
  const probe = buf.slice(0, Math.min(4096, buf.length));
  const isBinary = probe.includes(0);
  if (isBinary) {
    // Binary ignores line params. Base64 grows 4/3, so the raw bytes are cut to 3/4
    // of the cap to keep the ENCODED body within it.
    const rawCap = Math.floor(cap * 3 / 4);
    return readResult(
      { path: relativePath, size: stat.size, truncated: stat.size > rawCap, encoding: 'base64' },
      buf.subarray(0, rawCap).toString('base64'),
    );
  }

  const lineParamsActive = lineNumbers || offset !== 1 || limit != null;
  // A cut with no newline in it means the FIRST line alone is longer than the
  // cap: that is the one mid-line cut, and it is served by the line path below
  // so it is signalled the same way whatever the params (marker, lineTruncated,
  // endLine).
  const firstLineOverCap = truncatedByBytes && !buf.includes(0x0a);
  if (!lineParamsActive && !firstLineOverCap) {
    const text = buf.toString('utf8');
    const rawLines = text.split('\n');
    const lineCount = text.endsWith('\n') ? rawLines.length - 1 : rawLines.length;
    return readResult(
      { path: relativePath, size: stat.size, truncated: truncatedByBytes,
        encoding: 'utf8', lineCount, lineCountExact: !truncatedByBytes },
      text,
    );
  }

  const fullText = truncatedByBytes
    ? await system.readFile(resolved)
    : buf.toString('utf8');

  const allLines = fullText.split('\n');
  const hasTrailingNL = fullText.endsWith('\n');
  if (hasTrailingNL) allLines.pop();
  const lineCount = allLines.length;

  const startIdx = typeof offset === 'number' && Number.isInteger(offset) && offset >= 1 ? offset - 1 : 0;
  const endIdx = typeof limit === 'number' && Number.isInteger(limit) && limit >= 1
    ? Math.min(startIdx + limit, lineCount)
    : lineCount;

  const slicedLines = allLines.slice(startIdx, endIdx);
  const startLine = startIdx + 1;

  // Reassemble under the byte cap, WHOLE LINES ONLY: a cut read ends on the
  // last line that fits, and endLine names it, so offset:endLine+1 continues
  // with nothing lost or repeated. The one exception is a single line longer
  // than the cap: it is cut mid-line with an in-band marker and lineTruncated
  // (it is then both the first and the last line served, and no cursor reaches
  // its remainder).
  const w = String(lineCount).length;
  const out: string[] = [];
  let bytes = 0;
  let truncated = false;
  let lineTruncated = false;
  for (let i = 0; i < slicedLines.length; i++) {
    const rendered = lineNumbers ? String(startLine + i).padStart(w) + '\t' + slicedLines[i] : slicedLines[i];
    const add = Buffer.byteLength(rendered, 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + add > cap) {
      truncated = true;
      if (out.length === 0) {
        // The marker rides only where it fits: the body never exceeds maxBytes,
        // and lineTruncated signals the cut either way.
        const marker = ` … [line cut: ${Buffer.byteLength(slicedLines[i], 'utf8')} bytes]`;
        const markerBytes = Buffer.byteLength(marker, 'utf8');
        out.push(markerBytes <= cap ? utf8Prefix(rendered, cap - markerBytes) + marker : utf8Prefix(rendered, cap));
        lineTruncated = true;
      }
      break;
    }
    out.push(rendered);
    bytes += add;
  }
  const endLine = Math.max(startLine, startLine + out.length - 1);
  let content = out.join('\n');
  if (!truncated && out.length > 0 && endLine >= lineCount && hasTrailingNL) {
    if (bytes + 1 <= cap) content += '\n';
    else truncated = true;
  }

  const meta: {
    path: string; size: number; truncated: boolean; encoding: string;
    lineCount: number; lineCountExact: boolean; lineTruncated?: boolean; startLine?: number; endLine?: number;
  } = {
    path: relativePath, size: stat.size, truncated, encoding: 'utf8',
    lineCount, lineCountExact: true,
  };
  if (lineTruncated) meta.lineTruncated = true;
  if (offset !== 1 || limit != null || truncated) {
    meta.startLine = startLine;
    meta.endLine = endLine;
  }
  return readResult(meta, content);
}

function readResult(meta: Record<string, unknown>, body: string): DualResult {
  return dualResult({ ...meta, body }, () => textPayload(meta, body));
}
