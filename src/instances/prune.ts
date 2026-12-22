// Instance's prune path, plus the in-memory wipe and `snapshot_reset` frame an
// in-place relaunch starts from. Each function runs as the instance
// (`this: Instance`); the class keeps a same-name one-line delegate for each.
import { randomUUID } from 'node:crypto';
import type { Instance } from '../instances.ts';
import { QuiescenceScan } from '../parser.ts';
import { recordRotation, revertRotation, retireSegment } from '../sessionLineage.ts';
import { pruneSessionToNewId, INPUT_MODES } from '../sessionPrune.ts';
import { QuestionAnswerCorrelator } from '../questionAnswerStamp.ts';
import { httpError } from '../httpError.ts';

// Prune this session's context: write a stubbed COPY of the jsonl under a
// fresh BACKING id, then respawn this SAME instance against it. Mechanically a
// cousin of rewindToUserMessage (kill → rewrite → wipe → relaunch), but it
// rotates the backing id like renew_session does, so it borrows that path's
// marker carry + auto-archive of the abandoned id.
//
// Two divergences from renew_session, both deliberate:
//   - renewal's `/clear` rotates IN PLACE inside the live process; a prune has
//     to respawn, because the CLI only re-reads a transcript at launch.
//   - renewal reseeds the cleared session with a summary as its first user
//     turn, which auto-starts a turn. A pruned session must come up IDLE, so
//     nothing here calls prompt().
//
// The instanceId AND the public sessionId are both preserved (only the backing
// id rotates), so the idle-wake graph, overage timers, the renew
// controller, every worker's `/mcp/<sessionId>` MCP URL and every id a
// conductor holds stay valid with no migration.
export async function pruneSession(this: Instance, { cutTurnIndex, keepLatestTurns, pruneThinking = false, inputMode = 'truncate' }: { cutTurnIndex?: unknown; keepLatestTurns?: unknown; pruneThinking?: unknown; inputMode?: unknown } = {}): Promise<Record<string, unknown>> {
  // THE interlock. A prune sets `_mutating`, which makes prompt()
  // 409 — and a renewal's reseed IS a prompt(). Interleaving them would clear the
  // context and then lose the summary. Refuse instead of auditing interleavings
  // after the fact. Checked before the `_mutating` guard so the more specific
  // reason wins. This is the REST/internal path, so a throw is the convention
  // here (matching setModel's SESSION_BUSY).
  this._assertNoRotationInFlight();
  if (this._mutating) {
    throw httpError(409, 'another rewind/fork/prune is in progress');
  }
  const backingId = this.backingSessionId;
  if (!backingId) {
    throw httpError(400, 'no sessionId — instance has not yet received a turn');
  }
  if (this.status === 'turn') {
    throw httpError(409, 'cannot prune during a running turn — interrupt first');
  }
  // Validate what can be validated BEFORE the kill — no reason to tear down a
  // live subprocess for a request that was always going to be rejected. The
  // cutTurnIndex range check can't move here (it needs the turn count, which
  // means reading the file); that one throws post-kill and is why the catch
  // below has to be able to fail safe.
  const effInputMode = inputMode === undefined ? 'truncate' : inputMode as string;
  if (!INPUT_MODES.has(effInputMode)) {
    throw Object.assign(
      new Error(`inputMode must be one of ${[...INPUT_MODES].join('|')}`), { statusCode: 400 },
    );
  }
  this._beginMutation('prune');
  this.beginRotation('prune');
  // The relaunch window (see _beginRelaunch): a normal session relaunches right
  // after the kill and must not be archived or dropped out from under it.
  this._beginRelaunch();
  let rotationOk = false;
  const oldSid = backingId;
  // Server-minted, up front. Unlike a renewal (where the CLI mints and the
  // file already exists before we hear about it), prune CAN be durable before
  // anything acts on the new id — so it is.
  const newSid = randomUUID();
  try {
    // Kill first so the CLI can't flush a stale tail into the jsonl while we
    // read it.
    if (this.proc) await this.kill({ graceMs: 300 });

    const { saved, turnCount, cutTurnIndex: cut } = await pruneSessionToNewId({
      place: this.transcriptPlace,
      sessionId: oldSid,
      cutTurnIndex: cutTurnIndex as number | undefined,
      keepLatestTurns: keepLatestTurns as number | undefined,
      pruneThinking: !!pruneThinking,
      inputMode: effInputMode as 'truncate' | 'minimal',
      mode: this.mode,
      newSessionId: newSid,
    });

    // Durable, AWAITED, and allowed to throw — the file is on disk and no
    // process has seen the new id yet, so this is the one rotation that can be
    // recorded before first use. `reason:'prune'` is load-bearing: this
    // segment is a filtered COPY that OVERLAPS its predecessor, so a future
    // multi-segment reader must never concatenate across it (a `renew`
    // boundary it must). The rollback below reverts the record, so a throw
    // inside launch() can never leave a segment the process never ran.
    if (this.sessionId) await recordRotation(this.sessionId, newSid, 'prune');

    this._wipeForResume();
    this._skipUsageSeed = true;
    this._segments.push(newSid);
    // The public id is pinned across this rotation — only backingSessionId
    // moves, and spawn() sets it from `resume`.
    await this.launch({ resume: newSid, cause: 'prune' });
    await this._awaitRelaunchConfirmed();
    // Archive the pre-prune transcript now that the pruned one is running (the
    // new segment already inherited persistent in recordRotation). Awaited so the
    // REST response can't beat the archive into the sidebar refresh.
    await retireSegment(oldSid).catch(() => {});

    rotationOk = true;
    return { oldSessionId: oldSid, newSessionId: newSid, turnCount, cutTurnIndex: cut, saved };
  } catch (e) {
    // The subprocess is already dead by the time most of this can throw, and
    // the transform has real failure surface (writeAtomic, copySubAgentDir, a
    // launch that can't spawn). Without this the instance is left wedged: no
    // proc, no respawn, and the user's only recovery is a manual resume.
    //
    // Failing safe back to the UNPRUNED session is always possible: Prune only
    // ever writes a new file, so the original jsonl is intact by construction.
    // Best-effort — a failure here is already the error path, and `e` (the real
    // cause) must be what surfaces.
    // Undo the recorded segment BEFORE relaunching from the original, so a
    // failure anywhere after recordRotation cannot leave the chain pointing at
    // a file this process never ran. Best-effort: `e` is what must surface.
    if (this.sessionId) await revertRotation(this.sessionId, newSid).catch(() => {});
    const at = this._segments.lastIndexOf(newSid);
    if (at !== -1) this._segments.splice(at, 1);
    // Reap a live-but-unconfirmed relaunch (and any pre-spawn mount
    // scaffolding) before relaunching the original.
    await this.kill({ graceMs: 300 }).catch(() => {});
    this._wipeForResume();
    // `_skipUsageSeed` may already be set for the PRUNED session's replay. The
    // recovery replays the ORIGINAL instead, whose jsonl usage is accurate —
    // leaving the flag set would suppress a perfectly good ctx reading and
    // strand the recovered session on `ctx —` until its next turn.
    this._skipUsageSeed = false;
    this.backingSessionId = oldSid;
    try {
      await this.launch({ resume: oldSid, cause: 'prune' });
      await this._awaitRelaunchConfirmed();
    } catch {
      // Both relaunches failed: nothing left running, and the window's close
      // settles the session as dead (a normal one archived and dropped).
      await this.kill({ graceMs: 300 }).catch(() => {});
    }
    throw e;
  } finally {
    await this._announceOverageDrop();
    this._endMutation();
    // Prune comes up IDLE with no turn, so the completion event is the ONLY wake
    // point — including on the failure path, where the recovery relaunch also
    // lands idle and an owner must not be left hanging on heartbeats. Ahead of
    // _endRelaunch, so the wake fires while the instance is still registered.
    this.endRotation({ ok: rotationOk, comesUpIdle: true });
    this._endRelaunch();
  }
}

