// The conductor topics store, `<orchStoreRoot()>/topics.json`: the user-named
// topics (in display order) and each top-level conductor's membership, keyed by
// its public sessionId — `{ topic, parked }`, absent meaning Other, unparked.
// One document shared by every browser; the active scope is per browser and
// never stored here. Names and colours are validated with shared/topics.ts.
//
// Reads are served from a cache seeded by one synchronous read and keyed by
// the file path (tests swap PROJECTS_ROOT). Writes run one at a time on an
// in-process chain, each one atomic; one server per projects root, so no
// cross-process lock. A mutation that lands fires every onTopicsChanged
// listener once (src/wsHub.ts turns that into a `{t:'topics'}` frame); a
// refusal, or a mutation that changes nothing, writes and fires nothing.
//
// A file that is not a topics document is moved aside to
// `topics.json.corrupt-<ms>` (never deleted) and the store starts empty.

import { readFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { orchStoreRoot, writeFileAtomic } from './projects.ts';
import { httpError } from './httpError.ts';
import { loadSessions } from './sessionStore.ts';
import { errCode } from '../shared/basics.ts';
import { TOPIC_COLOR_IDS, isTopicId, normalizeTopicName } from '../shared/topics.ts';
import type { Topic, TopicMember, TopicsDoc } from '../shared/wireRows.ts';

const VERSION = 1;

function topicsPath(): string {
  return path.join(orchStoreRoot(), 'topics.json');
}

const empty = (): TopicsDoc => ({ topics: [], members: {} });
const clone = (doc: TopicsDoc): TopicsDoc => structuredClone(doc);

let cache: { file: string; doc: TopicsDoc } | null = null;

// The document from a parsed file, its entries normalised; null when the file
// is not a topics document at all.
function parseDoc(raw: unknown): TopicsDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const { version, topics, members } = raw as { version?: unknown; topics?: unknown; members?: unknown };
  if (version !== VERSION || !Array.isArray(topics) || !members || typeof members !== 'object' || Array.isArray(members)) return null;
  const doc = empty();
  for (const t of topics as unknown[]) {
    const { id, name, color } = (t ?? {}) as { id?: unknown; name?: unknown; color?: unknown };
    const n = normalizeTopicName(name);
    if (!isTopicId(id) || n === null || typeof color !== 'string' || !TOPIC_COLOR_IDS.includes(color)) return null;
    doc.topics.push({ id, name: n, color });
  }
  for (const [sid, m] of Object.entries(members as Record<string, unknown>)) {
    const { topic, parked } = (m ?? {}) as { topic?: unknown; parked?: unknown };
    if ((topic !== null && typeof topic !== 'string') || typeof parked !== 'boolean') return null;
    doc.members[sid] = { topic, parked };
  }
  normalize(doc);
  return doc;
}

// A member naming no listed topic is in Other; a member in Other and unparked
// is no entry at all.
function normalize(doc: TopicsDoc): void {
  const ids = new Set(doc.topics.map(t => t.id));
  for (const [sid, m] of Object.entries(doc.members)) {
    const topic = m.topic !== null && ids.has(m.topic) ? m.topic : null;
    if (topic === null && !m.parked) delete doc.members[sid];
    else doc.members[sid] = { topic, parked: m.parked };
  }
}

function load(): TopicsDoc {
  const file = topicsPath();
  if (cache && cache.file === file) return cache.doc;
  let doc: TopicsDoc;
  let text: string | null = null;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
  }
  if (text === null) doc = empty();
  else {
    let parsed: TopicsDoc | null = null;
    try { parsed = parseDoc(JSON.parse(text)); } catch { parsed = null; }
    if (parsed) doc = parsed;
    else {
      const aside = `${file}.corrupt-${Date.now()}`;
      renameSync(file, aside);
      console.warn(`topics: ${file} is not a topics document; moved it to ${aside} and started empty`);
      doc = empty();
    }
  }
  cache = { file, doc };
  return doc;
}

/** Drops the cache so the next read loads the file again (tests). */
export function _resetTopicsCacheForTest(): void {
  cache = null;
}

const listeners: (() => void)[] = [];
/** Calls `fn` once after every mutation that landed. */
export function onTopicsChanged(fn: () => void): void {
  listeners.push(fn);
}

let chain: Promise<unknown> = Promise.resolve();

// Runs `apply` on a copy of the document, one mutation at a time. A throw is
// the refusal and writes nothing; a copy equal to the stored document writes
// and signals nothing.
function mutate<R>(apply: (doc: TopicsDoc) => R): Promise<R> {
  const run = chain.then(async () => {
    const before = load();
    const doc = clone(before);
    const result = apply(doc);
    normalize(doc);
    if (JSON.stringify(doc) === JSON.stringify(before)) return result;
    const file = topicsPath();
    await writeFileAtomic(file, JSON.stringify({ version: VERSION, ...doc }, null, 2) + '\n');
    cache = { file, doc };
    for (const fn of listeners) fn();
    return result;
  });
  chain = run.catch(() => {});
  return run;
}

export function readTopics(): TopicsDoc {
  return clone(load());
}

