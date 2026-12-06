// The topics REST surface (/api/topics, docs/protocol/rest.md → Topics).
import { apiFetch } from '@shared/http';
import type { Topic, TopicMember, TopicsDoc } from '@shared/wireRows';

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

export const fetchTopics = () => apiFetch<TopicsDoc>('/api/topics');
export const postTopic = (body: { name: string; color: string }) => apiFetch<{ topic: Topic }>('/api/topics', json('POST', body));
export const patchTopic = (id: string, body: { name?: string; color?: string }) =>
  apiFetch<{ topic: Topic }>(`/api/topics/${encodeURIComponent(id)}`, json('PATCH', body));
export const deleteTopic = (id: string) => apiFetch<{ ok: true; moved: number }>(`/api/topics/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const putTopicOrder = (ids: string[]) => apiFetch<TopicsDoc>('/api/topics/order', json('PUT', { ids }));
export const putMember = (sid: string, body: { topic?: string | null; parked?: boolean }) =>
  apiFetch<{ member: TopicMember | null }>(`/api/topics/members/${encodeURIComponent(sid)}`, json('PUT', body));
