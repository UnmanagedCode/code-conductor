// User-triggered session / project / worktree mutations, shared by the
// sidebar, the session header, the conversation and the commit-history view.
import { ApiError, apiFetch } from '@shared/http';
import { closeActionOf, stopNeedsConfirm } from '@shared/closeAction';
import { isLiveStatus } from '@shared/conductors';
import { readSessionAnchor, writeSessionAnchor } from '@shared/anchor';
import { sessionViewOnly } from '@shared/viewOnly';
import { appStore, activeInstance } from '@/state/app';
import { syncRoute } from '@/state/route';
import { sidebarPage } from '@/state/embed';
import type { Instance, PostWorktreeHook, Project } from '@/state/types';
import { confirmDialog, toast } from '@/ui/feedback';
import { ensureSubscribed, openEndedSession, refreshInstances, refreshProjects, selectInstance } from './controller';
import { emit } from './events';
import { handOffSession } from './sessionHandoff';
import { hookOutputTail, hookResultLabel } from './hookResult';
import { hookFailed } from '@shared/worktreeHook';
import { beginGesture, gestureOvertaken } from './gestures';

const instances = () => appStore.get().instances;
const activeId = () => appStore.get().activeId;
/** Closing the active session is no selection; it drops the anchor naming that session, so a reload resumes nothing. */
function clearActive() {
  const closed = activeInstance(appStore.get())?.sessionId;
  appStore.set({ activeId: null, ended: null });
  if (closed && readSessionAnchor() === closed) {
    writeSessionAnchor(null);
    syncRoute();
  }
}

export async function persistSession({ projectName, instanceId, preview }: { projectName: string; instanceId: string; preview?: string | null }) {
  if (!instanceId) return;
  const isConductor = projectName === '.conduct';
  const ok = await confirmDialog({
    title: isConductor ? 'Make this conductor persistent?' : `Keep this session in ${projectName}?`,
    description: `${preview || '(no preview yet)'}\n\n${isConductor
      ? 'It will move to Inactive instead of being archived when it stops.'
      : 'It will stay listed in Sessions instead of being archived when it stops.'}`,
    confirmLabel: 'Make persistent',
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/instances/${encodeURIComponent(instanceId)}/persist`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    await refreshInstances();
  } catch (e: any) {
    toast.error('Could not make the session persistent', e.message);
  }
}

export function loadSessions(projectName: string, worktreeName?: string | null) {
  const url = worktreeName
    ? `/api/projects/${encodeURIComponent(projectName)}/worktrees/${encodeURIComponent(worktreeName)}/sessions`
    : `/api/projects/${encodeURIComponent(projectName)}/sessions`;
  return apiFetch(url);
}

export async function resumeSession({
  projectName, worktreeName, sessionId, silent = false, gesture,
}: { projectName: string; worktreeName?: string | null; sessionId: string; silent?: boolean; gesture?: number }) {
  // The sidebar page resumes nothing: the host opens the session, before any POST or status line.
  if (sidebarPage()) { void handOffSession(sessionId); return; }
  // A read-only session (shared/viewOnly.ts sessionViewOnly) opens in the Ended pane, never spawns.
  if (sessionViewOnly(sessionId)) { void openEndedSession({ sessionId, project: projectName, worktreeName: worktreeName ?? null }); return; }
  // Every resume is a user's (`gesture`: the token of the click that started it, else its own) and
  // yields only to a newer gesture's. `silent` (a notification click) quietly selects a live owner on a 409.
  const token = gesture ?? beginGesture();
  const wanted = () => !gestureOvertaken(token);
  try {
    let inst: Instance;
    try {
      inst = await apiFetch<Instance>('/api/instances', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: projectName, resume: sessionId, worktree: worktreeName || undefined }),
      });
    } catch (e) {
      if (silent && e instanceof ApiError) {
        // A concurrent resume (e.g. the server's restart restore) may already own it.
        await refreshInstances();
        const live = instances().find((i) => i.sessionId === sessionId);
        if (live && wanted()) selectInstance(live.id, { userGesture: true, gesture: token });
        return;
      }
      throw e;
    }
    await refreshProjects();
    await refreshInstances();
    if (wanted()) selectInstance(inst.id, { userGesture: true, gesture: token });
  } catch (e: any) {
    if (silent) { console.warn('notification resume failed', e); return; }
    toast.error('Resume failed', e.message);
  }
}

/** A session's REST base under its project or worktree, plus `suffix`. */
export function archivedSessionUrl(project: string, worktreeName: string | null | undefined, sessionId: string, suffix: string) {
  const enc = encodeURIComponent;
  const base = worktreeName
    ? `/api/projects/${enc(project)}/worktrees/${enc(worktreeName)}/sessions/${enc(sessionId)}`
    : `/api/projects/${enc(project)}/sessions/${enc(sessionId)}`;
  return base + suffix;
}

/**
 * Un-archive a session (a no-op when it is not archived), then resume it, which
 * selects it. A session already live again (resumed elsewhere, or by a restart)
 * is selected instead: the server refuses a second resume.
 */
export async function restoreSession({ projectName, worktreeName, sessionId }: { projectName: string; worktreeName: string | null; sessionId: string }) {
  const live = instances().find((i) => i.sessionId === sessionId && isLiveStatus(i.status));
  if (live) {
    selectInstance(live.id, { userGesture: true });
    return;
  }
  try {
    await apiFetch(archivedSessionUrl(projectName, worktreeName, sessionId, '/restore'), { method: 'POST' });
  } catch (e: any) {
    toast.error('Restore failed', e.message);
    return;
  }
  emit('sessionsStale', null);
  await resumeSession({ projectName, worktreeName, sessionId });
}

export async function rewindActiveSession(userMessageIndex: number, text: string) {
  const id = activeId();
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Rewind to here?',
    description: 'Everything after this message is discarded. The composer is prefilled with this prompt so you can edit and resend it.',
    confirmLabel: 'Rewind',
    destructive: true,
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/instances/${encodeURIComponent(id)}/rewind`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userMessageIndex, text }),
    });
  } catch (e: any) {
    toast.error('Rewind failed', e.message);
  }
}

