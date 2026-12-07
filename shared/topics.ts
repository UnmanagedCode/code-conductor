// Pure derivations behind conductor topics: the user-named groups a top-level
// conductor sits in, and the sidebar scope that filters the strip and the
// Conductors list to one of them. No DOM: every function maps the topics
// document (GET /api/topics, src/topics.ts) and the Conductors derivation to
// plain values. The server validates names and colours with the same helpers.
//
// A scope is 'all', 'other' (every conductor in no listed topic, and every
// hand-spawned session) or a topic id. Server-minted topic ids carry the `t_`
// prefix, so they never equal the two fixed scopes.

import type { ConductorRow, ConductorsSplit, LiveConductorRow } from './conductors.ts';
import type { TopicsDoc } from './wireRows.ts';

export const ALL_SCOPE = 'all';
export const OTHER_SCOPE = 'other';
export type Scope = string;

const TOPIC_ID_RE = /^t_[A-Za-z0-9_-]+$/;
export function isTopicId(s: unknown): s is string {
  return typeof s === 'string' && TOPIC_ID_RE.test(s);
}

// The one topic palette: the id the server stores and the colour it renders.
export const TOPIC_COLORS: readonly { id: string; color: string }[] = [
  { id: 'orange', color: 'oklch(0.66 0.17 38)' },
  { id: 'teal', color: 'oklch(0.6 0.1 210)' },
  { id: 'pink', color: 'oklch(0.66 0.15 350)' },
  { id: 'green', color: 'oklch(0.6 0.12 130)' },
  { id: 'blue', color: 'oklch(0.6 0.14 255)' },
  { id: 'violet', color: 'oklch(0.58 0.15 295)' },
  { id: 'amber', color: 'oklch(0.7 0.14 75)' },
  { id: 'slate', color: 'oklch(0.55 0.03 250)' },
];
export const TOPIC_COLOR_IDS: readonly string[] = TOPIC_COLORS.map(c => c.id);

/** A palette id's CSS colour; an unknown id reads as the first palette entry. */
export function topicColor(id: string): string {
  return (TOPIC_COLORS.find(c => c.id === id) ?? TOPIC_COLORS[0]).color;
}

export const TOPIC_NAME_MAX = 40;

/** A topic name trimmed with its inner whitespace collapsed; null when empty, over TOPIC_NAME_MAX or not a string. */
export function normalizeTopicName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name || name.length > TOPIC_NAME_MAX) return null;
  return name;
}

/** A topic badge's text: the first letters of its first two words, else its first two characters, uppercased. */
export function topicInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
  return Array.from(words[0] ?? '').slice(0, 2).join('').toUpperCase();
}

/** The scope as it applies to `doc`: a topic id no longer listed reads as 'all', and so does 'other' while no topic exists (it would hold what All holds). */
export function resolveScope(doc: TopicsDoc, scope: Scope): Scope {
  if (scope === OTHER_SCOPE) return doc.topics.length > 0 ? scope : ALL_SCOPE;
  if (scope === ALL_SCOPE) return scope;
  return doc.topics.some(t => t.id === scope) ? scope : ALL_SCOPE;
}

/** The listed topic a conductor is in, or null (Other). */
export function topicOf(doc: TopicsDoc, sid: string): string | null {
  const t = doc.members[sid]?.topic;
  return t && doc.topics.some(x => x.id === t) ? t : null;
}

export function isParked(doc: TopicsDoc, sid: string): boolean {
  return doc.members[sid]?.parked === true;
}

/** A conductor's scope key: its listed topic, else 'other'. */
export function conductorScope(doc: TopicsDoc, sid: string): Scope {
  return topicOf(doc, sid) ?? OTHER_SCOPE;
}

export type TopicSection = { key: Scope; live: LiveConductorRow[]; parked: ConductorRow[] };
export type ConductorGroups = { sections: TopicSection[]; inactive: ConductorRow[] };

const byActivityDesc = (a: ConductorRow, b: ConductorRow) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0);

// The Conductors list's sections, in topic order with Other last. Each holds
// its live unparked conductors and its parked ones (live or not, newest
// first). `inactive` is the unparked inactive conductors in scope. On All every
// topic has a section, even an empty one, and Other has one only when it holds
// a conductor or no topic exists; under any other scope only that scope's
// section is returned.
export function groupConductors(split: ConductorsSplit, doc: TopicsDoc, scope: Scope): ConductorGroups {
  const sc = resolveScope(doc, scope);
  const keys = [...doc.topics.map(t => t.id), OTHER_SCOPE];
  const byKey = new Map<Scope, TopicSection>(keys.map(key => [key, { key, live: [], parked: [] }]));
  const inactive: ConductorRow[] = [];
  const inScope = (sid: string) => sc === ALL_SCOPE || conductorScope(doc, sid) === sc;
  for (const c of split.live) {
    const s = byKey.get(conductorScope(doc, c.sessionId))!;
    (isParked(doc, c.sessionId) ? s.parked : s.live).push(c);
  }
  for (const c of split.inactive) {
    if (isParked(doc, c.sessionId)) byKey.get(conductorScope(doc, c.sessionId))!.parked.push(c);
    else if (inScope(c.sessionId)) inactive.push(c);
  }
  for (const s of byKey.values()) s.parked.sort(byActivityDesc);
  let sections = [...byKey.values()];
  if (sc !== ALL_SCOPE) sections = sections.filter(s => s.key === sc);
  else if (doc.topics.length > 0) sections = sections.filter(s => s.key !== OTHER_SCOPE || s.live.length + s.parked.length > 0);
  return { sections, inactive };
}
