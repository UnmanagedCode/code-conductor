// End-to-end REST coverage of POST /api/instances/:id/fork. Seeds a session
// jsonl, spawns a --resume instance, calls /fork, and asserts:
//   - the original session jsonl is untouched
//   - a new sessionId is materialised with the prefix
//   - a new instance summary is returned and its ring buffer reflects only
//     the surviving prefix

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hold } from './transitionHolds.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, settledSessionBackend } from './helpers.mjs';
import { encodeCwd, localPlace, sessionFilePath, orchStoreRoot } from '../src/projects.ts';
import { isPureUserPromptLine } from '../src/transcript.ts';
import { PRE_RENEWAL_GONE } from '../src/instances.ts';
import { seedSegmentChain, segmentTurns } from './segmentChain.mjs';
import { preRenewalRecords, postRenewalRecords, postTypedClearRecords, declinedRequest } from './renewalFixtures.mjs';
import { addBackend, addCustomModel, resolveContextWindowTokens } from '../src/appSettings.ts';
import { isPersistent, isArchived, setSegmentPersistent, getSessionMode, setTitle, getTitle } from '../src/sessionStore.ts';
import { MAX_TITLE_LEN, FORK_TITLE_PREFIX } from '../src/sessionTitles.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-resume.json');

// Minimal WS client (mirrors tests/ws.test.mjs) so we can assert what the
// subscribe `snapshot` frame carries.
function wsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => {
      try { messages.push(JSON.parse(raw.toString())); }
      catch { messages.push(raw.toString()); }
    });
    ws.once('open', () => resolve({
      ws,
      messages,
      send(obj) { ws.send(JSON.stringify(obj)); },
      close() { return new Promise(r => { ws.once('close', r); ws.close(); }); },
      wait(predicate, timeout = 4000) {
        return waitFor(() => messages.find(predicate), { timeout });
      },
    }));
    ws.once('error', reject);
  });
}

async function seedSession({ ctx, projectName, sid, lines }) {
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: projectName });
  const projectPath = path.join(ctx.projectsRoot, projectName);
  const sessionDir = path.join(ctx.claudeProjectsRoot, encodeCwd(projectPath));
  await fs.mkdir(sessionDir, { recursive: true });
  const file = path.join(sessionDir, `${sid}.jsonl`);
  await fs.writeFile(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return { projectPath, sessionDir, file };
}

test('fork preserves original session and spawns a new instance against the prefix', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff1-2222-3333-4444-555555555555';
    const { sessionDir, file } = await seedSession({
      ctx, projectName: 'forkable', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
          { type: 'text', text: 'first reply' },
        ] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
        { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [
          { type: 'text', text: 'second reply' },
        ] } },
      ],
    });
    const originalBytes = await fs.readFile(file);

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkable', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    assert.ok(fk.body.newSessionId && fk.body.newSessionId !== sid);
    assert.equal(fk.body.droppedText, 'second');
    assert.ok(fk.body.instance && fk.body.instance.id !== id, 'new instance summary returned');

    // Original session jsonl is byte-identical.
    const after = await fs.readFile(file);
    assert.equal(originalBytes.toString(), after.toString(),
      'original session jsonl is untouched');

    // The fork jsonl exists with the prefix.
    const newFile = path.join(sessionDir, `${fk.body.newSessionId}.jsonl`);
    const newPersisted = await fs.readFile(newFile, 'utf8');
    const userUuids = newPersisted.split('\n').filter(l => l.trim())
      .map(l => JSON.parse(l))
      .filter(o => o.type === 'user' && typeof o.message?.content === 'string')
      .map(o => o.uuid);
    assert.deepEqual(userUuids, ['u1'], 'only the first user prompt survives');

    // The new instance, once it boots, has a ring with one user_echo
    // (matching the prefix).
    const newId = fk.body.instance.id;
    await waitFor(() => ctx.instances.get(newId).status === 'idle');
    const ring = ctx.instances.get(newId).ringSnapshot();
    const echoes = ring.filter(ev => ev.kind === 'user_echo').map(ev => ev.text);
    assert.deepEqual(echoes, ['first']);

    // Original instance is still alive and serving its full history.
    const original = ctx.instances.get(id);
    const originalEchoes = original.ringSnapshot().filter(ev => ev.kind === 'user_echo').map(ev => ev.text);
    assert.deepEqual(originalEchoes, ['first', 'second'],
      'original instance ring buffer is untouched');
  } finally { await ctx.close(); }
});

