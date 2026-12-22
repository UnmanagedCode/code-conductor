import { requireWorktree, runGit } from '../../worktrees.ts';
import { assertValidBaseRef, parseNumstat, parseNameStatus } from '../../gitDiff.ts';
import { resolveSystem } from '../../systems/registry.ts';
import { textPayload, dualResult } from '../../toolContent.ts';
import { TEXT_LIMITS } from '../limits.ts';
import { indexDiffLines, paginateDiff, capPathList } from '../diffPaging.ts';
import type { McpCtx } from '../handlers.ts';

// A per-file diff row (project_diff summary mode).
interface DiffFileRow {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  oldPath?: string;
}

// ---------- read-only: worktree diff ----------

// Tiered drill-down diff for a worktree relative to <baseRef>...HEAD.
// baseRef defaults to the worktree's recorded baseBranch (the branch it
// was created from). Mid-file pages re-emit file/hunk headers so each page
// parses standalone.
// The MCP result budget is the per-page ceiling, never a silent terminal cut: every cut
// is flagged (truncated/nextOffset, lineTruncated, <list>Truncated).

export async function projectDiff({ project, worktree, baseRef, contextLines = 3, summary = false, paths, offset = 0 }: {
  project: string; worktree: string; baseRef?: string; contextLines?: number; summary?: boolean; paths?: string[]; offset?: number;
}, { limits = TEXT_LIMITS }: McpCtx = {}) {
  if (!project || !worktree) {
    throw new Error('project_diff requires {project, worktree}');
  }
  const wt = await requireWorktree(project, worktree);
  const system = await resolveSystem(project);
  const headR = await runGit(system, wt.worktreePath, ['rev-parse', 'HEAD']);
  const head = headR.code === 0 ? headR.stdout.trim() : null;
  const ref = (typeof baseRef === 'string' && baseRef.trim()) ? baseRef.trim() : wt.baseBranch;
  if (typeof baseRef === 'string' && baseRef.trim()) assertValidBaseRef(ref);
  // Computed directly against `ref`, not via getWorktreeMergeStatus, which is
  // pinned to the worktree's recorded baseBranch and ignores a caller-supplied
  // baseRef override.
  const aheadR = await runGit(system, wt.worktreePath, ['rev-list', '--count', `${ref}..HEAD`]);
  const ahead = aheadR.code === 0 ? Number.parseInt(aheadR.stdout.trim(), 10) : null;
  const ctx = Number.isInteger(contextLines) && contextLines >= 0 && contextLines <= 50 ? contextLines : 3;
  const pathArgs = Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && p.trim()) : [];
  const pathspec = pathArgs.length ? ['--', ...pathArgs] : [];
  const lsPathspec = pathArgs.length ? ['--', ...pathArgs] : [];

  // Every side list is capped to this many chars of JSON, so the metadata that
  // rides beside a page can never crowd it out of one MCP result. JSON lists
  // them whole: the git output fence (GIT_OUTPUT_LIMIT_BYTES) bounds them.
  const sideListChars = limits.diffSideListChars ?? Infinity;
  const pageBudget = limits.resultBudget ?? limits.diffPageBytes ?? Infinity;
  const startAt = Number.isInteger(offset) && offset > 0 ? offset : 0;

  // ---- summary mode: structured per-file stat, `files` paged by index ----
  if (summary === true) {
    // Identical flags (incl. -M) so --numstat and --name-status list files
    // in the same order and zip cleanly by index.
    const numArgs = ['diff', '--numstat', '-M', `${ref}...HEAD`, ...pathspec];
    const nsArgs = ['diff', '--name-status', '-M', `${ref}...HEAD`, ...pathspec];
    const [rn, rns] = await Promise.all([
      runGit(system, wt.worktreePath, numArgs),
      runGit(system, wt.worktreePath, nsArgs),
    ]);
    if (rn.code !== 0) throw new Error(`git diff --numstat failed in ${wt.worktreePath}: ${rn.stderr.trim() || rn.stdout.trim()}`);
    if (rns.code !== 0) throw new Error(`git diff --name-status failed in ${wt.worktreePath}: ${rns.stderr.trim() || rns.stdout.trim()}`);
    const nums = parseNumstat(rn.stdout);
    const stats = parseNameStatus(rns.stdout);
    const files = stats.map((s, i): DiffFileRow => {
      const n = nums[i] ?? { additions: 0, deletions: 0, binary: false };
      const entry: DiffFileRow = { path: s.path, status: s.status, additions: n.additions, deletions: n.deletions, binary: n.binary };
      if (s.oldPath) entry.oldPath = s.oldPath;
      return entry;
    });
    // Totals always cover the WHOLE change set, whichever page this is.
    const totals = {
      files: files.length,
      additions: files.reduce((acc, f) => acc + f.additions, 0),
      deletions: files.reduce((acc, f) => acc + f.deletions, 0),
    };

    const [rnu, rnsu] = await Promise.all([
      runGit(system, wt.worktreePath, ['diff', '--numstat', 'HEAD', ...pathspec]),
      runGit(system, wt.worktreePath, ['diff', '--name-status', 'HEAD', ...pathspec]),
    ]);
    let uncommitted: Record<string, unknown>;
    // A diff that did NOT answer is reported as unknown, never as zero files.
    // The committed half above THROWS on the same failure, so rendering this
    // half as "no uncommitted changes" made one function give two different
    // meanings to one unanswered git call — and the tool's own description
    // names `hasUncommittedChanges` as the signal that nothing will land on a
    // merge, which is exactly the decision a false zero corrupts.
    if (rnu.code !== 0 || rnsu.code !== 0) {
      uncommitted = { unknown: true, reason: (rnu.stderr || rnsu.stderr).trim() || 'git diff did not answer' };
    } else {
      const uNums = parseNumstat(rnu.stdout);
      const uStats = parseNameStatus(rnsu.stdout);
      const uFiles = uStats.map((s, i): DiffFileRow => {
        const n = uNums[i] ?? { additions: 0, deletions: 0, binary: false };
        const entry: DiffFileRow = { path: s.path, status: s.status, additions: n.additions, deletions: n.deletions, binary: n.binary };
        if (s.oldPath) entry.oldPath = s.oldPath;
        return entry;
      });
      const uTotals = {
        files: uFiles.length,
        additions: uFiles.reduce((acc, f) => acc + f.additions, 0),
        deletions: uFiles.reduce((acc, f) => acc + f.deletions, 0),
      };
      const utR = await runGit(system, wt.worktreePath, ['ls-files', '--others', '--exclude-standard', ...lsPathspec]);
      const untracked = utR.code === 0
        ? utR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
        : [];
      const cf = capPathList(uFiles, sideListChars);
      const cu = capPathList(untracked, sideListChars);
      uncommitted = { totals: uTotals, files: cf.kept, untracked: cu.kept };
      if (cf.truncated) Object.assign(uncommitted, { filesTruncated: true, filesTotal: cf.total });
      if (cu.truncated) Object.assign(uncommitted, { untrackedTruncated: true, untrackedTotal: cu.total });
    }

    // Page `files` by index: fill rows until the next would push the result
    // past the budget, measured against the widest frame with the capped
    // `uncommitted` section included. A page is either {truncated:true,
    // nextOffset:<n>} or {truncated:false, nextOffset:null}, and which is longer
    // depends on the digits of n — so the frame is the longer of the two.
    const head0 = { project, worktree: wt.worktreeName, baseRef: ref, head, summary: true, ahead, totals };
    const frameOf = (truncated: boolean, nextOffset: number | null) =>
      JSON.stringify({ ...head0, offset: startAt, truncated, nextOffset, files: [], uncommitted }).length;
    let used = Math.max(frameOf(true, files.length), frameOf(false, null));
    const page: DiffFileRow[] = [];
    for (let i = startAt; i < files.length; i++) {
      const add = JSON.stringify(files[i]).length + (page.length > 0 ? 1 : 0);
      if (used + add > pageBudget && page.length > 0) break;
      page.push(files[i]);
      used += add;
    }
    const end = startAt + page.length;
    const truncated = end < files.length;
    return { ...head0, offset: startAt, truncated, nextOffset: truncated ? end : null, files: page, uncommitted };
  }

  // ---- diff mode: full diff with line-based pagination ----
  const r = await runGit(system, wt.worktreePath, ['diff', `--unified=${ctx}`, `${ref}...HEAD`, ...pathspec]);
  if (r.code !== 0) {
    throw new Error(`git diff failed in ${wt.worktreePath}: ${r.stderr.trim() || r.stdout.trim()}`);
  }

  let full = r.stdout ?? '';
  let uncommittedDiff = '';
  let untracked: string[] = [];

  // git diff HEAD does NOT include untracked files, so list those separately
  // via ls-files --others.
  const wu = await runGit(system, wt.worktreePath, ['diff', `--unified=${ctx}`, 'HEAD', ...pathspec]);
  uncommittedDiff = wu.code === 0 ? (wu.stdout ?? '') : '';
  const utR = await runGit(system, wt.worktreePath, ['ls-files', '--others', '--exclude-standard', ...lsPathspec]);
  untracked = utR.code === 0
    ? utR.stdout.split('\n').map(s => s.trim()).filter(Boolean)
    : [];
  if (uncommittedDiff.trim()) {
    // The separator starts with @@@ (not @@ ), so indexDiffLines treats it as body text.
    full = full + '@@@ uncommitted working tree changes (git diff HEAD) @@@\n' + uncommittedDiff;
  }

  const totalBytes = Buffer.byteLength(full, 'utf8');
  const lines = full.length ? full.split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const totalLines = lines.length;
  const startLine = startAt;

  const idx = indexDiffLines(lines);
  const allPaths = idx.files.map(f => f.path).filter((p): p is string => !!p);
  const cu = capPathList(untracked, sideListChars);

  const meta: {
    project: string; worktree: string; baseRef: string; head: string | null;
    contextLines: number; offset: number; truncated: boolean; nextOffset: number | null;
    totalLines: number; totalBytes: number; hasUncommittedChanges: boolean; untracked: string[];
    untrackedTruncated?: boolean; untrackedTotal?: number; ahead: number | null; lineTruncated?: boolean;
    includedFiles?: string[]; includedFilesTruncated?: boolean; includedFilesTotal?: number;
    omittedFiles?: string[]; omittedFilesTruncated?: boolean; omittedFilesTotal?: number;
  } = {
    project, worktree: wt.worktreeName, baseRef: ref, head,
    contextLines: ctx,
    offset: startLine,
    truncated: false,
    nextOffset: null,
    totalLines,
    totalBytes,
    hasUncommittedChanges: uncommittedDiff.trim().length > 0,
    untracked: cu.kept,
    ...(cu.truncated ? { untrackedTruncated: true, untrackedTotal: cu.total } : {}),
    ahead,
  };
  // The page gets whatever one result has left once the metadata is at its
  // WIDEST: a cut line, both file lists at their cap (a placeholder string whose
  // JSON is exactly that long), and the longer of the two truncated/nextOffset
  // spellings — {true, <largest n>} or {false, null}, which one depends on the
  // digits of n.
  // JSON has no result budget to share: the page ceiling is the cap.
  let pageCap: number;
  if (limits.resultBudget === null) {
    pageCap = pageBudget;
  } else {
    const capPlaceholder = 'x'.repeat(sideListChars - 2);
    const widestOf = (truncated: boolean, nextOffset: number | null) => JSON.stringify({
      ...meta, truncated, nextOffset, lineTruncated: true,
      includedFiles: capPlaceholder, includedFilesTruncated: true, includedFilesTotal: allPaths.length,
      omittedFiles: capPlaceholder, omittedFilesTruncated: true, omittedFilesTotal: allPaths.length,
    }).length;
    const widest = Math.max(widestOf(true, totalLines), widestOf(false, null));
    pageCap = limits.resultBudget - widest - 64;
  }
  const { diff, cutoff, lineTruncated } = paginateDiff(lines, startLine, pageCap, idx);
  // `truncated` means more pages remain after this one; drain by re-calling
  // with offset:nextOffset until truncated:false.
  const truncated = cutoff < totalLines;
  meta.truncated = truncated;
  meta.nextOffset = truncated ? cutoff : null;
  if (lineTruncated) meta.lineTruncated = true;
  if (truncated) {
    const included = new Set<string>();
    for (let i = startLine; i < cutoff; i++) {
      const fi = idx.fileOf[i];
      if (fi >= 0 && idx.files[fi].path) included.add(idx.files[fi].path);
    }
    const inc = capPathList(allPaths.filter(p => included.has(p)), sideListChars);
    const om = capPathList(allPaths.filter(p => !included.has(p)), sideListChars);
    meta.includedFiles = inc.kept;
    if (inc.truncated) { meta.includedFilesTruncated = true; meta.includedFilesTotal = inc.total; }
    meta.omittedFiles = om.kept;
    if (om.truncated) { meta.omittedFilesTruncated = true; meta.omittedFilesTotal = om.total; }
  }
  return dualResult({ ...meta, body: diff }, () => textPayload(meta, diff));
}
