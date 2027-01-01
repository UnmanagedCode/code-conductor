// The app's data spine: REST refreshers, session selection, the WebSocket
// router (snapshot / reset_snapshot / segment / event / status / instances /
// projects) and the first-connect anchor restore. UI features subscribe to the
// stores and to app events; nothing here touches the DOM beyond the URL hash.
import { bus, connect, send, type BusEventMap } from '@shared/ws';
import { ApiError, apiFetch } from '@shared/http';
import type { SessionSpawner } from '@shared/wireRows';
import { sessionViewOnly, setInstanceSessionLookup } from '@shared/viewOnly';
import { readSessionAnchor, writeSessionAnchor, pushSessionAnchor, consumeStashedAnchor } from '@shared/anchor';
import { onPlace } from '@shared/place';
import { appStore, activeInstance, findInstance, worktreeRemoved, type AppState, type StaleList } from '@/state/app';
import { syncRoute, routeStore } from '@/state/route';
import type { Instance } from '@/state/types';
import type { UiEvent } from '@shared/uiEvent';
import { ConversationModel } from '@/conversation/model';
import { CardInputs } from '@/conversation/cardInputs';
import { createLazyHistory } from '@/conversation/lazyHistory';
import { createStickyPrompt } from '@/conversation/stickyPrompt';
import { getTaskTracker, getUsageTracker, rateLimits, trackerSignal } from './trackers';
import { emit } from './events';
import { closeSidebarOnMobile, closeSidebarOnRestore } from './ui';
import { resumeSession } from './sessionActions';
import { beginGesture, gestureOvertaken, gestureSelected } from './gestures';
import { startPristineWatch } from './pristine';
import { openFocusedSession } from './focus';
import { focusState, pageFocus } from '@shared/focus';
import { sidebarPage } from '@/state/embed';
import { handOffInstance, handOffSession } from './sessionHandoff';
import { startAgoTick } from './agoTick';
import { startAccountUsagePolling } from './accountUsage';
import { isLiveStatus } from '@shared/conductors';

export { send };

/** Keyed by the public session id, which holds across resume and respawn, as composer drafts are. */
export const cardInputs = new CardInputs(() => activeInstance(appStore.get())?.sessionId ?? null);

export const conversation = new ConversationModel({
  cardInputs,
  onAssistantText: (node) => emit('assistantText', { text: node.buffer, nodeId: node.id }),
});

export const lazyHistory = createLazyHistory({
  model: conversation,
  getActiveId: () => appStore.get().activeId,
  // A reopened session has no instance: it pages from disk, by session id.
  pageUrl: (id) => {
    const inst = activeInstance(appStore.get());
    return inst?.ended?.source === 'session' && inst.sessionId
      ? `/api/sessions/${encodeURIComponent(inst.sessionId)}/lineage-events`
      : `/api/instances/${encodeURIComponent(id)}/lineage-events`;
  },
  isEnded: () => !!activeInstance(appStore.get())?.ended,
});

export const stickyPrompt = createStickyPrompt({
  isConducted: () => !!activeInstance(appStore.get())?.conducted,
  getActiveId: () => appStore.get().activeId,
  history: lazyHistory,
  isHistoryReady: () => lazyHistory.isReady(),
});

// ── REST refreshers ──────────────────────────────────────────────────────

/** How long one attempt of a list read may run: well past a cold `/api/projects` under load. */
export const READ_TIMEOUT_MS = 15_000;

class ReadTimeout extends Error {
  constructor() { super(`list read timed out after ${READ_TIMEOUT_MS} ms`); }
}

/**
 * Reads of one list, never overlapping: at most one in flight plus one trailing
 * read, however many `refresh()` calls arrive. Hints come in bursts (two
 * projects created together; a status flip's `instances` and `projects`), so a
 * call made while a read is in flight JOINS the one trailing read, which starts
 * once that read settles (landed or failed). A joining call's promise therefore
 * settles only after a read that started after the call, so when it resolves
 * the store holds a list at least as new as that call, and reads cannot land out
 * of order. A call that starts a read settles when that read does.
 * `supersede()` drops the result of the read in flight (a trailing read started
 * later is unaffected), for a change that read cannot reflect; the call that
 * started it still settles when it does, with its result unapplied.
 *
 * One read is one attempt, plus one retry if that attempt runs past
 * `READ_TIMEOUT_MS`: the hung request is aborted and the retry starts after it,
 * inside the same read, so callers keep waiting on it and it never runs beside
 * another. A second timeout fails the read like any failed read, and a failure
 * that is not a timeout is not retried. A read therefore settles within twice
 * the timeout, so a refresh that starts after a hung read is never held by it,
 * while a call that joins one waits for the read in flight and then for its own
 * trailing read, each up to twice the timeout.
 */