test('a fork mints its OWN public id and never joins its ancestor\'s lineage', async () => {
  // Fork is mechanically near-identical to prune — both copy a jsonl to a
  // server-minted UUID — but it NEVER kills the source, so it leaves TWO live
  // sessions from one ancestor. That violates "one public id ↔ at most one live
  // session", which is why a fork must never enter its ancestor's lineage. If
  // provenance is ever wanted it is a separate ancestry pointer, not a segment.
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff9-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forklineage', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
        { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'r2' }] } },
      ],
    });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forklineage', mode: 'bypassPermissions', resume: sid,
    });
    const parent = ctx.instances.get(r.body.id);
    await waitFor(() => parent.status === 'idle');
    // Resumed from a seeded jsonl with no minted record, so its public id is the
    // full UUID it already had (the store's base case).
    assert.equal(parent.sessionId, sid);

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${parent.id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    const child = ctx.instances.get(fk.body.instance.id);
    await waitFor(() => child.status === 'idle');

    // BOTH are live at once — the property that makes lineage membership illegal.
    assert.ok(parent.proc, 'the ancestor is still running');
    assert.ok(child.proc, 'and so is the fork');

    // The fork has its own identity, and neither resolves to the other.
    assert.notEqual(child.sessionId, parent.sessionId);
    assert.equal(child.sessionId, fk.body.newSessionId,
      'the fork\'s public id is its own fresh id (base case: id == filename)');
    const { segmentsFor, publicIdFor, resolveBacking } = await import('../src/sessionLineage.ts');
    // Each spawn's mode write gives its session a base-case record; wait for
    // both so the chains below are read at rest.
    await waitFor(async () => (await getSessionMode(parent.sessionId)) !== null);
    await waitFor(async () => (await getSessionMode(child.sessionId)) !== null);
    const chainOf = async (publicId) => (await segmentsFor(publicId)).map(s => [s.id, s.reason]);
    assert.deepEqual(await chainOf(parent.sessionId), [[parent.sessionId, 'initial']],
      'the ancestor gained no segment — a fork is not a rotation');
    assert.deepEqual(await chainOf(child.sessionId), [[child.sessionId, 'initial']]);
    assert.equal(await publicIdFor(child.backingSessionId), child.sessionId,
      'the fork does not resolve to its ancestor');
    assert.equal(await resolveBacking(parent.sessionId), parent.sessionId,
      'and the ancestor still resolves to its own transcript, not the fork\'s');

    // Addressing either id reaches exactly one instance.
    assert.deepEqual(ctx.instances.idsForSession(parent.sessionId), [parent.id]);
    assert.deepEqual(ctx.instances.idsForSession(child.sessionId), [child.id]);
  } finally { await ctx.close(); }
});

test('fork prefill rides the new instance\'s first snapshot frame, consumed once', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff2-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forkprefill', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
          { type: 'text', text: 'first reply' },
        ] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
        { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [
          { type: 'text', text: 'second reply' },
        ] } },
      ],
    });

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkprefill', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    const newId = fk.body.instance.id;
    // Server stored the prefill on the new instance for its first snapshot.
    assert.equal(ctx.instances.get(newId).pendingPrefill, 'second',
      'dropped prompt stashed on the new instance server-side');

    // First subscribe: the snapshot carries droppedText inline (no HTTP-body
    // handshake needed) — this is the fork composer prefill.
    const c1 = await wsClient(ctx.wsUrl);
    c1.send({ t: 'subscribe', id: newId });
    const snap1 = await c1.wait(m => m.t === 'snapshot' && m.id === newId);
    assert.equal(snap1.droppedText, 'second',
      'fork prefill rides the new instance\'s first snapshot frame');
    await c1.close();

    // Consumed once: a fresh subscribe must NOT re-deliver droppedText, so a
    // page reload / reconnect after the first snapshot never clobbers edits.
    assert.equal(ctx.instances.get(newId).pendingPrefill, null,
      'prefill cleared after the first snapshot');
    const c2 = await wsClient(ctx.wsUrl);
    c2.send({ t: 'subscribe', id: newId });
    const snap2 = await c2.wait(m => m.t === 'snapshot' && m.id === newId);
    assert.equal('droppedText' in snap2, false,
      'second snapshot omits droppedText (consumed once)');
    await c2.close();
  } finally { await ctx.close(); }
});

// ── a session's kind ─────────────────────────────────────────────────────
// A fork of a persistent session is itself persistent, a fork of a normal one
// is normal, and the source is left alone. The two footprints are disjoint by
// construction: the fork READS the source jsonl and writes only the new id's
// jsonl + metadata, while a normal source's on-exit archive touches only the
// sub-agent dir and the source's own segment, both keyed on the SOURCE id.
// `_archiveSession` itself deletes no jsonl.

// The persistent flag is written by `setSegmentPersistent()` in spawn(), which
// launch() awaits; a NEGATIVE assertion ("this id is not persistent") still has to be ordered
// after any other write the store already has queued. Every mutation runs on one per-process write
// chain, so awaiting a mutation enqueued now resolves only once the ones ahead
// of it have written. A positive assertion can just waitFor the flag.
const FLUSH_SENTINEL = 'f1u5hf1u-5hf1-u5hf-1u5h-f1u5hf1u5hf1';
async function flushStore() { await setSegmentPersistent(FLUSH_SENTINEL, true); }

// Two user prompts so a fork at index 1 copies a non-trivial prefix.
const SEED_LINES = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
  { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
    { type: 'text', text: 'first reply' },
  ] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
  { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [
    { type: 'text', text: 'second reply' },
  ] } },
];
// The transcript half of what forkSessionAtUserMessage writes for
// `userMessageIndex: 1` over the seed above: the first two lines verbatim
// (neither carries a `sessionId` field to rewrite). The resume-picker metadata
// appended after them is asserted separately — its shape belongs to
// writeSessionMetadata, not to what a fork copies.
const SEED_PREFIX = SEED_LINES.slice(0, 2).map(l => JSON.stringify(l));
const SESSION_METADATA_TYPES = new Set(['last-prompt', 'permission-mode']);

test('fork on a persistent session succeeds, and the fork is itself persistent', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff9-2222-3333-4444-555555555555';
    const { file } = await seedSession({
      ctx, projectName: 'persistentfork', sid, lines: SEED_LINES,
    });
    const originalBytes = await fs.readFile(file);

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'persistentfork', persistent: true, resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201, 'a persistent session is forkable');
    assert.ok(fk.body.newSessionId && fk.body.newSessionId !== sid);
    assert.equal(fk.body.instance.persistent, true, 'the fork summary reports persistent');

    // …and durably, not just on the summary: spawn() persists the flag.
    await waitFor(() => isPersistent(fk.body.newSessionId));

    // The source is untouched — still persistent, not archived, byte-identical.
    assert.equal(await isPersistent(sid), true, 'source stays persistent');
    assert.equal(await isArchived(sid), false, 'source is not archived by the fork');
    assert.equal((await fs.readFile(file)).toString(), originalBytes.toString(),
      'source jsonl is byte-identical');
  } finally { await ctx.close(); }
});

