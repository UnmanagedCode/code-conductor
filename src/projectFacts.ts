// The git facts of the project listings: what one project's tree says about
// itself, measured by ONE command on the project's own System, through one pool
// shared by every caller. `GET /api/projects` and MCP `list_projects` both read
// it. Contract: docs/components/project-list.md.

import {
  GIT_OUTPUT_LIMIT_BYTES, leftRightCount, liveWorktreeNames, noAnswerRefusal, ownershipRefusal, registeredWorktrees,
} from './worktrees.ts';
import { tryResolveProject } from './projects.ts';
import { selectionOf, type ProjectConventionSelection } from './projectClaudeMd.ts';
import { classifySpawnError } from './systems/protocol.ts';
import { EXEC_TIMEOUT_SLACK_MS } from './systems/providerSystem.ts';
import type { ExecResult, System } from './systems/system.ts';
import type { MergeStatus, ProjectInfo, UpstreamStatus, WorktreeMeta } from '../shared/wireRows.ts';
import { errMessage } from './httpError.ts';

// How many probes run at once, over every project, System and caller together.
export const PROBE_POOL_SIZE = 8;
// How long one probe may run before it is killed, and how long a listing waits
// for one project's facts, queueing and connecting included.
export const PROBE_DEADLINE_MS = 10_000;

let deadlineMs = PROBE_DEADLINE_MS;
let slackMs = EXEC_TIMEOUT_SLACK_MS;

export function probeDeadlineMs(): number { return deadlineMs; }

export function _setProbeLimitsForTest(limits: { deadlineMs?: number; slackMs?: number } = {}): void {
  deadlineMs = limits.deadlineMs ?? PROBE_DEADLINE_MS;
  slackMs = limits.slackMs ?? EXEC_TIMEOUT_SLACK_MS;
}

export interface ProjectFacts {
  // Why this project could not be measured, or null. Set, `isGitRepo` is absent.
  systemUnreachable: string | null;
  // Git's ownership refusal with its fix, or null. Set, `isGitRepo` is absent:
  // the system answered, git would not look.
  gitRefusal: string | null;
  // Absent, never false, when nothing was measured.
  isGitRepo?: boolean;
  unbornHead: boolean;
  mergeStatus: UpstreamStatus;
  // Line 1 of the project's CONVENTIONS.md, or why it could not be read. Absent
  // when the project was not measured.
  selection?: ProjectConventionSelection | { error: string };
  // Per measured registration (`worktreeKey`): its divergence, or null when git
  // does not list it.
  worktrees: ReadonlyMap<string, MergeStatus | null>;
}

// `missed` is the deadline passing: it establishes nothing about the project,
// where facts carrying `systemUnreachable` do.
export type Measurement = { facts: ProjectFacts } | { missed: string };

export type Measurable = Pick<ProjectInfo, 'name' | 'path' | 'system' | 'remoteId'>;

const UNKNOWN: MergeStatus = { ahead: null, behind: null };
const NO_UPSTREAM: UpstreamStatus = { ahead: null, behind: null, upstream: null };

export function unreachableFacts(reason: string): ProjectFacts {
  return { systemUnreachable: reason, gitRefusal: null, unbornHead: false, mergeStatus: NO_UPSTREAM, worktrees: new Map() };
}

// A registration's identity. The creation time is part of it so a worktree
// recreated under an old name is not given its predecessor's facts.
const worktreeKey = (w: WorktreeMeta): string => `${w.worktreeName}\0${w.createdAt}`;

// ---- the probe ----

// Prints one record per question, each `stdout NUL status NUL stderr NUL`:
// CONVENTIONS.md's first line (status `absent` when there is no such file),
// `rev-parse --git-dir`, and — in a repository only — the records
// `repositoryFacts` names, then one count per worktree triple in "$@".
// Everything variable is a positional argument, never script text. Needs only
// POSIX sh and git.
const PROBE_SCRIPT = String.raw`exec 3>&1
g() { e=$(git "$@" 2>&1 >&3); r=$?; printf '\0%s\0%s\0' "$r" "$e"; return "$r"; }
d=$1; shift
f=$d/CONVENTIONS.md; l=
if [ -d "$f" ]; then e="$f: is a directory"; r=1
elif [ -e "$f" ] || [ -L "$f" ]; then
  e=$( { IFS= read -r l < "$f" || [ -n "$l" ] || [ -r "$f" ]; r=$?; printf '%s' "$l" >&3; exit "$r"; } 2>&1 ); r=$?
else e=; r=absent; fi
printf '\0%s\0%s\0' "$r" "$e"
g -C "$d" rev-parse --git-dir || exit 0
g -C "$d" worktree list --porcelain
g -C "$d" rev-parse --verify --quiet HEAD
g -C "$d" symbolic-ref --quiet --short HEAD
g -C "$d" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'
g -C "$d" rev-list --left-right --count '@{upstream}...HEAD'
while [ "$#" -ge 3 ]; do g -C "$1" rev-list --left-right --count "$2...$3"; shift 3; done
exit 0
`;