function coalescedReads<T>(read: (signal: AbortSignal) => Promise<T>, apply: (data: T) => void) {
  type Waiter = { resolve: () => void; reject: (e: unknown) => void };
  let generation = 0;
  let running = false;
  let trailing: { promise: Promise<void> } & Waiter | null = null;

  const attempt = async (): Promise<T> => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { ctl.abort(); reject(new ReadTimeout()); }, READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([read(ctl.signal), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  const start = (): Promise<void> => {
    const mine = generation;
    running = true;
    const p = (async () => {
      let data: T;
      try {
        data = await attempt();
      } catch (e) {
        if (!(e instanceof ReadTimeout)) throw e;
        data = await attempt();
      }
      if (mine === generation) apply(data);
    })();
    const settled = () => {
      const next = trailing;
      trailing = null;
      if (!next) { running = false; return; }
      start().then(next.resolve, next.reject);
    };
    p.then(settled, settled);
    return p;
  };

  return {
    refresh(): Promise<void> {
      if (!running) return start();
      if (!trailing) {
        let waiter!: Waiter;
        const promise = new Promise<void>((resolve, reject) => { waiter = { resolve, reject }; });
        trailing = { promise, ...waiter };
      }
      return trailing.promise;
    },
    supersede() { generation++; },
  };
}

type SideRead = { ok: true; value: unknown } | { ok: false; error: unknown };
const sideRead = (url: string, signal: AbortSignal): Promise<SideRead> =>
  apiFetch(url, { signal }).then((value): SideRead => ({ ok: true, value }), (error: unknown): SideRead => ({ ok: false, error }));

const projectReads = coalescedReads(
  (signal) => apiFetch('/api/projects', { signal }),
  (projects) => { appStore.set({ projects: Array.isArray(projects) ? projects : [], projectsLoaded: true }); },
);

const sideReads = coalescedReads((signal) => Promise.all([
    sideRead('/api/workspaces', signal),
    sideRead('/api/projects/.conduct/sessions', signal),
    sideRead('/api/conductors/projects', signal),
  ]), ([workspaces, conductSessions, conductorSpawns]) => {
  const prev = appStore.get().staleLists;
  const failed: StaleList[] = [];
  const patch: Partial<AppState> = {};
  const settle = (list: StaleList, read: SideRead, write: (value: unknown) => void) => {
    if (read.ok) { write(read.value); return; }
    failed.push(list);
    if (!prev.includes(list)) console.warn(`${list} read failed; keeping the last list:`, read.error);
  };
  settle('workspaces', workspaces, (v) => {
    patch.workspaces = Array.isArray(v) ? v.map((w: { name?: string }) => w.name).filter(Boolean) as string[] : [];
  });
  settle('conductSessions', conductSessions, (v) => { patch.conductSessions = Array.isArray(v) ? v : []; });
  settle('conductorSpawns', conductorSpawns, (v) => {
    patch.conductorSpawns = v && typeof v === 'object' ? (v as AppState['conductorSpawns']) : {};
  });
  const same = failed.length === prev.length && failed.every((l, i) => l === prev[i]);
  appStore.set({ ...patch, staleLists: same ? prev : failed });
});
/**
 * Read the project list and the side lists, each applied when it lands: the
 * project list may wait on git, and the others must not wait with it. Resolves
 * once reads of all four that started after the call have landed, and rejects
 * when the project read fails; a side list that fails keeps its last value.
 */
export const refreshProjects = (): Promise<void> =>
  Promise.all([projectReads.refresh(), sideReads.refresh()]).then(() => {});

const instanceReads = coalescedReads(
  (signal) => apiFetch<Instance[]>('/api/instances', { signal }),
  (data: Instance[]) => {
    instancesLanded = true;
    const instances = Array.isArray(data) ? data : [];
    const s = appStore.get();
    // A list that carries the pristine conductor takes over from the slot.
    const slot = s.pristine;
    // The shown instance left every list (killed, or a normal worker that exited): its pane stays, read-only.
    const shown = s.activeId ? s.instances.find((i) => i.id === s.activeId) : undefined;
    const ended = shown && !instances.some((i) => i.id === shown.id) ? endedFrom(shown) : null;
    appStore.set({
      instances,
      ...(slot && instances.some((i) => i.id === slot.id) ? { pristine: null } : {}),
      ...(ended ? { ended } : {}),
    });
    emit('instances');
    followLive();
  },
);
/**
 * The read-only pane's session came live (the boot restore or its conductor resumed it): select it, with no
 * gesture. Only while the session view shows that session: a full-page view stays, and the pane follows on
 * the route change that brings the session view back.
 */
function followLive() {
  const { ended, activeId, instances } = appStore.get();
  if (!ended || activeId !== ended.id) return;
  const { view, sessionId } = routeStore.get().route;
  if (view !== 'session' || sessionId !== ended.sessionId) return;
  const live = instances.find((i) => i.sessionId === ended.sessionId && isLiveStatus(i.status));
  if (live) selectInstance(live.id);
}
/** `inst` as the ended pane shows it: a live status reads as exited. */
function endedFrom(inst: Instance): Instance {
  const status = isLiveStatus(inst.status) ? 'exited' : inst.status;
  return {
    ...inst, status, displayStatus: status,
    ended: { source: 'instance', worktreeName: inst.worktree?.worktreeName ?? null },
  };
}

/** Whether this controller has applied an instance list: until then an anchor naming no listed session is the restore's to judge. */
let instancesLanded = false;
export const refreshInstances = instanceReads.refresh;

/**
 * Apply an instance the server just created, before any list read: a read
 * already in flight predates it and is dropped, and a trailing read replaces it.
 * A pristine one no list carries goes into the slot instead (app/pristine.ts).
 */
export function adoptInstance(inst: Instance) {
  if (inst.pristine) {
    appStore.set({ pristine: inst });
    emit('instances');
    return;
  }
  instanceReads.supersede();
  const { instances } = appStore.get();
  const i = instances.findIndex((x) => x.id === inst.id);
  appStore.set({ instances: i < 0 ? [...instances, inst] : instances.map((x, j) => (j === i ? inst : x)) });
  emit('instances');
  refreshInstances().catch((e) => console.warn('refreshInstances after a create failed:', e));
}

function patchInstance(id: string, patch: Partial<Instance>) {
  const { instances, pristine } = appStore.get();
  if (pristine?.id === id) {
    const next = { ...pristine, ...patch };
    // A restart model switch's own kill reports exited/crashed while `modelSwitch`
    // is set; only a dead status outside a switch ends the conductor.
    const ended = (next.status === 'exited' || next.status === 'crashed') && !next.modelSwitch;
    appStore.set({ pristine: ended ? null : next });
  }
  const i = instances.findIndex((x) => x.id === id);
  if (i < 0) return;
  const next = instances.slice();
  next[i] = { ...instances[i], ...patch };
  appStore.set({ instances: next });
}

// ── Selection ────────────────────────────────────────────────────────────

/** `gesture`: the `beginGesture()` token of the async gesture making this selection; a pick omits it. */
export type SelectOptions = { push?: boolean; userGesture?: boolean; gesture?: number };

/** The session last subscribed (by `subscribe`) since the socket last opened; that `open` re-subscribes any other. */
let subscribedSinceOpen: string | null = null;

/** Subscribe `id` and record it, so the `open` whose reads are in flight adds no second subscribe for it. */
export function subscribe(id: string | null) {
  subscribedSinceOpen = id;
  if (id) send('subscribe', { id });
}

/** Subscribe `id` unless it is already the session subscribed on this socket: a second subscribe costs a second server snapshot and a second history read. */
export function ensureSubscribed(id: string) {
  if (id !== subscribedSinceOpen) subscribe(id);
}

/** Select `id` (or none). Another session's transcript is cleared; re-selecting the shown one keeps it until the new snapshot replaces it. */
export function selectInstance(id: string | null, opts: SelectOptions = {}) {
  // The sidebar page shows no session: a user's pick goes to the host, anything else (a restore, a refresh) does nothing.
  if (sidebarPage()) {
    if (opts.userGesture) void handOffInstance(id);
    return;
  }
  if (opts.userGesture) gestureSelected(opts.gesture);
  const prev = appStore.get().activeId;
  if (prev && prev !== id) send('unsubscribe', { id: prev });
  // Re-selecting the shown live session keeps its transcript: the snapshot its re-subscribe brings replaces it in place, as a reconnect's does.
  const reselect = id !== null && prev === id && appStore.get().ended === null;
  appStore.set({ activeId: id, ended: null });
  if (!reselect) {
    conversation.clear();
    lazyHistory.reset();
  }
  const inst = id ? findInstance(appStore.get(), id) : null;
  emit('select', { id, sessionId: inst?.sessionId ?? null, userGesture: !!opts.userGesture });
  subscribe(id);
  // The hash carries the sessionId (stable across crash / resume), not the instance id.
  if (opts.push) pushSessionAnchor(inst?.sessionId || null);
  else writeSessionAnchor(inst?.sessionId || null);
  syncRoute();
  if (opts.userGesture) closeSidebarOnMobile(); else closeSidebarOnRestore();
}

/**
 * Show a session that has no instance, read-only: its transcript pages from disk
 * (newest first) and the composer stays disabled. The anchor names it, so a
 * reload reopens it the same way. With `userGesture` the open behaves as a user's
 * pick: it overtakes pending gestures, and the dock collapses where `select` says so.
 * `restored`: it opened by itself, so it leaves a menu the user is in.
 */
export function openEndedSession({ sessionId, project, worktreeName, title = null, push = false, userGesture = false, restored = false }: { sessionId: string; project: string; worktreeName: string | null; title?: string | null; push?: boolean; userGesture?: boolean; restored?: boolean }) {
  if (sidebarPage()) {
    if (userGesture) void handOffSession(sessionId);
    return Promise.resolve();
  }
  if (userGesture) gestureSelected();
  const prev = appStore.get().activeId;
  if (prev) send('unsubscribe', { id: prev });
  const ended: Instance = {
    id: `ended:${sessionId}`, project, sessionId, status: 'exited', displayStatus: 'exited', mode: 'plan', title, worktree: null,
    ended: { source: 'session', worktreeName },
  };
  appStore.set({ activeId: ended.id, ended });
  conversation.clear();
  lazyHistory.reset();
  emit('select', { id: ended.id, sessionId, userGesture });
  if (push) pushSessionAnchor(sessionId); else writeSessionAnchor(sessionId);
  syncRoute();
  if (restored) closeSidebarOnRestore(); else closeSidebarOnMobile();
  void adoptEndedSpawner(ended);
  return lazyHistory.openNewest();
}

/** Puts the session's recorded spawn lineage on its ended pane, so the header can offer Back to the owner. A pane that has moved on is left alone. */
async function adoptEndedSpawner(ended: Instance): Promise<void> {
  try {
    const body = await apiFetch<SessionSpawner | null>(`/api/sessions/${encodeURIComponent(ended.sessionId!)}/spawner`);
    if (body?.conducted !== true || appStore.get().ended !== ended) return;
    appStore.set({ ended: { ...ended, conducted: true, parentSessionId: body.parentSessionId, rootSessionId: body.rootSessionId } });
  } catch (e) {
    console.warn('ended pane: spawner read failed:', e);
  }
}

/**
 * Select a live instance owning `sessionId`, or locate it on disk. A session
 * that is not live opens read-only (the Ended pane, whose Resume is the explicit
 * action): only a user's lookup (a notification click) resumes it. An automatic
 * lookup (no user gesture, e.g. the first-connect restore) never starts a session
 * and yields to a session selected while it runs: that one stands, with its
 * anchor. A user's lookup yields only to a selection made by a gesture started
 * after it, never to the restore.
 */
export async function resumeSessionByAnchor(anchor: string, { clearAnchorOnMiss = true, userGesture = false, push = false } = {}): Promise<boolean> {
  if (sidebarPage()) {
    if (userGesture) void handOffSession(anchor);
    return true;
  }
  const live = appStore.get().instances.find((i) => i.sessionId === anchor);
  if (live) {
    selectInstance(live.id, { userGesture, push });
    return true;
  }
  const selected = appStore.get().activeId;
  const gesture = userGesture ? beginGesture() : undefined;
  const overtaken = () => (gesture === undefined ? appStore.get().activeId !== selected : gestureOvertaken(gesture));
  const clear = () => { if (clearAnchorOnMiss) { writeSessionAnchor(null); syncRoute(); } };
  try {
    // A pristine conductor no list carries is looked up, never resumed.
    const pristine = await apiFetch<Instance>(`/api/sessions/${encodeURIComponent(anchor)}/pristine`)
      .catch((e) => { if (e instanceof ApiError) return null; throw e; });
    if (overtaken()) return true;
    if (pristine) {
      adoptInstance(pristine);
      selectInstance(pristine.id, { userGesture, push });
      return true;
    }
    // A refusal (no such session) is a miss; a network failure is the catch's.
    const hit = await apiFetch<{ project: string; worktreeName: string | null; archived: boolean } | null>(`/api/sessions/${encodeURIComponent(anchor)}/locate`)
      .catch((e) => { if (e instanceof ApiError) return null; throw e; });
    if (overtaken()) return true;
    if (!hit) { clear(); return false; }
    // An archived session is never resurrected from a link, one whose worktree
    // is gone cannot be, and no page load resumes a stopped one: each opens
    // read-only. Only a user's lookup resumes.
    if (!userGesture || sessionViewOnly(anchor) || hit.archived || worktreeRemoved(appStore.get().projects, hit.project, hit.worktreeName)) {
      void openEndedSession({ sessionId: anchor, project: hit.project, worktreeName: hit.worktreeName, push, restored: !userGesture });
      return true;
    }
    appStore.set({ sidebarStatus: { text: 'Resuming session…', warn: true } });
    try {
      await resumeSession({ projectName: hit.project, worktreeName: hit.worktreeName, sessionId: anchor, silent: true, gesture });
    } finally {
      appStore.set({ sidebarStatus: null });
    }
    return true;
  } catch (e) {
    console.warn('opening session from anchor failed', e);
    if (overtaken()) return true;
    clear();
    return false;
  }
}

/**
 * A notification click names an instance and/or a session; land on whichever still exists. `server`: the click is
 * another cc's, which this page shows (public/sw.js); its own page finds the session.
 */
export async function handleNotificationClick(data: { server?: string; instanceId?: string; sessionId?: string } | null) {
  if (!data) return;
  emit('showPage', { server: data.server ?? null, sessionId: data.sessionId ?? null });
  if (data.server) return;
  const { instances } = appStore.get();
  const target = (data.instanceId && instances.find((i) => i.id === data.instanceId))
    || (data.sessionId && instances.find((i) => i.sessionId === data.sessionId))
    || null;
  if (target) {
    selectInstance(target.id, { userGesture: true });
    return;
  }
  if (data.sessionId) await resumeSessionByAnchor(data.sessionId, { clearAnchorOnMiss: false, userGesture: true });
}

// ── Event replay ─────────────────────────────────────────────────────────

function replay(m: { id: string; events?: UiEvent[] }, isActive: boolean) {
  const tracker = getTaskTracker(m.id);
  const usage = getUsageTracker(m.id);
  const run = () => {
    for (const ev of m.events ?? []) {
      const prev = tracker.completedBatches.length;
      tracker.apply(ev);
      usage.apply(ev);
      if (isActive) {
        conversation.apply(ev);
        if (tracker.completedBatches.length > prev) {
          conversation.apply({ kind: 'task_completion', tasks: tracker.completedBatches[tracker.completedBatches.length - 1].tasks });
        }
      }
    }
  };
  if (isActive) conversation.batch(run);
  else run();
  trackerSignal.bump();
}

// Event kinds that move the header (model, context %, rate limits).
const HEADER_EVENTS = new Set(['turn_end', 'message_start', 'context_usage']);
const HEADER_SYSTEM = new Set(['init', 'model_changed', 'rate_limit_event']);

let lifetime: AbortController | null = null;

/** Remove every listener startController installed (tests; a hot reload). */
export function stopController() {
  lifetime?.abort();
  lifetime = null;
  setInstanceSessionLookup(null);
}

export function startController() {
  if (lifetime) return;
  lifetime = new AbortController();
  const { signal } = lifetime;
  // The UI mode's interact exception names sessions; a frame names an instance.
  setInstanceSessionLookup((id) => appStore.get().instances.find((i) => i.id === id)?.sessionId ?? null);
  const listen = <K extends keyof BusEventMap>(t: K, fn: (e: BusEventMap[K]) => void) => bus.addEventListener(t, fn, { signal });

  listen('snapshot', (e) => {
    const m = e.detail;
    const tracker = getTaskTracker(m.id);
    tracker.reset();
    if (m.tasksAtTailStart?.length) tracker.seedActive(m.tasksAtTailStart);
    const usage = getUsageTracker(m.id);
    usage.reset();
    if (m.lastContextUsage) usage.seedContext(m.lastContextUsage);
    const isActive = m.id === appStore.get().activeId;
    if (isActive) {
      conversation.clear();
      conversation.setCurrentSegment(m.currentSegmentId ?? null);
      conversation.segmentId = m.tailSegmentId ?? null;
    }
    replay(m, isActive);
    patchInstance(m.id, {
      autoApprovePlan: !!m.autoApprovePlan,
      ...(typeof m.playbookEnforcement === 'string' ? { playbookEnforcement: m.playbookEnforcement } : {}),
      interrupting: !!m.interrupting,
    });
    if (!isActive) return;
    lazyHistory.init(m);
    if (typeof m.droppedText === 'string') emit('prefill', { text: m.droppedText });
  });

  listen('reset_snapshot', (e) => {
    const m = e.detail;
    getTaskTracker(m.id).reset();
    getUsageTracker(m.id).reset();
    const isActive = m.id === appStore.get().activeId;
    if (isActive) {
      conversation.clear();
      lazyHistory.reset();
    }
    replay(m, isActive);
    if (isActive && typeof m.droppedText === 'string') emit('prefill', { text: m.droppedText });
  });

  listen('segment', (e) => {
    const m = e.detail;
    if (m.id !== appStore.get().activeId) return;
    conversation.segmentId = m.currentSegmentId ?? null;
    conversation.setCurrentSegment(m.currentSegmentId ?? null);
  });

  listen('event', (e) => {
    const m = e.detail;
    const tracker = getTaskTracker(m.id);
    const prev = tracker.completedBatches.length;
    tracker.apply(m.ev);
    getUsageTracker(m.id).apply(m.ev);
    rateLimits.apply(m.ev);
    const k = m.ev?.kind;
    if (HEADER_EVENTS.has(k) || (m.ev?.kind === 'system' && HEADER_SYSTEM.has(m.ev.subtype))) trackerSignal.bump();
    if (m.id !== appStore.get().activeId) return;
    // A live history_replayed: the server put a resume/respawn/rewind's
    // history in the ring without streaming it. Pull it as a reload does — the
    // snapshot tail (which carries this divider) plus lazy scroll-back.
    if (m.ev?.kind === 'system' && m.ev.subtype === 'history_replayed') { subscribe(m.id); return; }
    conversation.apply(m.ev);
    if (tracker.completedBatches.length > prev) {
      conversation.apply({ kind: 'task_completion', tasks: tracker.completedBatches[tracker.completedBatches.length - 1].tasks });
    }
  });

  listen('status', (e) => {
    const m = e.detail;
    patchInstance(m.id, {
      status: m.status,
      mode: m.mode,
      model: m.model,
      ...(typeof m.backend === 'string' ? { backend: m.backend } : {}),
      sessionId: m.sessionId,
      ...(typeof m.autoApprovePlan === 'boolean' ? { autoApprovePlan: m.autoApprovePlan } : {}),
      ...(typeof m.playbookEnforcement === 'string' ? { playbookEnforcement: m.playbookEnforcement } : {}),
      interrupting: !!m.interrupting,
      modelSwitch: m.modelSwitch ?? null,
      modelSwitchFailure: m.modelSwitchFailure ?? null,
      rewriteBlocksPrompts: !!m.rewriteBlocksPrompts,
    });
  });

  // A refused read keeps the last list; the next hint retries.
  listen('instances', () => { refreshInstances().catch((e) => console.warn('refreshInstances on a hint failed:', e)); });
  listen('projects', () => { refreshProjects().catch((e) => console.warn('refreshProjects on a hint failed:', e)); });

  listen('close', () => {
    appStore.set({ connection: 'reconnecting', everDropped: true });
  });

  // Back / forward between session anchors (e.g. back from a worker to its conductor): select the
  // session the entry names if it is listed, else clear the anchor, so a reload never resumes it.
  signal.addEventListener('abort', routeStore.subscribe(followLive));
  signal.addEventListener('abort', onPlace('popstate', () => {
    if (routeStore.get().route.view !== 'session') return;
    const anchor = readSessionAnchor();
    const { instances, pristine } = appStore.get();
    const live = anchor ? instances.find((i) => i.sessionId === anchor) ?? (pristine?.sessionId === anchor ? pristine : null) : null;
    const target = live?.id ?? null;
    // Focus mode (either source) has no sidebar to land on: an unlisted anchor (an exited focused conductor) opens read-only.
    if (!target && anchor && focusState() !== null) {
      void resumeSessionByAnchor(anchor, { clearAnchorOnMiss: false });
      return;
    }
    if (target !== appStore.get().activeId) selectInstance(target);
    else if (anchor && !target && instancesLanded) {
      writeSessionAnchor(null);
      syncRoute();
    }
  }));

  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'cc-notification-click') void handleNotificationClick(event.data);
    }, { signal });
  }
  addEventListener('cc-notification-click', (event) => void handleNotificationClick((event as CustomEvent).detail), { signal });

  let firstConnect = true;
  let opens = 0;
  instancesLanded = false;
  listen('open', async () => {
    const gen = ++opens;
    // A selection made before now subscribed on no socket, or on one that closed.
    subscribedSinceOpen = null;
    appStore.set({ connection: 'open' });
    // A refused read keeps the last list; the open still restores and re-subscribes.
    await refreshProjects().catch((e) => console.warn('refreshProjects on open failed:', e));
    await refreshInstances().catch((e) => console.warn('refreshInstances on open failed:', e));
    if (firstConnect) {
      firstConnect = false;
      if (!appStore.get().activeId && routeStore.get().route.view === 'session') {
        const anchor = readSessionAnchor() || (pageFocus() ? null : consumeStashedAnchor());
        if (anchor && (await resumeSessionByAnchor(anchor))) return;
        // No anchor resolved: the focus names the session to open (the server's health focus, else the page's `?focus=` marker).
        void openFocusedSession({ signal, refreshInstances, hasActive: () => appStore.get().activeId !== null, resumeSessionByAnchor });
      }
    }
    // A newer open owns the socket now, and re-subscribes the active session itself.
    if (gen !== opens) return;
    // The slot's conductor may have been reaped, or have changed status, while this socket was down.
    const slot = appStore.get().pristine;
    if (slot?.sessionId) {
      const found = await apiFetch<Instance>(`/api/sessions/${encodeURIComponent(slot.sessionId)}/pristine`)
        .then((inst) => inst, (e) => (e instanceof ApiError ? 'gone' as const : null));
      if (gen !== opens) return;
      const s = appStore.get();
      if (found && s.pristine?.id === slot.id) {
        if (found === 'gone') appStore.set({ pristine: null, ...(s.activeId === slot.id ? { activeId: null } : {}) });
        else appStore.set({ pristine: found });
      }
    }
    const { activeId } = appStore.get();
    if (activeId && activeId !== subscribedSinceOpen && findInstance(appStore.get(), activeId)) subscribe(activeId);
  });

  startPristineWatch(signal);
  startAgoTick(signal);
  startAccountUsagePolling(signal);
  connect();
}

export function getActiveInstance() {
  return activeInstance(appStore.get());
}