export async function forkActiveSession(userMessageIndex: number, text: string) {
  const id = activeId();
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Fork from here?',
    description: 'A new session starts from the conversation up to this message. The original is left intact, and the composer is prefilled with this prompt.',
    confirmLabel: 'Fork',
  });
  if (!ok) return;
  await postFork(id, { userMessageIndex, text });
}

/** Fork the whole conversation so far into a new session (the ⋮ menu's Fork session…). */
export async function forkWholeSession(instanceId: string) {
  const ok = await confirmDialog({
    title: 'Fork this session?',
    description: 'A new session starts from the whole conversation so far. The original is left intact.',
    confirmLabel: 'Fork',
  });
  if (!ok) return;
  await postFork(instanceId, {});
}

/** Undo the renewal at a "Context renewed" divider: the session goes back to the conversation before its request. */
export async function rewindRenewal(segmentId: string) {
  const id = activeId();
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Undo this renewal?',
    description: 'The session goes back to the conversation from before the renewal request. Everything after the renewal is discarded — fork from the divider instead to keep it.',
    confirmLabel: 'Undo renewal',
    destructive: true,
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/instances/${encodeURIComponent(id)}/rewind`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boundary: segmentId }),
    });
  } catch (e: any) {
    toast.error('Undo renewal failed', e.message);
  }
}

/** Fork a new session from the conversation before the renewal at a "Context renewed" divider. */
export async function forkRenewal(segmentId: string) {
  const id = activeId();
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Fork from before this renewal?',
    description: 'A new session starts from the conversation before this renewal request. The original is left intact.',
    confirmLabel: 'Fork',
  });
  if (!ok) return;
  await postFork(id, { boundary: segmentId });
}

/** POST a fork, then select the new session unless a later gesture took over; a refusal toasts. */
async function postFork(instanceId: string, body: { userMessageIndex: number; text: string } | { boundary: string } | Record<string, never>) {
  const gesture = beginGesture();
  try {
    const { instance } = await apiFetch<{ instance: Instance }>(`/api/instances/${encodeURIComponent(instanceId)}/fork`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    await refreshProjects();
    await refreshInstances();
    if (!gestureOvertaken(gesture)) selectInstance(instance.id, { userGesture: true, gesture });
  } catch (e: any) {
    toast.error('Fork failed', e.message);
  }
}

/** Deregister a project (and optionally delete its tree). The dialog lives in features/dialogs. */
export async function performProjectDelete({ name, deleteDirectory }: { name: string; deleteDirectory: boolean }) {
  const insts = instances().filter((i) => i.project === name);
  await apiFetch(`/api/projects/${encodeURIComponent(name)}`, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deleteDirectory }),
  });
  if (activeId() && insts.some((i) => i.id === activeId())) clearActive();
  await refreshProjects();
  await refreshInstances();
}

function sessionLabel(preview: string | null | undefined, sessionId: string) {
  return preview && preview !== '(new session)' && preview !== `${sessionId.slice(0, 8)}…` ? `“${preview}”` : `${sessionId.slice(0, 8)}…`;
}

export type CloseArgs = {
  projectName: string;
  worktreeName?: string | null;
  instanceId?: string | null;
  sessionId: string;
  preview?: string | null;
  status?: string | null;
  synthetic?: boolean;
  persistent?: boolean;
};

/** A session's ×: one step down from where it is (closeAction.ts decides stop vs archive). */
export function closeSession(args: CloseArgs) {
  return closeActionOf({ instanceId: args.instanceId ?? null, status: args.status ?? null, persistent: !!args.persistent }) === 'stop' ? stopSession(args) : archiveSession(args);
}

export async function stopSession({ projectName, worktreeName, instanceId, preview, sessionId, status }: CloseArgs) {
  if (!instanceId) return;
  if (stopNeedsConfirm(status) && !(await confirmDialog({
    title: `Stop session ${sessionLabel(preview, sessionId)}?`,
    description: 'It is still working, and the running work will be killed. The transcript is kept and the session stays resumable.',
    confirmLabel: 'Stop session',
    destructive: true,
  }))) return;
  try {
    await apiFetch(`/api/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE' });
    if (activeId() === instanceId) clearActive();
    emit('sessionsStale', { project: projectName, worktree: worktreeName ?? null });
    await refreshProjects();
    await refreshInstances();
  } catch (e: any) {
    toast.error('Could not stop the session', e.message);
  }
}

