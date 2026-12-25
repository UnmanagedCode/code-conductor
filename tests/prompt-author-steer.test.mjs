// Authorship across a mid-turn steer and a coalesced delivery. A steer carries
// its own sender's author. A coalesced send — parked steers flushed after a
// block-edge stop, or the overage queue's combined resume — is ONE CLI line and
// carries ONE marker: human if any part is the human's, else conductor if any
// part is the conductor's, else the plugins' that wrote it, all of them named.
//
// See ./promptAuthorCase.mjs for the suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { waitFor, instForSession, driveTurn } from './helpers.mjs';
import { setupIdleWake, callTool, unwrap } from './idleWakeCase.mjs';
import { MID_TURN_NOTE, POST_STOP_STEER_NOTE } from '../src/instances.ts';
import { combineAuthors } from '../src/promptAuthor.ts';
import { isMidTurnNoteContent } from '../src/promptRecords.ts';
import {
  HUMAN_MARK, CONDUCTOR_MARK, PLUGIN_MARK, PLUGIN_PAGE_MARK, createProject, spawnConductor, spawnWorker, spawnHand,
  wsPrompt, pluginPrompt, pagePrompt, stdinUserLines, textBlocks, lastText, lineWith, echoWith, openFlaggedTurn, blockStop, throughOverage,
} from './promptAuthorCase.mjs';

let instances;
setupIdleWake(c => { ({ instances } = c); });
let seq = 0;
const stdinFile = () => path.join(process.env.PROJECTS_ROOT, '..', `stdin-${++seq}.jsonl`);

async function conducted() {
  await createProject('p');
  const c = await spawnConductor();
  const wFile = stdinFile();
  const w = await spawnWorker('p', c, wFile);
  return { c, w, wFile, wInst: instForSession(instances, w) };
}

test('a human WS steer into a running conductor turn is written human', async () => {
  const { c, w, wFile, wInst } = await conducted();
  await callTool('send_prompt', { sessionId: w, text: 'SLOWTURN from the conductor' }, { caller: c });
  await waitFor(() => wInst.status === 'turn');
  await wsPrompt(w, 'ABSORB the human steers');
  assert.equal(wInst.status, 'turn', 'precondition: the steer landed mid-turn');
  assert.equal(echoWith(w, 'ABSORB the human steers').author, 'human');
  assert.equal(echoWith(w, 'SLOWTURN from the conductor').author, 'conductor', 'the turn it joined keeps its own author');
  const line = await waitFor(async () => lineWith(await stdinUserLines(wFile), 'ABSORB the human steers'));
  assert.equal(lastText(line), HUMAN_MARK);
});

async function flaggedOpenTurn() {
  const fx = await conducted();
  await openFlaggedTurn(fx.w, fx.c);
  return fx;
}

// The ONE line the parked steers flushed as.
async function flushedLine(fx) {
  assert.equal(fx.wInst.steerPending, true, 'precondition: steers parked');
  blockStop(fx.wInst);
  return waitFor(async () => (await stdinUserLines(fx.wFile)).find(l => textBlocks(l)[0] === POST_STOP_STEER_NOTE));
}

test('parked steers from the conductor and the human flush as one line written human', async () => {
  const fx = await flaggedOpenTurn();
  await callTool('send_prompt', { sessionId: fx.w, text: 'conductor parked steer' }, { caller: fx.c });
  await wsPrompt(fx.w, 'human parked steer');
  const line = await flushedLine(fx);
  assert.ok(textBlocks(line).some(t => t.includes('conductor parked steer') && t.includes('human parked steer')),
    'both steers rode one line');
  assert.equal(lastText(line), HUMAN_MARK);
  assert.equal(echoWith(fx.w, 'human parked steer').author, 'human');
});

test('parked steers from the conductor alone flush as one line written conductor', async () => {
  const fx = await flaggedOpenTurn();
  await callTool('send_prompt', { sessionId: fx.w, text: 'first parked brief' }, { caller: fx.c });
  await callTool('send_prompt', { sessionId: fx.w, text: 'second parked brief' }, { caller: fx.c });
  const line = await flushedLine(fx);
  assert.equal(lastText(line), CONDUCTOR_MARK);
  assert.equal(echoWith(fx.w, 'second parked brief').author, 'conductor');
});