test('a fork of a normal session is normal', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffa-2222-3333-4444-555555555555';
    await seedSession({ ctx, projectName: 'normalfork', sid, lines: SEED_LINES });

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'normalfork', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    assert.equal(fk.body.instance.persistent, false, 'the kind is inherited, not asserted');

    await flushStore();
    assert.equal(await isPersistent(fk.body.newSessionId), false,
      'no persistent flag is written for a fork of a normal session');
  } finally { await ctx.close(); }
});

// Boots, seeds a two-turn session titled `title` (none when null), resumes it
// and forks at index 1. Returns what the title assertions need.
async function forkWithSourceTitle(ctx, projectName, sid, title) {
  await seedSession({ ctx, projectName, sid, lines: SEED_LINES });
  if (title !== null) await setTitle(sid, title);
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
    project: projectName, mode: 'bypassPermissions', resume: sid,
  });
  const id = r.body.id;
  await waitFor(() => ctx.instances.get(id).status === 'idle');
  const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
  assert.equal(fk.status, 201);
  return { newSid: fk.body.newSessionId, child: ctx.instances.get(fk.body.instance.id) };
}

test('a fork of a titled session starts titled "fork: <source title>"', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff1-2222-3333-4444-555555555555';
    const { newSid, child } = await forkWithSourceTitle(ctx, 'forktitled', sid, 'Auth refactor');
    assert.equal(await getTitle(newSid), 'fork: Auth refactor');
    await waitFor(() => child.title === 'fork: Auth refactor');
    assert.equal(await getTitle(sid), 'Auth refactor', 'the source keeps its title');

    await ctx.instances.remove(child.id);
    const resumed = await ctx.instances.create({ project: 'forktitled', resume: newSid });
    await waitFor(() => resumed.title === 'fork: Auth refactor');
  } finally { await ctx.close(); }
});

test('a fork of an untitled session gets no title', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff2-2222-3333-4444-555555555555';
    const { newSid, child } = await forkWithSourceTitle(ctx, 'forkuntitled', sid, null);
    await waitFor(() => child.status === 'idle');
    assert.equal(await getTitle(newSid), null);
    assert.equal(child.title, null);
  } finally { await ctx.close(); }
});

test('a fork title is capped at MAX_TITLE_LEN like any title', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff3-2222-3333-4444-555555555555';
    const src = 'x'.repeat(MAX_TITLE_LEN);
    const { newSid } = await forkWithSourceTitle(ctx, 'forkcapped', sid, src);
    const stored = await getTitle(newSid);
    assert.equal(stored, (FORK_TITLE_PREFIX + src).slice(0, MAX_TITLE_LEN));
    assert.equal(stored.length, MAX_TITLE_LEN);
  } finally { await ctx.close(); }
});

test('the fork of a normal session is archived on its own exit, like any other normal session', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffb-2222-3333-4444-555555555555';
    const { sessionDir } = await seedSession({
      ctx, projectName: 'normalforklife', sid, lines: SEED_LINES,
    });

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'normalforklife', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    const newSid = fk.body.newSessionId;
    const newId = fk.body.instance.id;
    await waitFor(() => ctx.instances.get(newId) && ctx.instances.get(newId).status === 'idle');

    const del = await api(ctx.baseUrl, 'DELETE', `/api/instances/${newId}`);
    assert.equal(del.status, 200);

    // The child runs the whole normal lifecycle: marked archived, still
    // normal, jsonl retained (archived sessions stay resumable), and dropped
    // from byId so no ghost row survives.
    await waitFor(() => isArchived(newSid));
    assert.equal(await isPersistent(newSid), false, 'the fork stays normal on exit');
    await fs.access(path.join(sessionDir, `${newSid}.jsonl`));
    assert.equal(ctx.instances.get(newId), undefined, 'the fork is evicted from byId');
  } finally { await ctx.close(); }
});

test('a normal source killed mid-fork does not corrupt the copy, and archives only itself', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffc-2222-3333-4444-555555555555';
    const { sessionDir, file } = await seedSession({
      ctx, projectName: 'normalforkrace', sid, lines: SEED_LINES,
    });
    const originalBytes = await fs.readFile(file);

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'normalforkrace', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    // Hold the instance: a normal session is evicted from byId the moment its
    // subprocess exits, which is exactly what this test provokes.
    const inst = ctx.instances.get(id);
    // Overlap the two on purpose — no await between them, so the source's
    // on-exit archive lands somewhere inside the fork's read/write window.
    const forking = inst.forkAtUserMessage(1, 'second');
    const killing = inst.kill({ graceMs: 0 });
    const [forked] = await Promise.all([forking, killing]);

    // Every assertion below holds under EVERY interleaving — none of them says
    // which operation landed first. That is the claim being pinned.
    const newFile = path.join(sessionDir, `${forked.newSessionId}.jsonl`);
    const copied = (await fs.readFile(newFile, 'utf8')).split('\n').filter(l => l.trim());
    assert.deepEqual(copied.slice(0, SEED_PREFIX.length), SEED_PREFIX,
      'the copy is the exact prefix, whatever the source subprocess was doing');
    // Nothing of the source's dying turn is folded in behind it — the only
    // lines past the prefix are the resume-picker anchor fork writes itself.
    assert.deepEqual(
      copied.slice(SEED_PREFIX.length).map(l => JSON.parse(l).type).sort(),
      [...SESSION_METADATA_TYPES].sort(),
      'the copy carries nothing past the prefix but its own picker metadata');
    assert.equal((await fs.readFile(file)).toString(), originalBytes.toString(),
      'the source jsonl is byte-identical — the archive never deletes it');

    // Only the SOURCE moves: the archive's writes are keyed on the source id.
    await waitFor(() => isArchived(sid));
    assert.equal(await isPersistent(sid), false, 'the source stays normal through its own exit');
    assert.equal(await isArchived(forked.newSessionId), false,
      'the copy is not archived by the source\'s exit');
  } finally { await ctx.close(); }
});