export async function archiveSession({ projectName, worktreeName, sessionId, preview, synthetic }: CloseArgs) {
  const ok = await confirmDialog({
    title: `Archive session ${sessionLabel(preview, sessionId)}?`,
    description: 'It moves to Settings → Archived. The transcript is kept and the session stays resumable.',
    confirmLabel: 'Archive',
  });
  if (!ok) return;
  if (synthetic) {
    try {
      const inst = instances().find((i) => i.sessionId === sessionId);
      // A 404 is an instance already gone: the archive the user asked for.
      if (inst) await apiFetch(`/api/instances/${encodeURIComponent(inst.id)}`, { method: 'DELETE' })
        .catch((e) => { if (!(e instanceof ApiError && e.status === 404)) throw e; });
      if (inst && activeId() === inst.id) clearActive();
      emit('sessionsStale', { project: projectName, worktree: worktreeName ?? null });
      await refreshProjects();
      await refreshInstances();
    } catch (e: any) {
      toast.error('Could not archive the session', e.message);
    }
    return;
  }
  const base = worktreeName
    ? `/api/projects/${encodeURIComponent(projectName)}/worktrees/${encodeURIComponent(worktreeName)}/sessions/${encodeURIComponent(sessionId)}/archive`
    : `/api/projects/${encodeURIComponent(projectName)}/sessions/${encodeURIComponent(sessionId)}/archive`;
  try {
    try {
      await apiFetch(base, { method: 'POST' });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
      await apiFetch(`${base}?force=1`, { method: 'POST' });
    }
    const inst = instances().find((i) => i.sessionId === sessionId);
    if ((inst && activeId() === inst.id) || showsEnded(sessionId)) clearActive();
    emit('sessionsStale', { project: projectName, worktree: worktreeName ?? null });
    await refreshProjects();
    await refreshInstances();
  } catch (e: any) {
    toast.error('Could not archive the session', e.message);
  }
}

/** Whether the pane shows `sessionId` as an ended session (no instance). */
const showsEnded = (sessionId: string) => {
  const ended = appStore.get().ended;
  return !!ended && ended.id === activeId() && ended.sessionId === sessionId;
};