type Comparable = Pick<WorktreeMeta, 'parentPath' | 'baseBranch' | 'branch'>;

export function probeArgv(dir: string, worktrees: Comparable[]): string[] {
  return ['sh', '-c', PROBE_SCRIPT, 'sh', dir, ...worktrees.flatMap(w => [w.parentPath, w.baseBranch, w.branch])];
}

interface ProbeRecord { stdout: string; status: string; stderr: string }

// The records of a complete run, or null when any is cut short or missing.
function parseRecords(stdout: string, comparisons: number): ProbeRecord[] | null {
  const parts = stdout.split('\0');
  if (parts.pop() !== '' || parts.length % 3 !== 0) return null;
  const records: ProbeRecord[] = [];
  for (let i = 0; i < parts.length; i += 3) records.push({ stdout: parts[i], status: parts[i + 1], stderr: parts[i + 2] });
  if (records.length < 2) return null;
  return records.length === (records[1].status === '0' ? 7 + comparisons : 2) ? records : null;
}

function repositoryFacts(records: ProbeRecord[], worktrees: WorktreeMeta[], compared: WorktreeMeta[]) {
  const [live, head, branch, upstream, count, ...counts] = records;
  const text = (r: ProbeRecord): string => (r.status === '0' ? r.stdout.trim() : '');
  const own = text(branch) && text(upstream) ? leftRightCount(text(count)) : UNKNOWN;
  const listed = live.status === '0' ? liveWorktreeNames(live.stdout) : null;
  return {
    unbornHead: head.status !== '0',
    mergeStatus: own.ahead === null ? NO_UPSTREAM : { ...own, upstream: text(upstream) },
    worktrees: new Map(worktrees.map((w) => {
      if (listed && !listed.has(w.worktreeName)) return [worktreeKey(w), null];
      const i = compared.indexOf(w);
      return [worktreeKey(w), i < 0 ? UNKNOWN : leftRightCount(text(counts[i]))];
    })),
  };
}

function factsOf(system: System, p: Measurable, worktrees: WorktreeMeta[], compared: WorktreeMeta[], r: ExecResult): ProjectFacts {
  const blank = { systemUnreachable: null, gitRefusal: null, unbornHead: false, mergeStatus: NO_UPSTREAM, worktrees: new Map() };
  const refusal = noAnswerRefusal(system, p.path, 'the git facts probe', r);
  if (refusal) return unreachableFacts(refusal.message);
  // The command could not start in this directory: a missing one is an answer
  // about the project, not about its System.
  if (r.spawnError) {
    const gone = classifySpawnError(r.spawnError) === 'ENOENT';
    return { ...blank, isGitRepo: false, selection: gone ? selectionOf(null) : { error: r.spawnError } };
  }
  const records = r.code === 0 && !r.outputOverflowed ? parseRecords(r.stdout, compared.length) : null;
  if (!records) {
    const why = r.outputOverflowed ? 'its output was too large'
      : r.code !== 0 ? `it exited ${r.code}${r.stderr.trim() && `: ${r.stderr.trim()}`}` : 'its output was incomplete';
    return unreachableFacts(`the git facts probe failed on system '${system.id}' in ${p.path}: ${why}`);
  }
  const [conventions, gitDir, ...repo] = records;
  const selection = conventions.status === '0' || conventions.status === 'absent'
    ? selectionOf(conventions.status === 'absent' ? null : conventions.stdout)
    : { error: conventions.stderr || 'CONVENTIONS.md could not be read' };
  const unowned = ownershipRefusal(system, { code: Number(gitDir.status), stderr: gitDir.stderr });
  if (unowned) return { ...blank, selection, gitRefusal: unowned.message };
  if (gitDir.status !== '0') return { ...blank, selection, isGitRepo: false };
  return { ...blank, selection, isGitRepo: true, ...repositoryFacts(repo, worktrees, compared) };
}