// ── the rewrite interlock, owned by Instance.forkAtUserMessage ────
// Fork reads a jsonl a concurrent rewind/prune may be rewriting, so it claims
// the same flag those two do. These three pin the guard sequence surviving on
// the instance rather than the route: refuse while the flag is held, release it
// on the way out, and refuse a session that has no jsonl to read yet.

test('fork refuses 409 while another rewrite holds the session', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff8-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forkbusy', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
          { type: 'text', text: 'first reply' },
        ] } },
      ],
    });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkbusy', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle' && ctx.instances.get(id).backingSessionId);

    // Stand in for a rewind/prune mid-flight on the same instance.
    hold(ctx.instances.get(id), 'rewind');
    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 0, text: 'first' });
    assert.equal(fk.status, 409);
    assert.match(fk.body.error, /another rewind\/fork\/prune is in progress/);
  } finally { await ctx.close(); }
});

test('a successful fork releases its hold', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffff9-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forkrelease', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
          { type: 'text', text: 'first reply' },
        ] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
        { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [
          { type: 'text', text: 'second reply' },
        ] } },
      ],
    });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkrelease', mode: 'bypassPermissions', resume: sid,
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    assert.equal(ctx.instances.get(id).transition.blockedBy('rewind'), null,
      'the finally released the flag, so a second fork is not locked out');

    // Proof the release is real and not just observably-false: fork again.
    const again = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(again.status, 201);
  } finally { await ctx.close(); }
});

test('fork on an instance that never took a turn is refused 400', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'forkvirgin' });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkvirgin', mode: 'bypassPermissions',
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');
    // launch() mints a backing id eagerly, so the "no jsonl to read yet" state
    // has to be staged directly — it is what an instance looks like before its
    // first turn has produced a transcript.
    ctx.instances.get(id).backingSessionId = null;

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 0, text: 'first' });
    assert.equal(fk.status, 400);
    assert.match(fk.body.error, /has not yet received a turn/);
  } finally { await ctx.close(); }
});


// ── the fork must carry the BACKEND ──────────────────────────────────────
// forkSessionAtUserMessage copies the jsonl but writes no backend record for
// the new sessionId, so create()'s recorded-backend recovery finds nothing. If the fork
// route omits `backend`, the new instance silently falls back to the identity
// `claude` backend while keeping the substitution backend's foreign model id —
// and because that model is non-null, the BACKEND_MODEL_MISSING guard never
// fires, so it launches a real `claude --model <foreign-id>` against the
// Anthropic account. Deliberately a USER-DEFINED backend with a `[1m]`-tagged
// model, so a tag-stripping or `=== 'ollama'` regression also fails here.
test('fork carries backend + exact model + capacity to the new instance', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await addBackend({
      id: 'codex', label: 'Codex',
      template: 'codexctl run claude --model {model} --', env: [],
    });
    await addCustomModel({ label: 'Sol', model: 'gpt-5.6-sol[1m]', backend: 'codex', contextWindow: 1_000_000 });

    const sid = 'fffffff5-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forkbackend', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
      ],
    });

    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkbackend', mode: 'bypassPermissions', resume: sid,
      backend: 'codex', model: 'gpt-5.6-sol[1m]',
    });
    assert.equal(r.status, 201);
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');
    assert.equal(r.body.backend, 'codex');
    assert.equal(r.body.contextWindowTokens, 1_000_000);

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);

    const forked = fk.body.instance;
    assert.equal(forked.backend, 'codex', 'the fork must not fall back to the real claude backend');
    assert.equal(forked.model, 'gpt-5.6-sol[1m]', 'the registry key survives the fork byte-exact');
    assert.equal(forked.contextWindowTokens, 1_000_000);

    // …and it actually launched through the backend's template, not bare claude.
    const newInst = ctx.instances.get(forked.id);
    await waitFor(() => newInst.status === 'idle');
    assert.equal(newInst._spawnArgv[0], 'codexctl',
      'the forked subprocess must launch from the backend template');
    assert.ok(newInst._spawnArgv.includes('gpt-5.6-sol[1m]'));
  } finally { await ctx.close(); }
});

test('the forked sessionId has its backend recorded, so a later cold resume finds it', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await addBackend({
      id: 'codex2', label: 'Codex 2',
      template: 'codexctl run claude --model {model} --', env: [],
    });
    await addCustomModel({ label: 'Sol2', model: 'gpt-5.6-sol[1m]', backend: 'codex2', contextWindow: 1_000_000 });

    const sid = 'fffffff6-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forksidecar', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
      ],
    });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forksidecar', mode: 'bypassPermissions', resume: sid,
      backend: 'codex2', model: 'gpt-5.6-sol[1m]',
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);
    const newSid = fk.body.newSessionId;
    await waitFor(() => ctx.instances.get(fk.body.instance.id)?.status === 'idle');

    // Written by spawn(), which is what makes the fork resumable on its own
    // later — without it the fork resolves to `claude` on the next cold resume.
    assert.deepEqual(await settledSessionBackend(newSid), {
      backend: 'codex2', model: 'gpt-5.6-sol[1m]', contextWindowTokens: 1_000_000,
    });
  } finally { await ctx.close(); }
});