test('the overage queue\'s combined resume is written human when the human queued a part', async () => {
  const { c, w, wFile, wInst } = await conducted();
  await throughOverage(wInst, async () => {
    const sent = unwrap(await callTool('send_prompt', { sessionId: w, text: 'queued conductor brief' }, { caller: c }));
    assert.notEqual(sent.ok, false, JSON.stringify(sent));
    await wsPrompt(w, 'queued human words');
    assert.equal(wInst._overageQueue.length, 2, 'precondition: both sends queued');
  });
  const line = await waitFor(async () => lineWith(await stdinUserLines(wFile), 'queued human words'));
  assert.ok(textBlocks(line).some(t => t.includes('queued conductor brief')), 'one combined line');
  assert.equal(lastText(line), HUMAN_MARK);
  assert.equal(echoWith(w, 'queued human words').author, 'human');
});

// ── a plugin's messages ────────────────────────────────────────────────────

const JOINED = [
  ['one plugin', ['plugin:a'], 'plugin:a'],
  ['one plugin twice', ['plugin:a', 'plugin:a'], 'plugin:a'],
  ['two backends', ['plugin:a', 'plugin:b'], 'plugin:a,b'],
  ['a backend and a page', ['plugin:a', 'plugin-page:b'], 'plugin-page:a,b'],
  ['an already joined author', ['plugin-page:a,b', 'plugin:b', 'plugin:c'], 'plugin-page:a,b,c'],
  ['a plugin and the user', ['plugin:a', 'human'], 'human'],
  ['a plugin and the conductor', ['conductor', 'plugin-page:a'], 'conductor'],
  ['a plugin and an unknown sender', ['plugin:a', undefined], undefined],
  ['nobody known', [undefined], undefined],
];
for (const [label, authors, want] of JOINED) {
  test(`combineAuthors: ${label}`, () => assert.equal(combineAuthors(authors), want));
}

test('a plugin message sent mid-turn carries a note naming the plugin, still read as a note', async () => {
  const { c, w, wFile, wInst } = await conducted();
  await callTool('send_prompt', { sessionId: w, text: 'SLOWTURN from the conductor' }, { caller: c });
  await waitFor(() => wInst.status === 'turn');
  await pluginPrompt(w, 'ABSORB a mail');
  const line = await waitFor(async () => lineWith(await stdinUserLines(wFile), 'ABSORB a mail'));
  const [note, body, mark] = textBlocks(line);
  assert.equal(note, MID_TURN_NOTE.replace('The user sent this message', 'The plugin `code-inbox` sent this message'));
  assert.notEqual(note, MID_TURN_NOTE);
  assert.equal(isMidTurnNoteContent(note), true);
  assert.deepEqual([body, mark], ['ABSORB a mail', PLUGIN_MARK('code-inbox')]);
});

test('parked steers of two plugins flush as one line naming both, in the marker and the note', async () => {
  const fx = await flaggedOpenTurn();
  await pluginPrompt(fx.w, 'parked mail', 'code-inbox');
  await pluginPrompt(fx.w, 'parked sign-off', 'code-protocol');
  assert.equal(fx.wInst.steerPending, true, 'precondition: steers parked');
  blockStop(fx.wInst);
  const line = await waitFor(async () => lineWith(await stdinUserLines(fx.wFile), 'parked sign-off'));
  assert.equal(textBlocks(line)[0],
    POST_STOP_STEER_NOTE.replace('The user sent this message', 'The plugin `code-inbox,code-protocol` sent this message'));
  assert.equal(lastText(line), PLUGIN_MARK('code-inbox,code-protocol'));
  assert.equal(echoWith(fx.w, 'parked sign-off').author, 'plugin:code-inbox,code-protocol');
});

