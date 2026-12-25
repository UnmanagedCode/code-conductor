// Parent side of the bridge's session awareness (optional host capability, see
// docs/plugins/runtime.md → Bridge protocol): tells plugin frames which session is
// active and carries out their `openSession` / `sendPrompt` / `setChip` / `clearChip` calls. Frame
// attribution lives in PluginFrames; this module owns what the messages mean.
import { ApiError, apiFetch } from '@shared/http';
import { isLiveStatus } from '@shared/conductors';
import { ViewOnlyError } from '@shared/viewOnly';
import { openEndedSession, selectInstance } from '@/app/controller';
import { activeInstance, appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import { promptSendable, sendPrompt, type PromptBody } from '@/features/composer/send';
import { pluginFrames } from './plugins';
import { handleChipCall } from './pluginChip';

export type BridgeSession = { sessionId: string; project: string; worktree: string | null };

/** The active session (`appStore.activeId`), or null when none is selected or it has no session id yet. */
export function activeSessionPayload(): BridgeSession | null {
  const inst = activeInstance(appStore.get());
  if (!inst?.sessionId) return null;
  return { sessionId: inst.sessionId, project: inst.project, worktree: inst.worktree?.worktreeName ?? inst.ended?.worktreeName ?? null };
}

const sessionMsg = (session: BridgeSession | null) => ({ cc: 1, type: 'session', session });

/** Bound on the `locate` read; the same bound `shared/ws.ts` puts on a send's ack. */
const LOCATE_TIMEOUT_MS = 10_000;

class LocateTimeout extends Error {}

type EndedPlace = { project: string; worktreeName: string | null; title: string | null };
type Lookup = { inst: Instance } | { ended: EndedPlace } | { code: 'SESSION_UNKNOWN' | 'LOOKUP_FAILED' };

/** A live instance carrying `sessionId`, else where the ended session is, else why there is none. */
async function lookup(sessionId: string): Promise<Lookup> {
  const s = appStore.get();
  const carrying = [...s.instances, ...(s.pristine ? [s.pristine] : [])].filter((i) => i.sessionId === sessionId);
  const live = carrying.find((i) => isLiveStatus(i.status));
  if (live) return { inst: live };
  if (carrying.length) {
    const dead = carrying[0];
    return { ended: { project: dead.project, worktreeName: dead.worktree?.worktreeName ?? null, title: dead.title ?? null } };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new LocateTimeout()), LOCATE_TIMEOUT_MS);
  try {
    // apiFetch may not honour the signal in every path, so the timeout also races the read.
    const hit = await Promise.race([
      apiFetch<{ project: string; worktreeName: string | null; archived: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/locate`, { signal: ctl.signal }),
      new Promise<never>((_, reject) => ctl.signal.addEventListener('abort', () => reject(new LocateTimeout()))),
    ]);
    return { ended: { project: hit.project, worktreeName: hit.worktreeName, title: null } };
  } catch (e) {
    return { code: e instanceof ApiError ? 'SESSION_UNKNOWN' : 'LOOKUP_FAILED' };
  } finally {
    clearTimeout(timer);
  }
}

type Reply = (m: unknown) => void;
type Sent = { ok: true } | { ok: false; code: string };

/** Sends a page's text to `inst` as its composer's Send does, and says how that went: `sendPrompt` and a chat widget's `sendReply` alike. */
export async function deliverPrompt(inst: Instance, body: PromptBody): Promise<Sent> {
  if (!isLiveStatus(inst.status)) return { ok: false, code: 'SESSION_NOT_LIVE' };
  if (!promptSendable(inst)) return { ok: false, code: 'SESSION_NOT_READY' };
  try {
    await sendPrompt(inst, body);
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e instanceof ViewOnlyError ? 'VIEW_ONLY' : 'SEND_FAILED' };
  }
}

async function handleCall(d: { type: string; id: string; sessionId?: unknown; text?: unknown; title?: unknown; data?: unknown }, pluginId: string): Promise<{ ok: true; live?: boolean } | { ok: false; code: string }> {
  if (d.type === 'setChip' || d.type === 'clearChip') return handleChipCall(d);
  const sendingText = d.type === 'sendPrompt';
  if (typeof d.sessionId !== 'string' || !d.sessionId) return { ok: false, code: 'INVALID_ARGUMENT' };
  if (sendingText && (typeof d.text !== 'string' || !d.text.trim())) return { ok: false, code: 'INVALID_ARGUMENT' };
  const found = await lookup(d.sessionId);
  if ('code' in found) return { ok: false, code: found.code };
  if (!sendingText) {
    if ('ended' in found) {
      // The reply does not wait on the transcript read; lazyHistory logs a failed one.
      void openEndedSession({ sessionId: d.sessionId, ...found.ended, userGesture: true });
      return { ok: true, live: false };
    }
    selectInstance(found.inst.id, { userGesture: true });
    return { ok: true, live: true };
  }
  if ('ended' in found) return { ok: false, code: 'SESSION_NOT_LIVE' };
  return deliverPrompt(found.inst, { text: (d.text as string).trim(), plugin: pluginId });
}

/** Registers the bridge handler and broadcasts the active session on change; the returned function undoes both. */
export function startPluginSessionBridge(): () => void {
  let lastKey = JSON.stringify(activeSessionPayload());
  const offStore = appStore.subscribe(() => {
    const payload = activeSessionPayload();
    const key = JSON.stringify(payload);
    if (key === lastKey) return;
    lastKey = key;
    pluginFrames.broadcast(sessionMsg(payload));
  });
  pluginFrames.setBridgeHandler({
    ready: (reply: Reply) => reply(sessionMsg(activeSessionPayload())),
    call: (d, reply: Reply, pluginId) => {
      // Exactly one reply per received call: an unexpected throw is HOST_ERROR.
      handleCall(d, pluginId)
        .catch((e): { ok: false; code: string } => {
          console.error('plugin bridge call failed', e);
          return { ok: false, code: 'HOST_ERROR' };
        })
        .then((r) => reply({ cc: 1, type: 'result', id: d.id, ...r }));
    },
  });
  return () => {
    offStore();
    pluginFrames.setBridgeHandler(null);
  };
}
