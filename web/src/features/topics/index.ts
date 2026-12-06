// Topics feature logic: keep topicsStore in step with the server — fetched at
// start, on every WebSocket (re)open and on every `topics` hint — and the
// actions that change topics and memberships. A failed action toasts and the
// document is refetched either way.
import { bus } from '@shared/ws';
import { OTHER_SCOPE, type Scope } from '@shared/topics';
import type { Topic } from '@shared/wireRows';
import { confirmDialog, toast } from '@/ui/feedback';
import * as api from './api';
import { setScope, setTopicsDoc, topicsStore } from './store';

export async function refreshTopics(): Promise<void> {
  try { setTopicsDoc(await api.fetchTopics()); }
  catch { /* the next open or hint refetches */ }
}

async function act<T>(run: () => Promise<T>, failure: string): Promise<T | undefined> {
  try { return await run(); }
  catch (e) { toast.error(failure, e instanceof Error ? e.message : String(e)); return undefined; }
  finally { await refreshTopics(); }
}

/** Files a conductor under a topic, or Other for null. */
export const moveToTopic = (sid: string, topic: string | null) => act(() => api.putMember(sid, { topic }), 'Moving the conductor failed');

export const setParked = (sid: string, parked: boolean) => act(() => api.putMember(sid, { parked }), parked ? 'Parking failed' : 'Unparking failed');

/** The drop and the Move-to-topic pick: a scope key to a member topic. */
export const topicForScope = (key: Scope): string | null => (key === OTHER_SCOPE ? null : key);

/** Creates a topic and makes it the active scope. Throws the server's refusal for the dialog to show. */
export async function createTopic(name: string, color: string): Promise<Topic> {
  try {
    const { topic } = await api.postTopic({ name, color });
    await refreshTopics();
    setScope(topic.id);
    return topic;
  } catch (e) {
    await refreshTopics();
    throw e;
  }
}

/** Edits a topic's name and/or colour. Throws the server's refusal for the dialog to show. */
export async function updateTopic(id: string, patch: { name?: string; color?: string }): Promise<Topic> {
  try { return (await api.patchTopic(id, patch)).topic; }
  finally { await refreshTopics(); }
}

/**
 * Deletes a topic after a confirm naming how many conductors move to Other: `count` in all, of which `inactive` sit in
 * the Inactive group rather than under the section header, so the confirm names them when there are any.
 */
export async function deleteTopicConfirmed(topic: Topic, count: number, inactive: number): Promise<void> {
  const ok = await confirmDialog({
    title: `Delete topic "${topic.name}"?`,
    description: `Its ${count} conductor${count === 1 ? '' : 's'}${inactive > 0 ? ` (${inactive} inactive)` : ''} move${count === 1 ? 's' : ''} to Other.`,
    confirmLabel: 'Delete',
    destructive: true,
  });
  if (!ok) return;
  await act(() => api.deleteTopic(topic.id), 'Deleting the topic failed');
}

/** Moves a topic one place up (-1) or down (1). */
export async function moveTopic(id: string, by: -1 | 1): Promise<void> {
  const ids = topicsStore.get().doc.topics.map((t) => t.id);
  const i = ids.indexOf(id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  await act(() => api.putTopicOrder(ids), 'Reordering topics failed');
}

export function startTopics(): () => void {
  const ac = new AbortController();
  const refetch = () => { void refreshTopics(); };
  bus.addEventListener('open', refetch, { signal: ac.signal });
  bus.addEventListener('topics', refetch, { signal: ac.signal });
  refetch();
  return () => ac.abort();
}
