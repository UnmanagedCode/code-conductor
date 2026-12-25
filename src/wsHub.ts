// WebSocket hub. One /ws endpoint multiplexes subscriptions to many instances.
//
// Client → server messages are dispatched in the `switch (msg.t)` below; see
// the cases for the authoritative set.
//
// Server → client: every frame is a member of `ServerFrame` (shared/wsFrames.ts),
// and each JSON.stringify below is checked against its member, except the ack
// reply, whose echoed reqId is `unknown`.
//   * After a subscribe, no event/segment/reset_snapshot frame for the instance
//     precedes its snapshot; those emitted while it is built follow it, in order.
//     A status frame is not held.
//   * Older history (ring and earlier segments) is paged via
//     GET /api/instances/:id/lineage-events.
//   * A `projects` frame also follows every src/projectsChanged.ts signal and a
//     background measurement that found something else than clients were
//     answered (src/projectsCache.ts), and a `topics` frame every landed src/topics.ts mutation.

import { WebSocket } from 'ws';
import type { WebSocketServer } from 'ws';
import { forget, invalidate, onFactsOutdated } from './projectsCache.ts';
import { onProjectsChanged } from './projectsChanged.ts';
import { onTopicsChanged } from './topics.ts';
import { PLAYBOOK_ENFORCEMENT_MODES, isPlaybookEnforcement } from './playbooks.ts';
import { isKnownTier } from './modelVersions.ts';
import { getTierBackend, getTierEffort, isKnownBackend, isKnownBinding } from './appSettings.ts';
import type { InstanceManagerLike, InstanceLike, InstanceSummary } from './instanceTypes.ts';
import type { PromptAuthor, UiEvent } from '../shared/uiEvent.ts';
import type {
  SnapshotFrame, ResetSnapshotFrame, ResetSnapshotPayload, EventFrame, SegmentFrame, StatusFrame,
  InstancesHintFrame, ProjectsHintFrame, TopicsHintFrame, HelloFrame, ErrorFrame, ChipFrame,
} from '../shared/wsFrames.ts';
import type { ContextChip } from '../shared/wireRows.ts';
import { composeChipMessage } from '../shared/contextChip.ts';
import { isSlug } from './identifiers.ts';
import { WIDGET_REPLY_ID_RE, type WidgetReply } from '../shared/widget.ts';
import { currentSegmentScope, segmentOfSeq, insertRingSeamDividers } from './eventArchive.ts';

export interface WsHubOptions {
  wss: WebSocketServer;
  instances: InstanceManagerLike;
}