export async function removeWorktree(project: string, worktreeName: string) {
  const ok = await confirmDialog({
    title: `Remove worktree ${worktreeName}?`,
    description: 'This deletes the worktree directory and its branch.',
    confirmLabel: 'Remove worktree',
    destructive: true,
  });
  if (!ok) return;
  const url = `/api/projects/${encodeURIComponent(project)}/worktrees/${encodeURIComponent(worktreeName)}`;
  try {
    try {
      await apiFetch(url, { method: 'DELETE' });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
      // The project's pre-delete hook failed: force cannot skip it, so offer none.
      const body = e.body as { code?: string; preWorktreeDelete?: PostWorktreeHook } | null;
      if (body?.code === 'PRE_DELETE_HOOK_FAILED') {
        const hook = body.preWorktreeDelete;
        toast.error('Pre-delete hook failed — worktree kept',
          [e.message, hook && hookResultLabel(hook), hook && hookOutputTail(hook)].filter(Boolean).join('\n'));
        return;
      }
      // Something other than a checkout at its path: force cannot help either.
      if (body?.code === 'CHECKOUT_NOT_A_DIRECTORY') throw e;
      if (!(await confirmDialog({ title: 'Force remove?', description: e.message, confirmLabel: 'Force remove', destructive: true }))) return;
      await apiFetch(`${url}?force=1`, { method: 'DELETE' });
    }
    await refreshProjects();
    await refreshInstances();
  } catch (e: any) {
    toast.error('Could not remove the worktree', e.message);
  }
}

export async function applySessionTitle(sessionId: string, title: string): Promise<string | null> {
  const result = await apiFetch<{ title?: string | null } | null>(`/api/sessions/${encodeURIComponent(sessionId)}/title`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title.trim().slice(0, 100) }),
  });
  const list = instances().map((i) => (i.sessionId === sessionId ? { ...i, title: result?.title ?? null } : i));
  appStore.set({ instances: list });
  await refreshProjects();
  return result?.title ?? null;
}

export type WorktreeTarget = { project: string; worktree: string };

/** The body of a worktree sync / merge / lock / rebase-prompt route (src/worktrees.ts). */
export type WorktreeOpResult = {
  ok: boolean;
  reason?: string;
  action?: string;
  newSha?: string;
  behind?: number;
  branch?: string;
  baseBranch?: string;
  postWorktreeMerge?: PostWorktreeHook;
  [k: string]: unknown;
};

function worktreeSession({ project, worktree }: WorktreeTarget): Instance | undefined {
  const mine = instances().filter((i) => i.project === project && i.worktree?.worktreeName === worktree);
  const live = mine.filter((i) => i.status !== 'crashed' && i.status !== 'exited');
  return live.find((i) => i.id === activeId()) ?? live[0] ?? mine.find((i) => i.id === activeId()) ?? mine[0];
}

async function refreshProjectsAfterOp() {
  try { await refreshProjects(); } catch (e) { console.warn('refreshProjects after worktree op failed:', e); }
}

export async function syncWorktree(target?: WorktreeTarget | null) {
  const id = activeId();
  if (!target && !id) return null;
  const url = target
    ? `/api/projects/${encodeURIComponent(target.project)}/worktrees/${encodeURIComponent(target.worktree)}/sync`
    : `/api/instances/${id}/sync`;
  try {
    const result = await apiFetch<WorktreeOpResult>(url, { method: 'POST' });
    if (!result.ok) {
      toast.error('Cannot sync', result.reason);
      return result;
    }
    if (result.action === 'already-in-sync') toast.info('Already up to date', 'The worktree matches its parent branch.');
    else if (result.action === 'fast-forwarded') toast.success('Worktree synced', `Now at ${result.newSha?.slice(0, 12) ?? '?'}.`);
    else if (result.action === 'rebased') toast.success('Worktree rebased', `Rebased onto ${result.newSha?.slice(0, 12) ?? '?'}. Merge it from the worktree's commit history when ready.`);
    await refreshProjectsAfterOp();
    if (result.action === 'commit-required' || result.action === 'rebase-conflict') {
      await offerRebasePrompt(target ? worktreeSession(target) : instances().find((i) => i.id === id), result);
    }
    return result;
  } catch (e: any) {
    toast.error('Sync failed', e.message);
    return null;
  }
}

