// Resolving a tool's sessionId to a live worker, a transcript on disk, or a
// soft refusal saying why neither is there.

import { findSessionLocation, findOrphanedTranscript, resolveToBackingId, type TranscriptPlacement } from '../projects.ts';
import { listWorktrees as fsListWorktrees } from '../worktrees.ts';
import type { ExitCause, InstanceLike, InstanceManagerLike } from '../instanceTypes.ts';
import { httpError } from '../httpError.ts';

// A soft-refusal the handler hands back as a normal (non-error) result.
// `sessionId` and `forwardSessionId` are both optional (not both present on
// any one refusal) so a send_prompt({forward}) refusal can name whichever
// side — target or forward source — actually failed: a bare
// SESSION_NOT_LIVE/SESSION_UNKNOWN on a two-session call would leave the
// conductor unable to tell which id to fix.
export interface SoftRefusal {
  ok: false;
  code: string;
  sessionId?: string | null;
  forwardSessionId?: string;
  reason: string;
  // SESSION_NOT_LIVE only: the session's CLI exited on its own — see notLiveRefusal.
  exit?: { code: number | null; signal: string | null; stderrTail: string | null };
}

// The only public worker lookup that ADDRESSES a worker — every tool that
// needs a running subprocess resolves through here. Reads go through the
// read-only sibling getInstOrDisk (below) instead. LIVE-only + soft-erroring:
// resolves a stable sessionId to its single running (proc-attached) instance,
// or returns a soft-refusal object the handler hands straight back (isError
// stays false, matching the deleteWorktree/mergeWorktree soft-refusal
// convention). NEVER auto-respawns — a dead session is a refusal, not a
// resurrection. The disk probe (findSessionLocation) runs ONLY on the not-live
// path, so the hot path stays a pure in-memory lookup.
export async function getInst(instances: InstanceManagerLike | null | undefined, sessionId: string): Promise<{ inst: InstanceLike } | { soft: SoftRefusal }> {
  if (!instances) {
    throw httpError(500, 'orchestrator was started without an InstanceManager');
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId: sessionId ?? null,
      reason: `no session ${sessionId} is known to the orchestrator.` } };
  }
  const live = instances.liveForSession(sessionId);
  if (live) return { inst: live };
  // Not live — pay for the disk probe only here so the hot path is in-memory.
  // A recorded exit cause makes the session known on its own (a normal worker that
  // died at startup is in neither byId nor on disk), and makes the transcript
  // probe worth paying for even when byId holds it: the advice depends on it.
  const exit = instances.exitCauseFor(sessionId);
  const heldInst = instances.anyForSession(sessionId);
  const held = !!heldInst;
  const hit = (!held || exit) ? await findSessionLocation(sessionId).catch(() => null) : null;
  const located = !!hit;
  if (held || located) {
    const project = heldInst?.project ?? hit?.project;
    const worktree = heldInst ? heldInst.worktree?.worktreeName : hit?.worktreeName;
    // The listing the resume's requireWorktree reads, so the advice matches what
    // a resume would do. A listing that fails says nothing either way.
    const listed = project && worktree
      ? await fsListWorktrees(project).then(ws => ws.some(w => w.worktreeName === worktree), () => true)
      : true;
    if (!listed) return { soft: worktreeGoneRefusal(sessionId, project as string, worktree as string, exit) };
  }
  if (held || exit || located) return { soft: notLiveRefusal(sessionId, { exit, hasTranscript: located }) };
  return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` } };
}

// Where a retired session's transcript lives — enough for
// loadPersistedTranscript / pagePersistedEvents to read it, and nothing more.
export interface DiskRef { sessionId: string; backingSessionId: string; cwd: string; place: TranscriptPlacement }

// The READ-ONLY sibling of getInst, for the call sites that need a session's
// BYTES rather than a subprocess: get_transcript, get_recent_messages, and
// send_prompt's `forward` source (which performs the same read).
// Resolves live-instance → disk-location → soft refusal, with the same
// pure-in-memory hot path as getInst: no disk work happens above the
// liveForSession hit.
//
// NOTE — the findOrphanedTranscript branch catches a session
// findSessionLocation cannot place: a read
// refuses SESSION_NOT_LIVE naming that cause. `encodeCwd` is one-way, so the
// found path cannot be reversed into a cwd and the content genuinely cannot be
// served — re-registering the worktree is the fix.
//
// This resolver never READS the file. A transcript that vanishes between probe
// and read degrades through each call site's existing empty-result path.
export async function getInstOrDisk(instances: InstanceManagerLike | null | undefined, sessionId: string): Promise<{ inst: InstanceLike } | { disk: DiskRef } | { soft: SoftRefusal }> {
  if (!instances) {
    throw Object.assign(new Error('orchestrator was started without an InstanceManager'), { statusCode: 500 });
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId: sessionId ?? null,
      reason: `no session ${sessionId} is known to the orchestrator.` } };
  }
  const live = instances.liveForSession(sessionId);
  if (live) return { inst: live };

  // PERFORMANCE, not correctness: the findSessionLocation branch below agrees
  // with this one on the
  // cwd/backingSessionId pair for any session both can resolve, so moving this
  // after it would change only the cost — an in-memory hit instead of a
  // readdir+stat sweep. Reorder freely if a reason appears; nothing depends on
  // the order.
  const known = instances.anyForSession(sessionId);
  if (known) {
    return known.backingSessionId
      ? { disk: { sessionId: known.sessionId ?? sessionId, backingSessionId: known.backingSessionId, cwd: known.cwd, place: known.transcriptPlace } }
      : { soft: notLiveRefusal(sessionId) };
  }

  const hit = await findSessionLocation(sessionId).catch(() => null);
  if (hit) {
    const backingSessionId = await resolveToBackingId(sessionId);
    if (backingSessionId) {
      // The probe's OWN cwd, not a re-resolve of the project: for a project on
      // a system, resolveProjectCwd answers with the tree path on that machine
      // — a directory the CLI never had as a cwd, where this read would serve a
      // successfully EMPTY page. It also cannot REFUSE for an unreachable
      // system, which is right: the bytes this read wants are on cc's own disk
      // under claudeProjectsRoot(), so a box that is down does not stop the
      // READ. What the LOOKUP that produced `hit` needs from the box is a
      // separate contract and is NOT "nothing" — findSessionLocation in
      // ../projects.ts is its one home; do not paraphrase it here.
      return { disk: { sessionId, backingSessionId, cwd: hit.cwd, place: hit.place } };
    }
  }

  const orphan = await findOrphanedTranscript(sessionId).catch(() => null);
  if (orphan) {
    return { soft: { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has a transcript on disk (${orphan}) but no registered project or worktree owns its directory, so its content cannot be read. Re-register that worktree and retry — reads and forwards work off the transcript, so nothing has to be resurrected.` } };
  }
  // Nothing to read, but the session's CLI died on its own: say so rather than
  // deny a session the conductor was just handed.
  const exit = instances.exitCauseFor(sessionId);
  if (exit) return { soft: notLiveRefusal(sessionId, { exit, hasTranscript: false }) };
  return { soft: { ok: false, code: 'SESSION_UNKNOWN', sessionId,
    reason: `no session ${sessionId} is known to the orchestrator.` } };
}