function validName(raw: unknown, doc: TopicsDoc, self: string | null): string {
  const name = normalizeTopicName(raw);
  if (name === null) throw httpError(400, 'topic name must be 1–40 characters', { code: 'TOPIC_NAME_INVALID' });
  const lower = name.toLowerCase();
  if (doc.topics.some(t => t.id !== self && t.name.toLowerCase() === lower)) {
    throw httpError(409, `a topic named "${name}" already exists`, { code: 'TOPIC_NAME_TAKEN' });
  }
  return name;
}

function validColor(raw: unknown): string {
  if (typeof raw !== 'string' || !TOPIC_COLOR_IDS.includes(raw)) {
    throw httpError(400, `topic color must be one of ${TOPIC_COLOR_IDS.join(' | ')}`, { code: 'TOPIC_COLOR_UNKNOWN' });
  }
  return raw;
}

function topicIndex(doc: TopicsDoc, id: string): number {
  const i = doc.topics.findIndex(t => t.id === id);
  if (i < 0) throw httpError(404, `topic ${id} not found`, { code: 'TOPIC_NOT_FOUND' });
  return i;
}

export function createTopic({ name, color }: { name?: unknown; color?: unknown }): Promise<Topic> {
  return mutate(doc => {
    const topic: Topic = { id: `t_${randomUUID().slice(0, 8)}`, name: validName(name, doc, null), color: validColor(color) };
    doc.topics.push(topic);
    return { ...topic };
  });
}

export function updateTopic(id: string, { name, color }: { name?: unknown; color?: unknown }): Promise<Topic> {
  return mutate(doc => {
    const t = doc.topics[topicIndex(doc, id)];
    if (name !== undefined) t.name = validName(name, doc, id);
    if (color !== undefined) t.color = validColor(color);
    return { ...t };
  });
}

/** Deletes a topic; its members move to Other and keep their parked state. */
export function deleteTopic(id: string): Promise<{ moved: number }> {
  return mutate(doc => {
    doc.topics.splice(topicIndex(doc, id), 1);
    let moved = 0;
    for (const m of Object.values(doc.members)) {
      if (m.topic === id) { m.topic = null; moved++; }
    }
    return { moved };
  });
}

/** Puts the topics in the order of `ids`, which must be a permutation of the current ids. */
export function reorderTopics(ids: unknown): Promise<TopicsDoc> {
  return mutate(doc => {
    const current = doc.topics.map(t => t.id);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every(id => current.includes(id))) {
      throw httpError(400, 'ids must list every topic id exactly once', { code: 'TOPIC_ORDER_MISMATCH' });
    }
    const byId = new Map(doc.topics.map(t => [t.id, t]));
    doc.topics = (ids as string[]).map(id => byId.get(id)!);
    return clone(doc);
  });
}

/**
 * Sets a conductor's topic and/or parked state; an omitted field keeps its
 * value. Answers the resulting member, or null when it is Other and unparked
 * (no entry). Who may be a member is the route's check.
 */
export function setTopicMember(sid: string, { topic, parked }: { topic?: unknown; parked?: unknown }): Promise<TopicMember | null> {
  return mutate(doc => {
    if (topic !== undefined && topic !== null && typeof topic !== 'string') throw httpError(400, 'topic must be a topic id or null');
    if (parked !== undefined && typeof parked !== 'boolean') throw httpError(400, 'parked must be a boolean');
    if (typeof topic === 'string') topicIndex(doc, topic);
    const prev = doc.members[sid] ?? { topic: null, parked: false };
    const next: TopicMember = { topic: topic === undefined ? prev.topic : topic, parked: parked === undefined ? prev.parked : parked };
    if (next.topic === null && !next.parked) { delete doc.members[sid]; return null; }
    doc.members[sid] = next;
    return { ...next };
  });
}

/** Drops the membership of every session in `sids` (a deleted session). */
export function forgetTopicMembers(sids: readonly string[]): Promise<void> {
  return mutate(doc => { for (const sid of sids) delete doc.members[sid]; });
}

/** Drops every member not in `known` (the public ids sessions.json records); answers how many. */
export function pruneTopicMembers(known: ReadonlySet<string>): Promise<number> {
  return mutate(doc => {
    let n = 0;
    for (const sid of Object.keys(doc.members)) {
      if (!known.has(sid)) { delete doc.members[sid]; n++; }
    }
    return n;
  });
}

async function recordedPublicIds(): Promise<Iterable<string>> {
  return (await loadSessions()).byPublic.keys();
}

/**
 * The boot prune: drops every member whose public id sessions.json does not
 * record (a reaped pristine conductor, a record boot cleanup dropped). When the
 * read throws, nothing is pruned and the skip is logged; answers how many were
 * dropped, or null on a skip.
 */
export async function pruneUnrecordedTopicMembers(
  { log, recordedIds = recordedPublicIds }: { log: Pick<Console, 'warn'>; recordedIds?: () => Promise<Iterable<string>> },
): Promise<number | null> {
  let known: Set<string>;
  try { known = new Set(await recordedIds()); }
  catch (e) { log.warn('topics: session records unreadable, membership prune skipped:', e); return null; }
  return pruneTopicMembers(known);
}