// ── the live registry WINS over a carried capacity ───────────────────────
// `create()` documents `resolveContextWindowTokens(...) ?? carried` — live first,
// carried only as a fallback. Every other test has carried == live, or live ==
// null, so the two sources never disagree and the precedence passes with the
// operands swapped. This is the only test where they differ AND live resolves.
test('a fork prefers the live registry window over the carried one when they disagree', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await addBackend({
      id: 'codex3', label: 'Codex 3',
      template: 'codexctl run claude --model {model} --', env: [],
    });
    // The row's CURRENT window. The source instance will carry a different one.
    await addCustomModel({ label: 'Sol3', model: 'gpt-5.6-sol[1m]', backend: 'codex3', contextWindow: 400_000 });
    assert.equal(resolveContextWindowTokens({ backend: 'codex3', model: 'gpt-5.6-sol[1m]' }), 400_000);

    const sid = 'fffffff7-2222-3333-4444-555555555555';
    await seedSession({
      ctx, projectName: 'forkprec', sid,
      lines: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
        { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } },
        { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
      ],
    });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: 'forkprec', mode: 'bypassPermissions', resume: sid,
      backend: 'codex3', model: 'gpt-5.6-sol[1m]',
    });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');

    // Force a DISAGREEMENT: the source instance carries a stale 999_999 (the shape
    // a session gets when it was created while the row declared something else),
    // while the registry now says 400_000.
    const src = ctx.instances.get(id);
    src.contextWindowTokens = 999_999;

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 1, text: 'second' });
    assert.equal(fk.status, 201);

    // The fork must adopt the registry's CURRENT number, not the value it was
    // handed. A user who corrects a model's window in Settings expects the next
    // spawn to use the correction; carrying-wins would pin the stale one forever.
    assert.equal(fk.body.instance.contextWindowTokens, 400_000,
      'live registry resolution wins over the carried fallback when both resolve');
    assert.notEqual(fk.body.instance.contextWindowTokens, 999_999);
  } finally { await ctx.close(); }
});

// ── whole-session fork (no anchor) ───────────────────────────────────────
// A fork body with neither `userMessageIndex` nor `text` copies the whole
// transcript (Instance.forkAtTip): nothing dropped, nothing prefilled, between
// turns only. It shares forkAtUserMessage's guards and its create() argument
// derivation (_claimForkSource / _finishFork).

// Seeds `lines` under `projectName`, resumes it (extra create()
// fields in `spawn`) and waits for idle. Returns the instance id and the file.
async function resumeSeeded(ctx, projectName, sid, lines, spawn = {}) {
  const seeded = await seedSession({ ctx, projectName, sid, lines });
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
    project: projectName, mode: 'bypassPermissions', resume: sid, ...spawn,
  });
  assert.equal(r.status, 201);
  const id = r.body.id;
  await waitFor(() => ctx.instances.get(id).status === 'idle' && ctx.instances.get(id).backingSessionId);
  return { id, ...seeded };
}

test('an anchorless fork copies the whole transcript, leaves the source intact, and prefills nothing', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffb-2222-3333-4444-555555555555';
    const { id, file, sessionDir } = await resumeSeeded(ctx, 'forkwhole', sid, SEED_LINES);
    const originalBytes = await fs.readFile(file);

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(fk.status, 201);
    assert.equal(fk.body.droppedText, null, 'nothing was dropped');
    assert.ok(fk.body.newSessionId && fk.body.newSessionId !== sid);
    assert.equal((await fs.readFile(file)).toString(), originalBytes.toString(), 'the source jsonl is byte-identical');

    const copied = (await fs.readFile(path.join(sessionDir, `${fk.body.newSessionId}.jsonl`), 'utf8'))
      .split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    assert.deepEqual(
      copied.filter(o => o.type === 'user' && typeof o.message?.content === 'string').map(o => o.uuid),
      ['u1', 'u2'], 'every prompt survives, the last one included');
    assert.deepEqual(copied.filter(o => !SESSION_METADATA_TYPES.has(o.type)).map(o => o.uuid), ['u1', 'a1', 'u2', 'a2'],
      'the last answer survives too');

    const newId = fk.body.instance.id;
    const child = ctx.instances.get(newId);
    assert.equal(child.pendingPrefill, null, 'no prefill is stored on the fork');
    await waitFor(() => child.status === 'idle');
    assert.deepEqual(child.ringSnapshot().filter(ev => ev.kind === 'user_echo').map(ev => ev.text), ['first', 'second']);

    const c = await wsClient(ctx.wsUrl);
    c.send({ t: 'subscribe', id: newId });
    const snap = await c.wait(m => m.t === 'snapshot' && m.id === newId);
    assert.equal('droppedText' in snap, false, 'the first snapshot carries no composer prefill');
    await c.close();

    assert.deepEqual(ctx.instances.get(id).ringSnapshot().filter(ev => ev.kind === 'user_echo').map(ev => ev.text),
      ['first', 'second'], 'the source ring is untouched');
  } finally { await ctx.close(); }
});

test('an anchorless fork inherits persistent, title and backend like a message fork', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await addBackend({ id: 'codexw', label: 'Codex W', template: 'codexctl run claude --model {model} --', env: [] });
    await addCustomModel({ label: 'SolW', model: 'gpt-5.6-sol[1m]', backend: 'codexw', contextWindow: 1_000_000 });
    const sid = 'fffffffc-2222-3333-4444-555555555555';
    await setTitle(sid, 'Auth refactor');
    const { id } = await resumeSeeded(ctx, 'forkwholeinherit', sid, SEED_LINES,
      { persistent: true, backend: 'codexw', model: 'gpt-5.6-sol[1m]' });

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(fk.status, 201);
    const forked = fk.body.instance;
    assert.equal(forked.persistent, true, 'the fork of a persistent session is persistent');
    await waitFor(() => isPersistent(fk.body.newSessionId));
    assert.equal(await getTitle(fk.body.newSessionId), FORK_TITLE_PREFIX + 'Auth refactor');
    assert.equal(forked.backend, 'codexw');
    assert.equal(forked.model, 'gpt-5.6-sol[1m]');
    assert.equal(forked.contextWindowTokens, 1_000_000);
    assert.equal(await getTitle(sid), 'Auth refactor', 'the source keeps its title');
  } finally { await ctx.close(); }
});