// getInst's SESSION_NOT_LIVE refusal, shared with getInstOrDisk's
// no-backing-id branch so the two resolvers can't drift on the wording a
// conductor is told to act on.
export function notLiveRefusal(sessionId: string, { exit = null, hasTranscript = true }: { exit?: ExitCause | null; hasTranscript?: boolean } = {}): SoftRefusal {
  const resume = `call spawn_instance({resume:"${sessionId}"}) to bring it back.`;
  if (!exit) {
    return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has no running process — ${resume}` };
  }
  return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
    exit: { code: exit.code, signal: exit.signal, stderrTail: exit.stderrTail },
    reason: `session ${sessionId}'s process exited on its own (${describeExit(exit)}) — `
      + (hasTranscript ? resume : 'it wrote no transcript, so there is nothing to resume — spawn a fresh worker.') };
}

// A session whose worktree was deleted. A recorded exit cause leads the reason,
// as in notLiveRefusal.
function worktreeGoneRefusal(sessionId: string, project: string, worktree: string, exit: ExitCause | null): SoftRefusal {
  const why = `its worktree '${worktree}' of project '${project}' was deleted. `
    + `Its output is still readable — get_recent_messages / get_transcript({sessionId:"${sessionId}"}), or send_prompt({forward}) — so spawn a fresh worker to continue its work.`;
  if (!exit) {
    return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
      reason: `session ${sessionId} has no running process and cannot be resumed: ${why}` };
  }
  return { ok: false, code: 'SESSION_NOT_LIVE', sessionId,
    exit: { code: exit.code, signal: exit.signal, stderrTail: exit.stderrTail },
    reason: `session ${sessionId}'s process exited on its own (${describeExit(exit)}) and cannot be resumed: ${why}` };
}

function describeExit(exit: { code: number | null; signal: string | null; stderrTail: string | null }): string {
  const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
  const last = exit.stderrTail?.split('\n').at(-1);
  return last ? `${how} — ${last}` : `${how}, no stderr`;
}