test('a plugin\'s parked steer flushed with the user\'s is the user\'s', async () => {
  const fx = await flaggedOpenTurn();
  await pluginPrompt(fx.w, 'parked mail');
  await wsPrompt(fx.w, 'human parked steer');
  const line = await flushedLine(fx);
  assert.ok(textBlocks(line).some(t => t.includes('parked mail') && t.includes('human parked steer')), 'both rode one line');
  assert.equal(lastText(line), HUMAN_MARK);
});

// A hand-spawned session writes no `human` marker, so its joined line is unmarked.
test('hand-spawned: a plugin\'s parked steer flushed with the user\'s is written unmarked', async () => {
  await createProject('p');
  const c = await spawnConductor();
  const file = stdinFile();
  const h = await spawnHand('p', file);
  await openFlaggedTurn(h, c);
  await pluginPrompt(h, 'parked mail');
  await wsPrompt(h, 'human parked steer');
  blockStop(instForSession(instances, h));
  const line = await waitFor(async () => lineWith(await stdinUserLines(file), 'human parked steer'));
  assert.deepEqual(textBlocks(line), [POST_STOP_STEER_NOTE, 'parked mail\n\nhuman parked steer']);
  assert.equal('author' in echoWith(h, 'human parked steer'), false);
});

test('the overage queue: a plugin\'s message is announced and delivered as the plugin\'s', async () => {
  const { w, wFile, wInst } = await conducted();
  await throughOverage(wInst, () => pluginPrompt(w, 'queued mail'));
  const queued = wInst.ringSnapshot().find(e => e.kind === 'overage_message_queued');
  assert.equal(queued.data.author, 'plugin:code-inbox');
  const line = await waitFor(async () => lineWith(await stdinUserLines(wFile), 'queued mail'));
  assert.equal(lastText(line), PLUGIN_MARK('code-inbox'));
  assert.equal(echoWith(w, 'queued mail').author, 'plugin:code-inbox');
});

test('the overage queue: the announcement of the user\'s own message names no author', async () => {
  const { w, wInst } = await conducted();
  await throughOverage(wInst, () => wsPrompt(w, 'queued human words'));
  assert.equal('author' in wInst.ringSnapshot().find(e => e.kind === 'overage_message_queued').data, false);
});

// A page's message ends a waiting question and a backend's does not, so a joined
// line that holds a page's counts as a page's.
const PAGE_AND_BACKEND = 'plugin-page:code-inbox,code-review';
test('a backend\'s and a page\'s parked steers flush as one line written as a page\'s, naming both', async () => {
  const fx = await flaggedOpenTurn();
  await pluginPrompt(fx.w, 'parked mail', 'code-inbox');
  await pagePrompt(fx.w, 'parked review', 'code-review');
  assert.equal(fx.wInst.steerPending, true, 'precondition: steers parked');
  blockStop(fx.wInst);
  const line = await waitFor(async () => lineWith(await stdinUserLines(fx.wFile), 'parked review'));
  assert.ok(textBlocks(line).some(t => t.includes('parked mail')), 'both rode one line');
  assert.equal(lastText(line), PLUGIN_PAGE_MARK('code-inbox,code-review'));
  assert.equal(echoWith(fx.w, 'parked review').author, PAGE_AND_BACKEND);
});

test('the overage queue: a backend\'s and a page\'s messages joined end a waiting question', async () => {
  await createProject('p');
  const file = stdinFile();
  const h = await spawnHand('p', file);
  const inst = instForSession(instances, h);
  await driveTurn(instances, h, () => wsPrompt(h, 'ASKTURN'));
  assert.equal(inst.summary().awaitingUser, 'question', 'premise: waiting');
  await throughOverage(inst, async () => {
    await pluginPrompt(h, 'queued mail', 'code-inbox');
    await pagePrompt(h, 'queued review', 'code-review');
    assert.equal(inst.summary().awaitingUser, 'question', 'premise: queued, not yet delivered');
  });
  const line = await waitFor(async () => lineWith(await stdinUserLines(file), 'queued review'));
  assert.equal(lastText(line), PLUGIN_PAGE_MARK('code-inbox,code-review'));
  assert.equal(echoWith(h, 'queued review').author, PAGE_AND_BACKEND);
  assert.equal(inst.summary().awaitingUser, null);
});