// Wipe in-memory state (ring buffer, parser, leaf marker, pending hook
// resolutions) before a resume that will call loadHistory(). Without this,
// a respawn into an instance that still has prior events would replay the
// persisted transcript on top of the existing ring and every message would
// render twice. Also broadcasts `snapshot_reset` so subscribed clients
// clear their conversation DOM before the new replay starts streaming.
export function _wipeForResume(this: Instance, extra: Record<string, unknown> = {}): void {
  this.ring.clear();
  this._userEchoCount = 0;
  this._questionAnswers = new QuestionAnswerCorrelator();
  this._liveThinkingTokens = null;
  // The replay about to run feeds _emitUi, so the live quiescence scan must
  // start from the same blank state the ring does.
  this._quiescence = new QuiescenceScan();
  this._clearInterruptArm();
  this._turnForceAborted = false;
  // A rewind/respawn rewrites the CLI's prefix, so the pre-wipe context reading
  // must not leak into the replayed session (it would over-report a rewound
  // session's fill until its first live message_start).
  this._dropContextReading();
  // The turn the wipe cut short never reaches turn_end; its estimated calls
  // must not count toward the next turn's.
  this._cacheEstimate.abandonTurn();
  this.parser.reset();
  this._lastLeafUuid = null;
  this._planFiles.reset();
  // A rewind/respawn rewrites the CLI's prefix, so a command still running on
  // the system belongs to a conversation the worker no longer has. Stop it —
  // and NOTE that the redirect keeps serving this session afterwards, which is
  // why close() re-arms rather than staying torn down.
  void this._redirect?.close();
  // Per-turn cache-miss capture is owned by _setStatus (into-'turn' reset)
  // and the spawn() that always follows a wipe. But a rewind/respawn rewrites
  // the CLI's prefix, so the stale _prevTurnPrefix must NOT drive a cross-turn
  // verdict next turn: invalidate the baseline (a cold rewind still flags via
  // the fallback creation>read rule; a warm-but-smaller one is correctly not).
  this._prefixBaselineInvalid = true;
  this.emit('snapshot_reset', { ...this._snapshotForReset(), ...extra });
}

// Snapshot frame used at rewind broadcast time. Mirrors the shape of the
// `snapshot` WS frame so the client can apply it through the same path.
export function _snapshotForReset(this: Instance): { id: string; project: string; status: string; mode: string; sessionId: string | null; events: unknown[] } {
  return {
    id: this.id,
    project: this.project,
    status: 'spawning',
    mode: this.mode,
    sessionId: this.sessionId,
    events: [],
  };
}