// ---- the pool ----

let active = 0;
const queue: Array<() => void> = [];

export function _queuedProbes(): number { return queue.length; }

function takeSlot(signal: AbortSignal | undefined): Promise<void> {
  if (active < PROBE_POOL_SIZE) { active++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const enter = (): void => { signal?.removeEventListener('abort', leave); resolve(); };
    const leave = (): void => { queue.splice(queue.indexOf(enter), 1); reject(signal?.reason); };
    queue.push(enter);
    signal?.addEventListener('abort', leave, { once: true });
  });
}

// The slot goes straight to the next in line, so `active` only drops when
// nobody waits.
function giveSlot(): void {
  const next = queue.shift();
  if (next) next(); else active--;
}

// Resolves at `ms` unless `work` settles first. The timer never outlives it.
export async function within<T, L>(work: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<L>((resolve) => { timer = setTimeout(() => resolve(late()), ms); })]);
  } finally { clearTimeout(timer); }
}

// One exec, holding one slot for exactly as long as it runs. null when it never
// reported back at all, not even its own kill: the slot is not held for that.
async function runProbe(system: System, dir: string, argv: string[], signal: AbortSignal | undefined): Promise<ExecResult | null> {
  signal?.throwIfAborted();
  await takeSlot(signal);
  try {
    const opts = { cwd: dir, timeoutMs: deadlineMs, maxBufferBytes: GIT_OUTPUT_LIMIT_BYTES, ...(signal && { signal }) };
    return await within(system.exec({ argv }, opts), deadlineMs + slackMs, () => null);
  } finally { giveSlot(); }
}

// ---- measuring ----

export function missedReason(p: Measurable): string {
  return `git facts did not arrive within ${deadlineMs / 1000} s (system '${p.system}')`;
}

// Measure one project. Never rejects: a listing renders the rest of its rows
// whatever one project does. An abort kills a running probe, drops a queued one
// and reads as `missed`.
export async function measureProjectFacts(p: Measurable, { signal }: { signal?: AbortSignal } = {}): Promise<Measurement> {
  try {
    // Everything that can wait on something else happens BEFORE a slot is taken,
    // so a slot is never held by work that needs another.
    const { system, unreachable } = await tryResolveProject(p.name);
    if (!system) return { facts: unreachableFacts(unreachable ?? `project '${p.name}' could not be resolved`) };
    const worktrees = await registeredWorktrees(p.name);
    const compared = worktrees.filter(w => w.parentPath && w.baseBranch && w.branch);
    const r = await runProbe(system, p.path, probeArgv(p.path, compared), signal);
    if (!r || r.timedOut || signal?.aborted) return { missed: missedReason(p) };
    return { facts: factsOf(system, p, worktrees, compared, r) };
  } catch (e) {
    return signal?.aborted ? { missed: missedReason(p) } : { facts: unreachableFacts(errMessage(e)) };
  }
}

// Measure one project for a caller that waits no longer than the deadline, and
// give up the measurement with the wait.
export async function measureWithinDeadline(p: Measurable): Promise<ProjectFacts> {
  const ctl = new AbortController();
  const m = await within(measureProjectFacts(p, { signal: ctl.signal }), deadlineMs, () => { ctl.abort(); return { missed: missedReason(p) }; });
  return 'missed' in m ? unreachableFacts(m.missed) : m.facts;
}

// ---- the row ----

// The registrations a listing shows, with their divergence: read from the store
// now, so facts measured earlier cannot hide a newer worktree. Only one that was
// measured and that git did not list is left out.
export async function listedWorktrees(p: ProjectInfo, facts: ProjectFacts): Promise<Array<WorktreeMeta & { mergeStatus: MergeStatus }>> {
  if (p.degraded) return [];
  const registered = await registeredWorktrees(p.name).catch(() => []);
  return registered.flatMap((w) => {
    const mergeStatus = facts.worktrees.get(worktreeKey(w));
    return mergeStatus === null ? [] : [{ ...w, mergeStatus: mergeStatus ?? UNKNOWN }];
  });
}