async function offerRebasePrompt(inst: Instance | undefined, result: WorktreeOpResult) {
  const what = result.action === 'commit-required'
    ? `has uncommitted changes and is ${result.behind} commit(s) behind ${result.baseBranch}`
    : `conflicts with ${result.baseBranch}. The automatic rebase was aborted, so nothing changed`;
  if (!inst || inst.status === 'crashed' || inst.status === 'exited') {
    toast.warning('Worktree needs a rebase', `This worktree ${what}. No agent is running here: resume the session (or rebase ${result.branch} yourself), then sync again.`);
    return;
  }
  const who = inst.title || `session ${(inst.sessionId || inst.id).slice(0, 8)}`;
  const ok = await confirmDialog({
    title: 'Ask the agent to rebase?',
    description: `This worktree ${what}.\n\nSending the rebase prompt to ${who} starts a turn in that session. Watch the conversation for REBASE_DONE, then merge from the worktree's commit history.`,
    confirmLabel: 'Send rebase prompt',
  });
  if (!ok) return;
  try {
    const sent = await apiFetch<WorktreeOpResult>(`/api/instances/${inst.id}/rebase-prompt`, { method: 'POST' });
    if (!sent.ok) toast.error('Cannot ask the agent to rebase', sent.reason);
    else toast.success('Rebase prompt sent', 'Watch the conversation for REBASE_DONE, then merge from the commit history.');
  } catch (e: any) {
    toast.error('Rebase prompt failed', e.message);
  }
}

export async function mergeWorktree(target: WorktreeTarget) {
  const ok = await confirmDialog({
    title: 'Merge into the parent branch?',
    description: "This worktree's branch is merged into the parent with a merge commit.",
    confirmLabel: 'Merge',
  });
  if (!ok) return null;
  try {
    const result = await apiFetch<WorktreeOpResult>(`/api/projects/${encodeURIComponent(target.project)}/worktrees/${encodeURIComponent(target.worktree)}/merge`, { method: 'POST' });
    if (result.ok) {
      const hook = result.postWorktreeMerge;
      const named = hook && (hook.ran || hook.skipped) ? ` Post-merge hook: ${hookResultLabel(hook)}.` : '';
      toast.success('Merged into parent', `Now at ${result.newSha?.slice(0, 12) ?? '?'}.${named}`);
      if (hook && hookFailed(hook)) {
        toast.warning(hook.ran || hook.error ? 'Post-merge hook failed' : 'Post-merge hook not run',
          [hookResultLabel(hook), hookOutputTail(hook)].filter(Boolean).join('\n'));
      }
      await refreshProjectsAfterOp();
    } else {
      toast.error('Cannot merge', result.reason);
    }
    return result;
  } catch (e: any) {
    toast.error('Merge failed', e.message);
    return null;
  }
}

export async function setWorktreeLock(target: WorktreeTarget, locked: boolean) {
  try {
    const result = await apiFetch<WorktreeOpResult>(`/api/projects/${encodeURIComponent(target.project)}/worktrees/${encodeURIComponent(target.worktree)}/lock`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ locked }),
    });
    if (result.ok) await refreshProjectsAfterOp();
    else toast.error('Cannot change the lock', result.reason);
    return result;
  } catch (e: any) {
    toast.error('Lock failed', e.message);
    return null;
  }
}

export async function respawnActive() {
  const id = activeId();
  if (!id) return;
  try {
    await apiFetch(`/api/instances/${id}/respawn`, { method: 'POST' });
    await refreshInstances();
    const active = activeId();
    if (active) ensureSubscribed(active);
  } catch (e: any) {
    toast.error('Resume failed', e.message);
  }
}

/** Stop on a background program of the session; its report reaches the session as usual. True once cc accepted the stop; the program is then still ending. */
export async function stopBackgroundRun(instanceId: string, runId: string): Promise<boolean> {
  try {
    await apiFetch(`/api/instances/${instanceId}/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
    return true;
  } catch (e: any) {
    toast.error('Stop failed', e.message);
    return false;
  }
}

export type { Project };
