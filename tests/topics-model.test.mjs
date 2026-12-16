// Pure topic derivations (shared/topics.ts): name and badge helpers, the
// palette, membership reads and the Conductors list's sections. No DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTopicName, topicInitials, TOPIC_COLORS, TOPIC_COLOR_IDS, topicColor, TOPIC_NAME_MAX,
  topicOf, isParked, conductorScope, groupConductors, resolveScope, isTopicId,
} from '../shared/topics.ts';
import { deriveConductors } from '../shared/conductors.ts';

const A = { id: 't_aaaa', name: 'Alpha', color: 'orange' };
const B = { id: 't_bbbb', name: 'Beta', color: 'teal' };
const doc = (topics, members = {}) => ({ topics, members });

const live = (sid, at) => ({ id: `i-${sid}`, project: '.conduct', sessionId: sid, status: 'idle', createdAt: at });
const dead = (sid, at) => ({ sessionId: sid, lastActivity: at });
const split = (liveRows, diskRows = []) => deriveConductors({ instances: liveRows, conductRows: diskRows });
const sidsOf = (rows) => rows.map(r => r.sessionId);
const shape = (g) => g.sections.map(s => ({ key: s.key, live: sidsOf(s.live), parked: sidsOf(s.parked), inactive: sidsOf(s.inactive) }));

test('normalizeTopicName trims, collapses inner whitespace, and refuses empty, over-long and non-string names', () => {
  assert.equal(normalizeTopicName('  cc   side\tbar '), 'cc side bar');
  assert.equal(normalizeTopicName('   '), null);
  assert.equal(normalizeTopicName(''), null);
  assert.equal(normalizeTopicName('x'.repeat(TOPIC_NAME_MAX)), 'x'.repeat(TOPIC_NAME_MAX));
  assert.equal(normalizeTopicName('x'.repeat(TOPIC_NAME_MAX + 1)), null);
  assert.equal(normalizeTopicName(42), null);
  assert.equal(normalizeTopicName(null), null);
});

test('topicInitials takes the first letters of two words, else the first two characters, uppercased', () => {
  assert.equal(topicInitials('cc sidebar'), 'CS');
  assert.equal(topicInitials('TTD-Linux'), 'TT');
  assert.equal(topicInitials('plugins and more'), 'PA');
  assert.equal(topicInitials('x'), 'X');
});

test('the palette ids are unique and each resolves to its own colour', () => {
  assert.equal(new Set(TOPIC_COLOR_IDS).size, TOPIC_COLOR_IDS.length);
  for (const c of TOPIC_COLORS) assert.equal(topicColor(c.id), c.color);
  assert.equal(new Set(TOPIC_COLORS.map(c => c.color)).size, TOPIC_COLORS.length);
});

test('topic ids carry the t_ prefix, so neither fixed scope is one', () => {
  assert.equal(isTopicId('t_ab12'), true);
  assert.equal(isTopicId('all'), false);
  assert.equal(isTopicId('other'), false);
});

test('topicOf reads a member\'s listed topic; no member, or a member naming an unlisted topic, is Other', () => {
  const d = doc([A], { s1: { topic: A.id, parked: false }, s2: { topic: 't_gone', parked: true } });
  assert.equal(topicOf(d, 's1'), A.id);
  assert.equal(topicOf(d, 's2'), null);
  assert.equal(topicOf(d, 'nobody'), null);
  assert.equal(conductorScope(d, 's2'), 'other');
  assert.equal(isParked(d, 's2'), true);
  assert.equal(isParked(d, 'nobody'), false);
});

test('resolveScope keeps all, other and a listed topic; an unlisted topic reads as all', () => {
  const d = doc([A]);
  assert.equal(resolveScope(d, 'all'), 'all');
  assert.equal(resolveScope(d, 'other'), 'other');
  assert.equal(resolveScope(d, A.id), A.id);
  assert.equal(resolveScope(d, 't_gone'), 'all');
});