test('an anchorless fork of a session awaiting a plan succeeds and the fork carries the same ask', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffd-2222-3333-4444-555555555555';
    const { id } = await resumeSeeded(ctx, 'forkwholeplan', sid, [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'plan it' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tp', name: 'ExitPlanMode', input: { plan: 'p' } },
      ], stop_reason: 'tool_use' } },
    ]);
    const source = ctx.instances.get(id);
    await waitFor(() => source.summary().awaitingUser === 'plan');

    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(fk.status, 201);
    const child = ctx.instances.get(fk.body.instance.id);
    await waitFor(() => child.status === 'idle');
    await waitFor(() => child.summary().awaitingUser === source.summary().awaitingUser);
    assert.equal(child.summary().awaitingUserSource, source.summary().awaitingUserSource);
  } finally { await ctx.close(); }
});

test('a half-anchored fork body is refused 400', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'fffffffe-2222-3333-4444-555555555555';
    const { id, sessionDir } = await resumeSeeded(ctx, 'forkhalf', sid, SEED_LINES);
    const textOnly = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { text: 'x' });
    assert.equal(textOnly.status, 400);
    assert.match(textOnly.body.error, /userMessageIndex/);
    const indexOnly = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, { userMessageIndex: 0 });
    assert.equal(indexOnly.status, 400);
    assert.match(indexOnly.body.error, /text must be a string/);
    assert.deepEqual(await fs.readdir(sessionDir), [`${sid}.jsonl`], 'neither refusal wrote a fork');
  } finally { await ctx.close(); }
});

test('an anchorless fork refuses 409 while another rewrite holds the session, and a successful one releases it', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const sid = 'ffffff10-2222-3333-4444-555555555555';
    const { id } = await resumeSeeded(ctx, 'forkwholebusy', sid, SEED_LINES);
    const inst = ctx.instances.get(id);

    const release = hold(inst, 'rewind');
    const busy = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(busy.status, 409);
    assert.match(busy.body.error, /another rewind\/fork\/prune is in progress/);
    assert.equal(inst.transition.blockedBy('rewind'), 'rewind', 'a refusal leaves the other rewrite\'s claim alone');
    release();

    const ok = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(ok.status, 201);
    assert.equal(inst.transition.blockedBy('rewind'), null, 'the finally released the flag');
    const again = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(again.status, 201, 'the release is real: a second fork succeeds');
  } finally { await ctx.close(); }
});

