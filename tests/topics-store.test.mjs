// The topics store (src/topics.ts): `<store>/topics.json`, its refusals, its
// membership normalisation and prune/forget hooks, the corrupt-file move-aside,
// serialised writes and the change signal.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  readTopics, createTopic, updateTopic, deleteTopic, reorderTopics, setTopicMember,
  forgetTopicMembers, pruneTopicMembers, pruneUnrecordedTopicMembers, onTopicsChanged, _resetTopicsCacheForTest,
} from '../src/topics.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { setTitle, settleSessionWrites } from '../src/sessionStore.ts';

const REC = 'aaaaaaaa-0000-4000-8000-000000000001';
const GONE = 'bbbbbbbb-0000-4000-8000-000000000002';

let home;
let signals = 0;
onTopicsChanged(() => { signals++; });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetTopicsCacheForTest(); signals = 0; });
afterEach(async () => { await settleSessionWrites(); _resetTopicsCacheForTest(); await rmrf(home); });

const file = () => path.join(orchStoreRoot(), 'topics.json');
const reload = () => { _resetTopicsCacheForTest(); return readTopics(); };
const refusal = (statusCode, code) => (e) => e.statusCode === statusCode && e.code === code;

test('an absent file reads as an empty document', () => {
  assert.deepEqual(readTopics(), { topics: [], members: {} });
});

test('create, rename, recolor, reorder and delete each persist across a fresh load', async () => {
  const a = await createTopic({ name: ' Alpha ', color: 'orange' });
  assert.match(a.id, /^t_/);
  assert.deepEqual(reload().topics, [{ id: a.id, name: 'Alpha', color: 'orange' }]);
  const b = await createTopic({ name: 'Beta', color: 'teal' });
  await updateTopic(a.id, { name: 'Alpha 2' });
  assert.equal(reload().topics[0].name, 'Alpha 2');
  await updateTopic(a.id, { color: 'pink' });
  assert.deepEqual(reload().topics[0], { id: a.id, name: 'Alpha 2', color: 'pink' });
  await reorderTopics([b.id, a.id]);
  assert.deepEqual(reload().topics.map(t => t.id), [b.id, a.id]);
  await deleteTopic(b.id);
  assert.deepEqual(reload().topics.map(t => t.id), [a.id]);
});

test('a name already used is refused case-insensitively; renaming a topic to its own name is not', async () => {
  const a = await createTopic({ name: 'Alpha', color: 'orange' });
  await assert.rejects(createTopic({ name: 'aLPHA', color: 'teal' }), refusal(409, 'TOPIC_NAME_TAKEN'));
  const b = await createTopic({ name: 'Beta', color: 'teal' });
  await assert.rejects(updateTopic(b.id, { name: 'alpha' }), refusal(409, 'TOPIC_NAME_TAKEN'));
  await updateTopic(a.id, { name: 'ALPHA' });
  assert.equal(readTopics().topics[0].name, 'ALPHA');
});

test('an invalid name, an unknown colour, an unknown id and a non-permutation order are refused', async () => {
  await assert.rejects(createTopic({ name: '  ', color: 'orange' }), refusal(400, 'TOPIC_NAME_INVALID'));
  await assert.rejects(createTopic({ name: 'x', color: 'chartreuse' }), refusal(400, 'TOPIC_COLOR_UNKNOWN'));
  await assert.rejects(updateTopic('t_nope', { name: 'x' }), refusal(404, 'TOPIC_NOT_FOUND'));
  await assert.rejects(deleteTopic('t_nope'), refusal(404, 'TOPIC_NOT_FOUND'));
  await assert.rejects(setTopicMember('s1', { topic: 't_nope' }), refusal(404, 'TOPIC_NOT_FOUND'));
  const a = await createTopic({ name: 'A', color: 'orange' });
  const b = await createTopic({ name: 'B', color: 'teal' });
  for (const ids of [[a.id], [a.id, a.id], [a.id, b.id, 't_x'], [a.id, 't_x'], 'nope']) {
    await assert.rejects(reorderTopics(ids), refusal(400, 'TOPIC_ORDER_MISMATCH'), JSON.stringify(ids));
  }
});

test('deleting a topic moves its members to Other, keeps their parked state and counts them', async () => {
  const a = await createTopic({ name: 'A', color: 'orange' });
  const b = await createTopic({ name: 'B', color: 'teal' });
  await setTopicMember('s1', { topic: a.id });
  await setTopicMember('s2', { topic: a.id, parked: true });
  await setTopicMember('s3', { topic: b.id });
  assert.deepEqual(await deleteTopic(a.id), { moved: 2 });
  assert.deepEqual(reload().members, { s2: { topic: null, parked: true }, s3: { topic: b.id, parked: false } });
});