export function attachWsHub({ wss, instances }: WsHubOptions): void {
  const subscribers = new Map<string, Set<WebSocket>>(); // instanceId -> Set<ws>
  // Per-instance frames held back from a socket while its subscribe snapshot is
  // being built (ws -> instanceId -> frames), flushed right after the snapshot.
  const pending = new WeakMap<WebSocket, Map<string, string[]>>();

  function subsFor(id: string): Set<WebSocket> {
    let s = subscribers.get(id);
    if (!s) { s = new Set(); subscribers.set(id, s); }
    return s;
  }

  instances.on('event', ({ id, ev, pullOnly }: { id: string; ev: UiEvent; pullOnly?: boolean }) => {
    // Replayed history reaches a client through the snapshot it pulls after
    // the live `history_replayed`, never as one frame per event.
    if (pullOnly) return;
    const subs = subscribers.get(id);
    if (subs) {
      const inst = instances.get(id);
      const frames: string[] = [];
      // Every init — the spawn's and every rotation's — is preceded by the
      // authoritative current segment, so the client never has to infer it from
      // a divider (one is not drawn when the rotation init lands on the ring
      // floor). The seams are already current here: markSeam runs before the
      // init's emit.
      if (inst && ev?.kind === 'system' && ev.subtype === 'init' && !ev.parentToolUseId) {
        frames.push(JSON.stringify({ t: 'segment', id, currentSegmentId: currentSegmentScope(inst).segmentId } satisfies SegmentFrame));
      }
      const out = inst && ev ? insertRingSeamDividers([ev], inst.ring.seams, inst.ring.trimmedBefore) : [ev];
      for (const e of out) frames.push(JSON.stringify({ t: 'event', id, ev: e } satisfies EventFrame));
      for (const ws of subs) for (const msg of frames) sendInstanceFrame(ws, id, msg);
    }
  });

  instances.on('status', (summary: InstanceSummary) => {
    const subs = subscribers.get(summary.id);
    const payload = JSON.stringify({
      t: 'status',
      id: summary.id,
      status: summary.status,
      sessionId: summary.sessionId,
      mode: summary.mode,
      model: summary.model ?? null,
      // Moves with a cross-backend model switch, so it rides here rather than
      // waiting for the `instances` refetch.
      backend: summary.backend,
      autoApprovePlan: !!summary.autoApprovePlan,
      playbookEnforcement: summary.playbookEnforcement,
      interrupting: !!summary.interrupting,
      modelSwitch: summary.modelSwitch ?? null,
      modelSwitchFailure: summary.modelSwitchFailure ?? null,
      rewriteBlocksPrompts: !!summary.rewriteBlocksPrompts,
    } satisfies StatusFrame);
    if (subs) for (const ws of subs) safeSend(ws, payload);
    broadcastAll(JSON.stringify({ t: 'instances' } satisfies InstancesHintFrame));
    // Status flips (especially the post-turn transition back to `idle`)
    // mean the CLI has flushed its session jsonl to disk, so per-project
    // session summary numbers may have just changed. Nudge clients to
    // re-fetch /api/projects — otherwise the sidebar's `summary.count`
    // stays stale at the page-load value and a Sessions subnode can
    // vanish when the last live instance is removed.
    broadcastAll(JSON.stringify({ t: 'projects' } satisfies ProjectsHintFrame));
  });

  // The session's context chip changed: through sendInstanceFrame, so it stays
  // behind the snapshot a subscribe is building (whose own `chip` field is the
  // value at capture).
  instances.on('chip', ({ id, chip }: { id: string; chip: ContextChip | null }) => {
    const subs = subscribers.get(id);
    if (!subs) return;
    const msg = JSON.stringify({ t: 'chip', id, chip } satisfies ChipFrame);
    for (const ws of subs) sendInstanceFrame(ws, id, msg);
  });

  instances.on('list_changed', () => {
    broadcastAll(JSON.stringify({ t: 'instances' } satisfies InstancesHintFrame));
    broadcastAll(JSON.stringify({ t: 'projects' } satisfies ProjectsHintFrame));
  });

  // A change cc made to the project list, a workspace, a worktree or a
  // project's refs, from any surface (src/projectsChanged.ts). Dropping the
  // named projects' cached facts comes first, so the read a frame causes cannot
  // be answered from them.
  onProjectsChanged((projects, reregistered) => {
    for (const name of projects) (reregistered.has(name) ? forget : invalidate)(name);
    broadcastAll(JSON.stringify({ t: 'projects' } satisfies ProjectsHintFrame));
  });

  // A project's facts turned out different from what a read was answered with.
  onFactsOutdated(() => {
    broadcastAll(JSON.stringify({ t: 'projects' } satisfies ProjectsHintFrame));
  });

  // A topics mutation landed (src/topics.ts): the topic list or a membership.
  onTopicsChanged(() => {
    broadcastAll(JSON.stringify({ t: 'topics' } satisfies TopicsHintFrame));
  });

  instances.on('subscription_changed', () => {
    broadcastAll(JSON.stringify({ t: 'instances' } satisfies InstancesHintFrame));
  });

  // A worker's playbook binding just spawned or moved stage — same hint as a
  // status flip, no `projects` companion since session lists don't change.
  instances.on('playbook_changed', () => {
    broadcastAll(JSON.stringify({ t: 'instances' } satisfies InstancesHintFrame));
  });

  // A session's turn marks (unread state) changed — the instances list carries
  // them, and no session list or git fact moved, so no `projects` companion.
  instances.on('turn_marks', () => {
    broadcastAll(JSON.stringify({ t: 'instances' } satisfies InstancesHintFrame));
  });

  // Rewind: server-side, the instance's ring buffer was just wiped and the
  // subprocess respawned against a truncated jsonl. Subscribers need to
  // drop their current conversation DOM before the new spawn's history
  // lands — that's what `reset_snapshot` does; the history itself follows as a
  // pulled snapshot after the live `history_replayed`. Same shape as
  // `snapshot` so the client can apply it through the same path.
  instances.on('snapshot_reset', (snap: ResetSnapshotPayload) => {
    const subs = subscribers.get(snap.id);
    if (!subs) return;
    const msg = JSON.stringify({ t: 'reset_snapshot', ...snap } satisfies ResetSnapshotFrame);
    for (const ws of subs) sendInstanceFrame(ws, snap.id, msg);
  });

  function broadcastAll(msg: string): void {
    for (const ws of wss.clients) safeSend(ws, msg);
  }

  function safeSend(ws: WebSocket, msg: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(msg); } catch { /* ignore */ }
    }
  }

  // The event, segment and reset_snapshot frames go through here, so none of
  // them can overtake the snapshot a subscribe is building. A status frame is
  // not held: the client's snapshot handler does not depend on its order.
  function sendInstanceFrame(ws: WebSocket, id: string, msg: string): void {
    const held = pending.get(ws)?.get(id);
    if (held) held.push(msg);
    else safeSend(ws, msg);
  }

  // The subscribe snapshot. Everything it carries from the ring is captured in
  // ONE synchronous step together with joining the subscriber set and starting
  // the hold, and the tail is copied there: an open text/thinking slot grows in
  // place (EventLog.push folds later same-block deltas into it and emits them
  // seq-less), so a copy taken later would also hold a delta the held frames
  // carry. The snapshot is therefore the ring as of the capture and the held
  // frames are exactly what was emitted after it — the client appends a held
  // delta onto the frozen slot as it does for any mid-block subscribe — so
  // nothing at the seam is lost or doubled however long the await runs
  // (reconstructActiveTasks can read the archive).
  async function sendSnapshot(ws: WebSocket, id: string, inst: InstanceLike): Promise<void> {
    subsFor(id).add(ws);
    const held: string[] = [];
    let mine = pending.get(ws);
    if (!mine) { mine = new Map(); pending.set(ws, mine); }
    mine.set(id, held);
    try {
      // Tail-only snapshot: at most ORCH_SNAPSHOT_TAIL (default DEFAULT_SNAPSHOT_TAIL)
      // trailing events, snapped to a turn boundary. tailStartSeq > 0
      // tells the client older history exists — it lazy-loads it via
      // GET /api/instances/:id/lineage-events?before=<seq>.
      const tail = inst.snapshotTail();
      const trimmedBefore = inst.ring.trimmedBefore;
      const tailStartSeq = tail.length ? Number(tail[0]._seq) : trimmedBefore;
      const tailSegmentId = segmentOfSeq(inst.ring.seams, tailStartSeq) ?? inst.backingSessionId ?? null;
      const currentSegmentId = currentSegmentScope(inst).segmentId ?? null;
      const events: UiEvent[] = insertRingSeamDividers(tail, inst.ring.seams, trimmedBefore).map(ev => ({ ...ev }));
      const liveThinkingTokens = inst.liveThinkingTokens;
      const lastContextUsage = inst.lastContextUsage;
      const tasksAtTailStart = await inst.reconstructActiveTasks(tailStartSeq);
      // Re-attach the ephemeral thinking-token counter when a block is
      // still streaming (the per-token events aren't retained in the ring
      // — see EventLog.push). Appended LAST so the client applies it to
      // the reconstructed open thinking block; seq-less so it never enters
      // dedup/paging.
      if (liveThinkingTokens != null) {
        events.push({ kind: 'system', subtype: 'thinking_tokens',
          data: { estimated_tokens: liveThinkingTokens } });
      }
      // Fork prefill rides the new instance's first snapshot as
      // `droppedText` (consumed once — later subscribes get null),
      // the inline analogue of rewind's `reset_snapshot` droppedText.
      const droppedText = inst.consumePrefill();
      safeSend(ws, JSON.stringify({
        t: 'snapshot',
        id: inst.id,
        project: inst.project,
        status: inst.status,
        mode: inst.mode,
        sessionId: inst.sessionId,
        autoApprovePlan: !!inst.autoApprovePlan,
        playbookEnforcement: inst.playbookEnforcement,
        interrupting: !!inst.interrupting,
        events,
        tailStartSeq,
        trimmedBefore,
        // Provenance of the tail's first event, and the segment rewind/fork
        // may act on — the client keys its user-bubble actions on the two.
        tailSegmentId,
        currentSegmentId,
        // In-flight task batch as of the tail start, so the client panel
        // reflects a batch whose TaskCreate is below the tail.
        tasksAtTailStart,
        // Current context-size reading (last message_start.usage, or
        // context_usage.usage on a backend whose message_start is
        // all-zero), so the client's UsageTracker seeds correctly when the
        // tail's quiescent snap left every message_start below the window —
        // the case for a turn whose final text block is longer than the
        // tail — and, for a context_usage reading, at any tail length,
        // since that kind is never retained. A FIELD, not
        // an appended event like the thinking counter above: a synthetic
        // message_start in events[] would also reach conversation.apply.
        lastContextUsage,
        // Captured with the rest of the build's reads; a change after it is a
        // held `chip` frame.
        chip: inst.contextChip.get(),
        ...(droppedText != null ? { droppedText } : {}),
      } satisfies SnapshotFrame));
    } finally {
      // Flushed even when the build threw, so no live frame is lost.
      mine.delete(id);
      for (const msg of held) safeSend(ws, msg);
    }
  }

  wss.on('connection', (ws) => {
    let subscribeChain: Promise<void> = Promise.resolve();
    ws.on('message', async (raw) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw.toString()) as Record<string, unknown>; }
      catch { safeSend(ws, JSON.stringify({ t: 'error', message: 'invalid json' } satisfies ErrorFrame)); return; }

      const reply = (ok: boolean, error?: string) => safeSend(ws, JSON.stringify({ t: 'ack', reqId: msg.reqId ?? null, ok, error }));
      const id = typeof msg.id === 'string' && msg.id ? msg.id : null;
      const inst: InstanceLike | undefined = id ? instances.get(id) : undefined;

      try {
        const t = typeof msg.t === 'string' ? msg.t : '';
        switch (t) {
          case 'subscribe': {
            if (!inst || !id) { reply(false, 'unknown instance'); return; }
            // Serialized per connection: two subscribes on one socket never
            // build their snapshots, or hold its frames, at the same time.
            const run = subscribeChain.then(() => sendSnapshot(ws, id, inst));
            subscribeChain = run.catch(() => {});
            await run;
            reply(true);
            return;
          }
          case 'unsubscribe': {
            if (id) subscribers.get(id)?.delete(ws);
            reply(true);
            return;
          }
          case 'prompt': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            const atts = Array.isArray(msg.attachments)
              ? msg.attachments.filter(a =>
                  !!a && typeof a === 'object' &&
                  typeof (a as { name?: unknown }).name === 'string' &&
                  typeof (a as { dataBase64?: unknown }).dataBase64 === 'string' &&
                  typeof (a as { mediaType?: unknown }).mediaType === 'string',
                )
              : [];
            // One frame backs FOUR human surfaces — the composer, the plan
            // Approve/Reject card, the AskUserQuestion card and a chat widget's
            // reply — all the human's, so all are authored `human` — and a plugin
            // page's `ccBridge.sendPrompt`, whose frame names the plugin and is
            // authored `plugin-page:<id>`. Mid-turn is
            // the normal case for all of them. On a model that
            // silently drops a mid-turn injection the text is parked behind a
            // block-edge stop instead. `reply(true)` stays in this tick either way:
            // shared/ws.ts rejects a pending ack after 10s and sendCardAnswer's
            // onFail re-opens the card, so waiting on the unbounded stop would make
            // every deferred card answer falsely report failure.
            //
            // Only the composer's Send names a context chip (`chip: <rev>`), so
            // the cards, a widget and the plugin bridge never consume one. `take` and the
            // start of promptOrQueueSteer share a tick, so two sockets sending
            // the same rev deliver the chip once; a stale rev is text only.
            const typed = String(msg.text ?? '');
            // A widget's reply names the tool call the widget belongs to. This is the
            // only place one is accepted; the session records it beside the text.
            let widgetReplies: WidgetReply[] | undefined;
            if (msg.widgetReply !== undefined) {
              if (typeof msg.widgetReply !== 'string' || !WIDGET_REPLY_ID_RE.test(msg.widgetReply)) { reply(false, 'widgetReply must be a tool use id'); return; }
              if (!typed.trim()) { reply(false, 'a widget reply needs text'); return; }
              if (msg.chip !== undefined) { reply(false, 'a widget reply carries no context chip'); return; }
              widgetReplies = [{ toolUseId: msg.widgetReply, text: typed }];
            }
            if (msg.plugin !== undefined && !isSlug(msg.plugin)) { reply(false, 'plugin must be a plugin id'); return; }
            const author: PromptAuthor = msg.plugin === undefined ? 'human' : `plugin-page:${msg.plugin}`;
            let taken: ContextChip | null = null;
            if (msg.chip !== undefined) {
              if (!Number.isSafeInteger(msg.chip)) { reply(false, 'chip must be a revision number'); return; }
              taken = inst.contextChip.take(msg.chip as number);
              if (!taken && !typed && !atts.length) {
                reply(false, 'nothing to send: the context chip changed');
                return;
              }
            }
            try {
              await inst.promptOrQueueSteer(taken ? composeChipMessage(taken, typed) : typed, atts, { author, ...(widgetReplies ? { widgetReplies } : {}) });
            } catch (err) {
              if (taken) inst.contextChip.restore(taken);
              throw err;
            }
            reply(true);
            return;
          }
          case 'mode': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            await inst.setMode(String(msg.mode));
            reply(true);
            return;
          }
          case 'model': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            // The client names exactly one target: a TIER, which the server
            // resolves against the CURRENT stored binding (and applies its
            // effort), or a {model, backend} pair — the backend never inferred —
            // which must be a binding Settings → Models would accept (it keeps
            // the session's effort). Either may land on another backend.
            // Instance.switchModel picks the path (live for Claude→Claude, a
            // restart otherwise) and refuses a removed backend BACKEND_GONE. A
            // restart acks once it is ACCEPTED; its outcome arrives as
            // status/events.
            if (('tier' in msg) === ('model' in msg)) {
              reply(false, 'the model frame names exactly one of `tier` or `model`');
              return;
            }
            if ('model' in msg) {
              const model = typeof msg.model === 'string' ? msg.model.trim() : '';
              const backend = typeof msg.backend === 'string' ? msg.backend.trim() : '';
              if (!backend) { reply(false, 'a model pick names its backend'); return; }
              if (isKnownBackend(backend) && !isKnownBinding({ backend, model })) {
                reply(false, `model '${model}' is not registered on backend '${backend}'`);
                return;
              }
              await inst.switchModel({ model, backend, effort: inst.effort });
              reply(true);
              return;
            }
            if ('backend' in msg) {
              reply(false, 'a tier pick names no backend — the server resolves its binding');
              return;
            }
            const tier = typeof msg.tier === 'string' ? msg.tier.trim() : '';
            if (!isKnownTier(tier)) { reply(false, `unknown tier '${tier}'`); return; }
            const { model, backend } = getTierBackend(tier);
            await inst.switchModel({ model, backend, effort: getTierEffort(tier) });
            reply(true);
            return;
          }
          case 'effort': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            // Level validation + the idle-only 409 both live in the setter; the
            // router's catch turns either throw into `reply(false, message)`.
            inst.setEffort(String(msg.effort));
            reply(true);
            return;
          }
          case 'interrupt': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            await inst.interrupt({ force: !!msg.force });
            reply(true);
            return;
          }
          case 'kill': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            await inst.kill({ actor: { type: 'human' } });
            reply(true);
            return;
          }
          case 'auto_approve_plan': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            inst.setAutoApprovePlan(!!msg.enabled);
            reply(true);
            return;
          }
          // Presence of a pristine conductor (src/pristine.ts); a no-op on any other.
          case 'pristine_view': {
            if (!inst || !id) { reply(false, 'unknown instance'); return; }
            instances.pristine.view(id, ws);
            reply(true);
            return;
          }
          case 'pristine_draft': {
            if (!inst || !id) { reply(false, 'unknown instance'); return; }
            instances.pristine.draft(id, typeof msg.text === 'string' ? msg.text : '');
            reply(true);
            return;
          }
          case 'pristine_leave': {
            if (!inst || !id) { reply(false, 'unknown instance'); return; }
            instances.pristine.leave(id, ws, typeof msg.text === 'string' ? msg.text : undefined);
            reply(true);
            return;
          }
          case 'playbook_enforcement': {
            if (!inst) { reply(false, 'unknown instance'); return; }
            // Ingress validation — the setter takes an already-narrowed mode.
            if (!isPlaybookEnforcement(msg.mode)) {
              reply(false, `mode must be one of ${PLAYBOOK_ENFORCEMENT_MODES.join(' | ')}`);
              return;
            }
            inst.setPlaybookEnforcement(msg.mode, { actor: { type: 'human' } });
            reply(true);
            return;
          }
          default:
            reply(false, `unknown message type: ${t}`);
        }
      } catch (e) {
        reply(false, (e as Error).message ?? 'error');
      }
    });

    ws.on('close', () => {
      for (const subs of subscribers.values()) subs.delete(ws);
      instances.pristine.drop(ws);
    });

    safeSend(ws, JSON.stringify({ t: 'hello' } satisfies HelloFrame));
  });
}