test('an anchorless fork before the first turn is refused 400', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'forkwholevirgin' });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'forkwholevirgin', mode: 'bypassPermissions' });
    const id = r.body.id;
    await waitFor(() => ctx.instances.get(id).status === 'idle');
    ctx.instances.get(id).backingSessionId = null;
    const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${id}/fork`, {});
    assert.equal(fk.status, 400);
    assert.match(fk.body.error, /has not yet received a turn/);
    assert.equal(ctx.instances.get(id).transition.blockedBy('rewind'), null, 'a refusal before the claim holds no flag');
  } finally { await ctx.close(); }
});

// ── fork at a renewal boundary ───────────────────────────────────────────
// A body `{ boundary }` (a "Context renewed" divider's segmentId) forks the
// conversation from before that renewal (Instance.forkAtRenewal): the
// pre-renewal segment cut before the turn that requested it (whole for a typed
// `/clear`), into a new one-segment session. The source is untouched.

// Seed a chain (segmentChain shape) under `project` and resume it by public id.
async function resumeChainIn(ctx, project, segments, spawn = {}) {
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: project });
  const place = localPlace(path.join(ctx.projectsRoot, project));
  const publicId = segments[0].id.slice(0, 8);
  await seedSegmentChain({ place, publicId, segments });
  const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', resume: publicId, ...spawn });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = ctx.instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle' && inst.backingSessionId);
  const file = (id) => sessionFilePath(place, id);
  const chain = async () => {
    const { current, segments: segs } = JSON.parse(await fs.readFile(path.join(orchStoreRoot(), 'sessions.json'), 'utf8')).sessions[publicId];
    return { current, segments: segs };
  };
  return { inst, publicId, place, file, chain };
}

const pureTexts = (text) => text.split('\n').filter(Boolean).map(l => JSON.parse(l))
  .filter(isPureUserPromptLine).map(o => o.message.content);
const forkBoundary = (ctx, inst, boundary) => api(ctx.baseUrl, 'POST', `/api/instances/${inst.id}/fork`, { boundary });

test('a boundary fork copies the pre-renewal segment cut before the request and leaves the source untouched', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const P = 'b0000001-2222-4333-8444-555555555555', N = 'b0000002-2222-4333-8444-555555555555';
    const { inst, file, chain } = await resumeChainIn(ctx, 'forkbound', [
      { id: P, reason: 'initial', archived: true, records: preRenewalRecords('m') },
      { id: N, reason: 'renew', records: postRenewalRecords('m') },
    ]);
    const before = { p: await fs.readFile(file(P), 'utf8'), n: await fs.readFile(file(N), 'utf8'), chain: await chain() };

    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 201, JSON.stringify(fk.body));
    assert.equal(fk.body.droppedText, null);
    assert.equal(await fs.readFile(file(P), 'utf8'), before.p, 'P is byte-identical');
    assert.equal(await fs.readFile(file(N), 'utf8'), before.n, 'N is byte-identical');
    assert.deepEqual(await chain(), before.chain, 'the source\'s chain is unchanged');
    assert.equal(inst.backingSessionId, N, 'the source still runs N');

    assert.deepEqual(pureTexts(await fs.readFile(file(fk.body.newSessionId), 'utf8')), ['m brief', declinedRequest('m')],
      'the fork holds the prompts before the request');
    const child = ctx.instances.get(fk.body.instance.id);
    assert.equal(child.pendingPrefill, null, 'no prefill');
    await waitFor(() => child.status === 'idle');
    assert.deepEqual(child.ringSnapshot().filter(e => e.kind === 'user_echo').map(e => e.text), ['m brief', declinedRequest('m')]);
    assert.equal(child.summary().segmentCount, 1, 'the fork is one segment');
  } finally { await ctx.close(); }
});

test('an older boundary forks from that boundary\'s pre segment', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const A = 'b0000011-2222-4333-8444-555555555555', B = 'b0000012-2222-4333-8444-555555555555', C = 'b0000013-2222-4333-8444-555555555555';
    const { inst, file } = await resumeChainIn(ctx, 'forkolder', [
      { id: A, reason: 'initial', archived: true, records: preRenewalRecords('a') },
      { id: B, reason: 'renew', archived: true, records: [...postRenewalRecords('a'), ...preRenewalRecords('b')] },
      { id: C, reason: 'renew', records: postRenewalRecords('b') },
    ]);
    const older = await forkBoundary(ctx, inst, B);
    assert.equal(older.status, 201, JSON.stringify(older.body));
    assert.deepEqual(pureTexts(await fs.readFile(file(older.body.newSessionId), 'utf8')), ['a brief', declinedRequest('a')]);
    const latest = await forkBoundary(ctx, inst, C);
    assert.equal(latest.status, 201, JSON.stringify(latest.body));
    assert.deepEqual(pureTexts(await fs.readFile(file(latest.body.newSessionId), 'utf8')).slice(-2), ['b brief', declinedRequest('b')],
      'the latest boundary forks from B, cut before B\'s request');
  } finally { await ctx.close(); }
});

test('a typed /clear boundary forks the whole pre segment', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const P = 'b0000021-2222-4333-8444-555555555555', N = 'b0000022-2222-4333-8444-555555555555';
    const records = segmentTurns('t', 2);
    const { inst, file } = await resumeChainIn(ctx, 'forktyped', [
      { id: P, reason: 'initial', archived: true, records },
      { id: N, reason: 'renew', records: postTypedClearRecords('t') },
    ]);
    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 201, JSON.stringify(fk.body));
    const copied = (await fs.readFile(file(fk.body.newSessionId), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))
      .filter(o => !SESSION_METADATA_TYPES.has(o.type));
    assert.deepEqual(copied, records, 'every line of P, nothing cut');
  } finally { await ctx.close(); }
});

test('a boundary fork inherits persistent, title and backend', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    await addBackend({ id: 'codexb', label: 'Codex B', template: 'codexctl run claude --model {model} --', env: [] });
    await addCustomModel({ label: 'SolB', model: 'gpt-5.6-sol[1m]', backend: 'codexb', contextWindow: 1_000_000 });
    const P = 'b0000031-2222-4333-8444-555555555555', N = 'b0000032-2222-4333-8444-555555555555';
    const { inst, publicId } = await resumeChainIn(ctx, 'forkboundinherit', [
      { id: P, reason: 'initial', archived: true, records: preRenewalRecords('i') },
      { id: N, reason: 'renew', persistent: true, records: postRenewalRecords('i') },
    ], { persistent: true, backend: 'codexb', model: 'gpt-5.6-sol[1m]' });
    await setTitle(publicId, 'Renewed work');
    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 201, JSON.stringify(fk.body));
    const forked = fk.body.instance;
    assert.equal(forked.persistent, true);
    await waitFor(() => isPersistent(fk.body.newSessionId));
    assert.equal(await getTitle(fk.body.newSessionId), FORK_TITLE_PREFIX + 'Renewed work');
    assert.equal(forked.backend, 'codexb');
    assert.equal(forked.model, 'gpt-5.6-sol[1m]');
    assert.equal(forked.contextWindowTokens, 1_000_000);
  } finally { await ctx.close(); }
});

test('a request that was the segment\'s first prompt refuses 400 nothing to fork', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const P = 'b0000041-2222-4333-8444-555555555555', N = 'b0000042-2222-4333-8444-555555555555';
    const { inst, place } = await resumeChainIn(ctx, 'forkfirst', [
      { id: P, reason: 'initial', archived: true, records: preRenewalRecords('f').slice(4) },
      { id: N, reason: 'renew', records: postRenewalRecords('f') },
    ]);
    const dir = path.dirname(sessionFilePath(place, P));
    const files = (await fs.readdir(dir)).sort();
    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 400, JSON.stringify(fk.body));
    assert.match(fk.body.error, /nothing before this prompt to fork from/);
    assert.deepEqual((await fs.readdir(dir)).sort(), files, 'nothing was written');
    assert.equal(inst.transition.blockedBy('rewind'), null, 'the claim is released');
  } finally { await ctx.close(); }
});

test('a boundary fork whose pre segment is gone refuses 409 PRE_RENEWAL_GONE', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const P = 'b0000051-2222-4333-8444-555555555555', N = 'b0000052-2222-4333-8444-555555555555';
    const { inst, file } = await resumeChainIn(ctx, 'forkgone', [
      { id: P, reason: 'initial', archived: true, records: preRenewalRecords('g') },
      { id: N, reason: 'renew', records: postRenewalRecords('g') },
    ]);
    await fs.rm(file(P));
    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 409, JSON.stringify(fk.body));
    assert.equal(fk.body.code, PRE_RENEWAL_GONE);
    assert.equal(inst.transition.blockedBy('rewind'), null);
  } finally { await ctx.close(); }
});

test('`{boundary}` never routes to the tip fork', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const P = 'b0000061-2222-4333-8444-555555555555', N = 'b0000062-2222-4333-8444-555555555555';
    const { inst, place } = await resumeChainIn(ctx, 'forkroute', [
      { id: P, reason: 'initial', archived: true, records: preRenewalRecords('r') },
      { id: N, reason: 'renew', records: postRenewalRecords('r') },
    ]);
    let tipCalls = 0;
    inst.forkAtTip = async () => { tipCalls += 1; throw new Error('the tip fork must not run'); };
    const fk = await forkBoundary(ctx, inst, N);
    assert.equal(fk.status, 201, JSON.stringify(fk.body));
    assert.equal(tipCalls, 0);

    const dir = path.dirname(sessionFilePath(place, P));
    const files = (await fs.readdir(dir)).sort();
    for (const body of [{ boundary: N, text: 'x' }, { boundary: N, userMessageIndex: 0 }, { boundary: '../x' }]) {
      const r = await api(ctx.baseUrl, 'POST', `/api/instances/${inst.id}/fork`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(tipCalls, 0);
    assert.deepEqual((await fs.readdir(dir)).sort(), files, 'no refusal wrote a fork');
  } finally { await ctx.close(); }
});

// ── the source's per-session settings ────────────────────────────────────
// playbookEnforcement, autoApprovePlan and debug on every fork route.

const forkSettings = ({ playbookEnforcement, autoApprovePlan, debug }) => ({ playbookEnforcement, autoApprovePlan, debug });

// Each route: resume a source (extra create() fields in `spawn`) and name the
// /fork body that takes that route.
const FORK_ROUTES = [
  { route: 'message', resume: async (ctx, spawn) => {
    const { id } = await resumeSeeded(ctx, 'setmsg', 'c0000001-2222-4333-8444-555555555555', SEED_LINES, spawn);
    return { inst: ctx.instances.get(id), body: { userMessageIndex: 1, text: 'second' } };
  } },
  { route: 'whole-session', resume: async (ctx, spawn) => {
    const { id } = await resumeSeeded(ctx, 'settip', 'c0000002-2222-4333-8444-555555555555', SEED_LINES, spawn);
    return { inst: ctx.instances.get(id), body: {} };
  } },
  { route: 'boundary', resume: async (ctx, spawn) => {
    const N = 'c0000004-2222-4333-8444-555555555555';
    const { inst } = await resumeChainIn(ctx, 'setbound', [
      { id: 'c0000003-2222-4333-8444-555555555555', reason: 'initial', archived: true, records: preRenewalRecords('s') },
      { id: N, reason: 'renew', records: postRenewalRecords('s') },
    ], spawn);
    return { inst, body: { boundary: N } };
  } },
];

async function forkOf(ctx, inst, body) {
  const fk = await api(ctx.baseUrl, 'POST', `/api/instances/${inst.id}/fork`, body);
  assert.equal(fk.status, 201, JSON.stringify(fk.body));
  return ctx.instances.get(fk.body.instance.id);
}

for (const { route, resume } of FORK_ROUTES) {
  test(`a ${route} fork copies the source's current enforcement, plan auto-approve and debug`, async () => {
    const ctx = await bootServer({ scenarioPath: SCENARIO });
    try {
      const { inst, body } = await resume(ctx, {});
      // Changed after the spawn: the fork must follow the session, not the
      // arguments it was spawned with.
      inst.setPlaybookEnforcement('warn');
      inst.setAutoApprovePlan(true);
      const dbg = await api(ctx.baseUrl, 'POST', `/api/instances/${inst.id}/debug`);
      assert.equal(dbg.status, 200, JSON.stringify(dbg.body));

      const child = await forkOf(ctx, inst, body);
      assert.deepEqual(forkSettings(child),
        { playbookEnforcement: 'warn', autoApprovePlan: true, debug: true });
    } finally { await ctx.close(); }
  });

  test(`a ${route} fork of a source with debug off keeps it off when debug is on by default`, async () => {
    const ctx = await bootServer({ scenarioPath: SCENARIO });
    try {
      const prefs = await api(ctx.baseUrl, 'POST', '/api/settings/spawn/prefs', { debugByDefault: true });
      assert.equal(prefs.status, 200, JSON.stringify(prefs.body));
      const { inst, body } = await resume(ctx, { debug: false });
      assert.equal(inst.debug, false, 'the source runs without debug');

      const child = await forkOf(ctx, inst, body);
      assert.equal(child.debug, false);
      assert.equal(child.autoApprovePlan, false);
    } finally { await ctx.close(); }
  });
}

test('a fork of a conductor keeps its enforcement over a different Settings default', async () => {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  try {
    const set = await api(ctx.baseUrl, 'PUT', '/api/settings/conventions/conductor/default-playbook-enforcement', { mode: 'warn' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const sid = 'c0000005-2222-4333-8444-555555555555';
    const dir = path.join(ctx.claudeProjectsRoot, encodeCwd(path.join(ctx.projectsRoot, '.conduct')));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sid}.jsonl`), SEED_LINES.map(l => JSON.stringify(l)).join('\n') + '\n');
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', {
      project: '.conduct', mode: 'bypassPermissions', resume: sid, playbookEnforcement: 'enforce',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const inst = ctx.instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.backingSessionId);

    const child = await forkOf(ctx, inst, {});
    assert.equal(child.playbookEnforcement, 'enforce');
  } finally { await ctx.close(); }
});