test('resolveScope reads other as all while no topic exists, and keeps it once one does', () => {
  assert.equal(resolveScope(doc([]), 'other'), 'all');
  assert.equal(resolveScope(doc([]), 'all'), 'all');
  assert.equal(resolveScope(doc([A]), 'other'), 'other');
});

test('groupConductors on All: topic order then Other last, an empty topic keeps its section', () => {
  const s = split([live('a1', 5), live('o1', 4), live('b1', 3)]);
  const d = doc([B, A], { a1: { topic: A.id, parked: false }, b1: { topic: B.id, parked: false } });
  assert.deepEqual(shape(groupConductors(s, d, 'all')), [
    { key: B.id, live: ['b1'], parked: [], inactive: [] },
    { key: A.id, live: ['a1'], parked: [], inactive: [] },
    { key: 'other', live: ['o1'], parked: [], inactive: [] },
  ]);
  const empty = doc([A, B], { a1: { topic: A.id, parked: false } });
  assert.deepEqual(shape(groupConductors(split([live('a1', 1)]), empty, 'all')).map(x => x.key), [A.id, B.id],
    'an empty topic keeps its section; an empty Other has none');
});

test('groupConductors with no topics returns exactly one Other section', () => {
  const g = groupConductors(split([]), doc([]), 'all');
  assert.deepEqual(shape(g), [{ key: 'other', live: [], parked: [], inactive: [] }]);
});

test('groupConductors with no topics: the one Other section carries every unparked inactive conductor', () => {
  const s = split([live('l', 9)], [dead('i1', 5), dead('i2', 3), dead('p', 4)]);
  const g = groupConductors(s, doc([], { p: { topic: null, parked: true } }), 'all');
  assert.deepEqual(shape(g), [{ key: 'other', live: ['l'], parked: ['p'], inactive: ['i1', 'i2'] }]);
});

test('groupConductors: parked live and parked inactive conductors go to Parked, newest first, never to Inactive; each section holds its own unparked inactive', () => {
  const s = split([live('pl', 2), live('l', 9)], [dead('pi', 7), dead('ai', 5), dead('i', 1)]);
  const d = doc([A], { pl: { topic: A.id, parked: true }, pi: { topic: A.id, parked: true }, ai: { topic: A.id, parked: false } });
  const g = groupConductors(s, d, 'all');
  assert.deepEqual(shape(g), [
    { key: A.id, live: [], parked: ['pi', 'pl'], inactive: ['ai'] },
    { key: 'other', live: ['l'], parked: [], inactive: ['i'] },
  ]);
  assert.equal('inactive' in g, false, 'no list-wide inactive group remains');
});

test('groupConductors on All: an Other holding only inactive conductors still has a section', () => {
  const s = split([live('a1', 5)], [dead('oi', 2)]);
  const d = doc([A], { a1: { topic: A.id, parked: false } });
  assert.deepEqual(shape(groupConductors(s, d, 'all')), [
    { key: A.id, live: ['a1'], parked: [], inactive: [] },
    { key: 'other', live: [], parked: [], inactive: ['oi'] },
  ]);
});

test('groupConductors under a scope returns only that section, carrying only its own inactive conductors', () => {
  const s = split([live('a1', 5), live('o1', 4)], [dead('ai', 3), dead('oi', 2)]);
  const d = doc([A, B], { a1: { topic: A.id, parked: false }, ai: { topic: A.id, parked: false } });
  assert.deepEqual(shape(groupConductors(s, d, A.id)), [{ key: A.id, live: ['a1'], parked: [], inactive: ['ai'] }]);
  assert.deepEqual(shape(groupConductors(s, d, 'other')), [{ key: 'other', live: ['o1'], parked: [], inactive: ['oi'] }]);
  assert.deepEqual(shape(groupConductors(s, d, B.id)), [{ key: B.id, live: [], parked: [], inactive: [] }],
    'an empty scoped topic still has its section');
});