test('setTopicMember keeps an omitted field, and Other + unparked removes the entry', async () => {
  const a = await createTopic({ name: 'A', color: 'orange' });
  assert.deepEqual(await setTopicMember('s1', { topic: a.id }), { topic: a.id, parked: false });
  assert.deepEqual(await setTopicMember('s1', { parked: true }), { topic: a.id, parked: true });
  assert.deepEqual(await setTopicMember('s1', { topic: null }), { topic: null, parked: true });
  assert.equal(await setTopicMember('s1', { parked: false }), null);
  assert.deepEqual(reload().members, {});
});

test('forgetTopicMembers drops the named members only', async () => {
  const a = await createTopic({ name: 'A', color: 'orange' });
  await setTopicMember('s1', { topic: a.id });
  await setTopicMember('s2', { parked: true });
  await forgetTopicMembers(['s1']);
  assert.deepEqual(Object.keys(reload().members), ['s2']);
});

test('pruneTopicMembers keeps the known sessions and drops the rest', async () => {
  await setTopicMember('keep', { parked: true });
  await setTopicMember('drop', { parked: true });
  assert.equal(await pruneTopicMembers(new Set(['keep'])), 1);
  assert.deepEqual(Object.keys(reload().members), ['keep']);
});

test('the boot prune drops a member sessions.json does not record and keeps a recorded one', async () => {
  await setTitle(REC, 'recorded');
  await setTopicMember(REC, { parked: true });
  await setTopicMember(GONE, { parked: true });
  const log = { warn: () => assert.fail('no warning expected') };
  assert.equal(await pruneUnrecordedTopicMembers({ log }), 1);
  assert.deepEqual(Object.keys(reload().members), [REC]);
});

test('a failed session-record read prunes nothing and logs the skip', async () => {
  await setTopicMember(GONE, { parked: true });
  const warned = [];
  const log = { warn: (...a) => warned.push(a) };
  assert.equal(await pruneUnrecordedTopicMembers({ log, recordedIds: async () => { throw new Error('unreadable'); } }), null);
  assert.equal(warned.length, 1);
  assert.deepEqual(Object.keys(reload().members), [GONE]);
});

// Invariant (each row): a file parseDoc rejects is moved aside byte-for-byte, the
// document starts empty, and topics.json is gone — for unparseable JSON and for
// valid JSON that is not a current topics document alike.
const NOT_A_DOC = [
  ['invalid JSON', '{"version":1,"topics":[{"id":"bad"}'],
  ['a topic missing its color', JSON.stringify({ version: 1, topics: [{ id: 't_aaaa', name: 'A' }], members: {} })],
  ['an unknown version', JSON.stringify({ version: 2, topics: [], members: {} })],
];
for (const [label, bytes] of NOT_A_DOC) {
  test(`a file holding ${label} is moved aside with its bytes intact and the document starts empty`, async () => {
    await fs.mkdir(orchStoreRoot(), { recursive: true });
    await fs.writeFile(file(), bytes);
    const origWarn = console.warn;
    console.warn = () => {};
    try { assert.deepEqual(reload(), { topics: [], members: {} }); }
    finally { console.warn = origWarn; }
    const aside = (await fs.readdir(orchStoreRoot())).filter(n => n.startsWith('topics.json.corrupt-'));
    assert.equal(aside.length, 1);
    assert.equal(await fs.readFile(path.join(orchStoreRoot(), aside[0]), 'utf8'), bytes);
    await assert.rejects(fs.access(file()));
  });
}

test('two parallel creates both persist', async () => {
  const [a, b] = await Promise.all([createTopic({ name: 'A', color: 'orange' }), createTopic({ name: 'B', color: 'teal' })]);
  assert.deepEqual(reload().topics.map(t => t.id).sort(), [a.id, b.id].sort());
});

test('onTopicsChanged fires once per landed mutation, never on a refusal or a no-op', async () => {
  const a = await createTopic({ name: 'A', color: 'orange' });
  assert.equal(signals, 1);
  await assert.rejects(createTopic({ name: 'a', color: 'orange' }));
  await assert.rejects(updateTopic('t_nope', { name: 'x' }));
  assert.equal(signals, 1, 'refusals signal nothing');
  await setTopicMember('s1', { topic: a.id });
  assert.equal(signals, 2);
  await setTopicMember('s1', { topic: a.id });
  await forgetTopicMembers(['nobody']);
  assert.equal(signals, 2, 'a mutation that changes nothing signals nothing');
  readTopics();
  assert.equal(signals, 2, 'a read signals nothing');
});
