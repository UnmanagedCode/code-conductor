// The owner's wake after a turn the HUMAN prompted: every turn-ending stub —
// folded, plain (delivered live into a mid-turn owner), INTERRUPTED and EXITED —
// opens its summary with a notice quoting the human's words. The heartbeat
// neither carries the notice nor uses it up. A conductor-started turn's stub is
// unchanged, and the human prompts are reported to the next wake only — each
// list belongs to the wake it travels with. A plugin's message is reported the
// same way under a notice of its own.
//
// See ./promptAuthorCase.mjs for the suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { waitFor, instForSession, driveTurn } from './helpers.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { setupIdleWake, callTool, findInterruptedStubFor } from './idleWakeCase.mjs';
import { HUMAN_PROMPT_QUOTE_MAX_CHARS } from '../src/promptAuthor.ts';
import { parseWakeCallback, WAKE_BODY_SEP } from '../shared/wakeCallback.ts';
import {
  HUMAN_NOTICE_LEAD, PLUGIN_NOTICE, createProject, spawnConductor, spawnWorker, spawnHand, wsPrompt, pluginPrompt, pagePrompt, wakesFor,
  openFlaggedTurn, blockStop, throughOverage, echoesOf,
} from './promptAuthorCase.mjs';

let instances;
setupIdleWake(c => { ({ instances } = c); });
let seq = 0;
const stdinFile = () => path.join(process.env.PROJECTS_ROOT, '..', `stdin-${++seq}.jsonl`);

async function conducted() {
  await createProject('p');
  const c = await spawnConductor();
  const w = await spawnWorker('p', c, stdinFile());
  return { c, w, cInst: instForSession(instances, c), wInst: instForSession(instances, w) };
}

const completions = (c, w) => wakesFor(c, w).filter(ev => !ev.text.includes('did NOT finish'));
// The (n+1)th completion wake about `w` in C's ring, once it lands.
const nthCompletion = (c, w, n) => waitFor(() => completions(c, w)[n]);
const summaryOf = (ev) => parseWakeCallback(ev.text).summary;

test('a human-prompted turn wakes the owner with the notice first, quoting the prompt', async () => {
  const { c, w } = await conducted();
  await driveTurn(instances, w, () => wsPrompt(w, 'please rename the module\nand keep the tests'));
  const wake = await nthCompletion(c, w, 0);
  const summary = summaryOf(wake);
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), `summary opens with the notice: ${summary}`);
  assert.ok(summary.includes('> please rename the module\n> and keep the tests'),
    `every quoted line is prefixed: ${summary}`);
  assert.ok(wake.text.includes(WAKE_BODY_SEP), 'still the folded stub');
  assert.ok(summary.includes(`Worker \`${w}\` finished its turn.`), 'the usual report follows the notice');
});

test('a conductor-started turn\'s stub is byte-identical to the plain report', async () => {
  const { c, w } = await conducted();
  await driveTurn(instances, w, () => callTool('send_prompt', { sessionId: w, text: 'conductor brief' }, { caller: c }));
  const wake = await nthCompletion(c, w, 0);
  assert.equal(summaryOf(wake),
    `Worker \`${w}\` finished its turn. Its recent output is folded in below (equivalent to a default `
    + `\`mcp__code-conductor__get_recent_messages({sessionId:"${w}"})\` call), so you do NOT need to `
    + 'call get_recent_messages again — read it and decide the next step.');
  assert.doesNotMatch(wake.text, /HUMAN/);
});

test('conductor, human, conductor turns: only the human turn\'s wake carries the notice', async () => {
  const { c, w, cInst } = await conducted();
  const steps = [
    () => callTool('send_prompt', { sessionId: w, text: 'brief one' }, { caller: c }),
    () => wsPrompt(w, 'human in the middle'),
    () => callTool('send_prompt', { sessionId: w, text: 'brief two' }, { caller: c }),
  ];
  for (const [i, step] of steps.entries()) {
    await driveTurn(instances, w, step);
    await nthCompletion(c, w, i);
    await waitFor(() => cInst.status === 'idle');
  }
  const noticed = completions(c, w).map(ev => summaryOf(ev).startsWith(HUMAN_NOTICE_LEAD));
  assert.deepEqual(noticed, [false, true, false]);
  assert.ok(summaryOf(completions(c, w)[1]).includes('> human in the middle'));
});

test('a human steer into a running conductor turn puts the notice on that turn\'s wake', async () => {
  const { c, w, wInst } = await conducted();
  await callTool('send_prompt', { sessionId: w, text: 'SLOWTURN conductor work' }, { caller: c });
  await waitFor(() => wInst.status === 'turn');
  await wsPrompt(w, 'ABSORB human correction');
  const summary = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes('> ABSORB human correction'), summary);
  assert.ok(!summary.includes('SLOWTURN conductor work'), 'the conductor\'s own brief is not quoted');
});

test('the plain stub delivered live into a mid-turn owner carries the notice', async () => {
  const { c, w, cInst } = await conducted();
  await callTool('send_prompt', { sessionId: c, text: 'CSLOW keep the conductor busy' });
  await waitFor(() => cInst.status === 'turn');
  await driveTurn(instances, w, () => wsPrompt(w, 'human while the conductor works'));
  const wake = await nthCompletion(c, w, 0);
  assert.ok(!wake.text.includes(WAKE_BODY_SEP), 'precondition: the plain (live) stub');
  assert.ok(summaryOf(wake).startsWith(HUMAN_NOTICE_LEAD), summaryOf(wake));
  assert.ok(summaryOf(wake).includes('> human while the conductor works'));
});

test('a heartbeat mid human turn carries no notice and leaves it for the final wake', async () => {
  const { c, w, wInst } = await conducted();
  await callTool('set_idle_timeout', { sessionId: w, timeoutSeconds: 1 }, { caller: c });
  await wsPrompt(w, 'LONGTURN human asks for a long job');
  await waitFor(() => wInst.status === 'turn');
  const beat = await waitFor(() => wakesFor(c, w).find(ev => ev.text.includes('did NOT finish')));
  assert.doesNotMatch(beat.text, /HUMAN/, 'the heartbeat carries no notice');
  const final = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(final.startsWith(HUMAN_NOTICE_LEAD), `the final wake still has it: ${final}`);
  assert.ok(final.includes('> LONGTURN human asks for a long job'));
});

test('a force-interrupted human turn\'s INTERRUPTED stub carries the notice', async () => {
  const { c, w, wInst } = await conducted();
  await wsPrompt(w, 'OPENTURN human starts something');
  await waitFor(() => wInst.status === 'turn' && !wInst._quiescence.empty);
  await waitFor(() => instances.hasArmedWake(wInst.id));
  await wInst.interrupt({ force: true });
  const stub = await waitFor(() => findInterruptedStubFor(instForSession(instances, c), w));
  const summary = summaryOf(stub);
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes('> OPENTURN human starts something'));
  assert.match(summary, /was INTERRUPTED/);
});

test('a human turn whose CLI exits on its own: the EXITED stub carries the notice', async () => {
  const { c, w, wInst } = await conducted();
  await wsPrompt(w, 'OPENTURN human before the crash');
  await waitFor(() => wInst.status === 'turn' && !wInst._quiescence.empty);
  await waitFor(() => instances.hasArmedWake(wInst.id));
  wInst.proc.stderr.write('fatal: gone\n');
  await waitFor(() => wInst._stderr.includes('fatal: gone'));
  wInst.proc.kill('SIGKILL');
  const stub = await waitFor(() => wakesFor(c, w).find(ev => ev.text.includes('EXITED')));
  const summary = summaryOf(stub);
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes('> OPENTURN human before the crash'));
});

test('a hand-spawned session the conductor prompted does not wake it, until the conductor adopts it', async () => {
  await createProject('p');
  const c = await spawnConductor();
  const h = await spawnHand('p', stdinFile());
  await driveTurn(instances, h, () => callTool('send_prompt', { sessionId: h, text: 'dispatch to hand' }, { caller: c }));
  await driveTurn(instances, h, () => wsPrompt(h, 'human into the hand-spawned session'));
  await quiesceHub(instances._idleHub);
  assert.deepEqual(wakesFor(c, h), [], 'neither its own send nor the human\'s prompt wakes the conductor');
  await callTool('adopt_session', { sessionId: h }, { caller: c });
  await driveTurn(instances, h, () => wsPrompt(h, 'human after the adoption'));
  const summary = summaryOf(await nthCompletion(c, h, 0));
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD) && summary.includes('> human after the adoption'), summary);
  assert.ok(!summary.includes('human into the hand-spawned session'), 'a prompt from before the adoption is not quoted');
});

// A conducted worker whose owner is gone: its turns arm no wake, so nothing will
// ever report its human prompts — the record must not outlive the turn.
async function orphaned() {
  const { c, w, cInst, wInst } = await conducted();
  await instances.remove(cInst.id);
  assert.equal(instances.byId.has(cInst.id), false, 'precondition: the owner is gone');
  assert.equal(instances.byId.has(wInst.id), true, 'precondition: the worker outlives it');
  return { c, w, wInst };
}

test('no armed wake: a human turn its CLI dies in keeps no human prompts', async () => {
  const { w, wInst } = await orphaned();
  // Persistent, as a conducted worker made persistent is: its exit leaves it
  // listed, so no purge clears the hub for it.
  wInst.persistent = true;
  await wsPrompt(w, 'OPENTURN nobody is watching');
  await waitFor(() => wInst.status === 'turn' && !wInst._quiescence.empty);
  assert.equal(instances.hasArmedWake(wInst.id), false, 'precondition: nothing armed');
  wInst.proc.stderr.write('fatal: gone\n');
  await waitFor(() => wInst._stderr.includes('fatal: gone'));
  wInst.proc.kill('SIGKILL');
  await waitFor(() => wInst.status === 'crashed' || wInst.status === 'exited');
  assert.equal(instances.byId.has(wInst.id), true, 'precondition: the exited worker is still listed');
  assert.deepEqual(instances.pendingOutsidePrompts(wInst.id), {});
});

test('no armed wake: a human turn a commanded stop interrupts keeps no human prompts', async () => {
  const { w, wInst } = await orphaned();
  await wsPrompt(w, 'OPENTURN nobody is watching');
  await waitFor(() => wInst.status === 'turn' && !wInst._quiescence.empty);
  assert.equal(instances.hasArmedWake(wInst.id), false, 'precondition: nothing armed');
  const ended = waitFor(() => wInst.ringSnapshot().some(e => e.kind === 'turn_end'));
  wInst.interruptTurnForStop();
  await ended;
  assert.equal(wInst._stopInterruptedTurn, true, 'precondition: the stop-interrupted turn_end');
  assert.deepEqual(instances.pendingOutsidePrompts(wInst.id), {});
});

// A conducted worker spawned anonymously: no conductor owns it, and none is
// recorded that could come back for its turns.
async function spawnerless() {
  await createProject('p');
  const w = await spawnWorker('p', null, stdinFile());
  const wInst = instForSession(instances, w);
  assert.equal(wInst.parentSessionId, null, 'precondition: no recorded spawner');
  return { w, wInst };
}

test('no armed wake and no spawner: a human turn that completes normally keeps no human prompts', async () => {
  const { w, wInst } = await spawnerless();
  assert.deepEqual(instances._idleHub.ownersOf(wInst.id), [], 'precondition: no owner to arm');
  await driveTurn(instances, w, () => wsPrompt(w, 'nobody is watching this one'));
  const echo = wInst.ringSnapshot().filter(e => e.kind === 'user_echo').at(-1);
  assert.equal(echo.author, 'human', 'precondition: the prompt was recorded as the human\'s');
  assert.deepEqual(instances.pendingOutsidePrompts(wInst.id), {});
});

// ── a plugin's messages ────────────────────────────────────────────────────

const finished = (w) => `Worker \`${w}\` finished its turn.`;

for (const [entrance, send, id] of [['backend', pluginPrompt, 'code-inbox'], ['page', pagePrompt, 'code-review']]) {
  test(`a turn a plugin's ${entrance} prompted wakes the owner with the plugin notice, naming the plugin and quoting it`, async () => {
    const { c, w } = await conducted();
    await driveTurn(instances, w, () => send(w, 'round one\nrename it', id));
    const summary = summaryOf(await nthCompletion(c, w, 0));
    assert.ok(summary.startsWith(`${PLUGIN_NOTICE}\nFrom ${id}:\n> round one\n> rename it\n${finished(w)}`), summary);
  });
}

test('the user and two plugins in one turn: the user\'s notice first and unchanged, then each plugin\'s message under its name', async () => {
  const { c, w, wInst } = await conducted();
  await pluginPrompt(w, 'SLOWTURN mail', 'code-inbox');
  await waitFor(() => wInst.status === 'turn');
  await wsPrompt(w, 'ABSORB the user says');
  await pagePrompt(w, 'ABSORB a review', 'code-review');
  const summary = summaryOf(await nthCompletion(c, w, 0));
  const [user, rest] = summary.split(PLUGIN_NOTICE);
  assert.ok(user.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(user.endsWith('Their message(s), oldest first:\n> ABSORB the user says\n'), user);
  assert.ok(rest.startsWith(`\nFrom code-inbox:\n> SLOWTURN mail\nFrom code-review:\n> ABSORB a review\n${finished(w)}`), rest);
});

test('a plugin\'s message is reported to the next wake only', async () => {
  const { c, w, cInst } = await conducted();
  await driveTurn(instances, w, () => pluginPrompt(w, 'you have mail'));
  await nthCompletion(c, w, 0);
  await waitFor(() => cInst.status === 'idle');
  await driveTurn(instances, w, () => callTool('send_prompt', { sessionId: w, text: 'conductor brief' }, { caller: c }));
  assert.ok(summaryOf(await nthCompletion(c, w, 1)).startsWith(finished(w)));
});

test('no armed wake and no spawner: a turn a plugin prompted keeps nothing to report', async () => {
  const { w, wInst } = await spawnerless();
  await driveTurn(instances, w, () => pluginPrompt(w, 'nobody is watching'));
  assert.deepEqual(instances.pendingOutsidePrompts(wInst.id), {});
});

test('a page\'s message joined with the conductor\'s send is told to the conductor under the user\'s notice', async () => {
  const { c, w, wInst } = await conducted();
  await openFlaggedTurn(w, c);
  await callTool('send_prompt', { sessionId: w, text: 'conductor parked steer' }, { caller: c });
  await pagePrompt(w, 'the review is in');
  blockStop(wInst);
  const summary = summaryOf(await waitFor(() => completions(c, w).find(ev => ev.text.includes('the review is in'))));
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(!summary.includes(PLUGIN_NOTICE), summary);
});

// The resume text of a section lead with both extra clauses is longer than one quote may be.
test('after a usage limit the notice quotes what each plugin wrote, not cc\'s resume text', async () => {
  const { c, w, wInst } = await conducted();
  wInst._overageDroppedCallbacks = true;
  wInst._overageUnarmedWorkers = true;
  await throughOverage(wInst, async () => {
    await pluginPrompt(w, 'queued mail', 'code-inbox');
    await pagePrompt(w, 'queued review', 'code-review');
  });
  const summary = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(echoesOf(w).at(-1).text.indexOf('queued mail') > HUMAN_PROMPT_QUOTE_MAX_CHARS, 'premise: a quote of the whole would cut the message away');
  assert.ok(summary.startsWith(`${PLUGIN_NOTICE}\nFrom code-inbox:\n> queued mail\nFrom code-review:\n> queued review\n${finished(w)}`), summary);
});

test('after a usage limit a page\'s message queued beside the conductor\'s is still quoted in full', async () => {
  const { c, w, wInst } = await conducted();
  await throughOverage(wInst, async () => {
    await callTool('send_prompt', { sessionId: w, text: 'queued brief' }, { caller: c });
    await pagePrompt(w, 'queued review', 'code-review');
  });
  const summary = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes(`\n${PLUGIN_NOTICE}\nFrom code-review:\n> queued review\n${finished(w)}`), summary);
});

test('a backend\'s message joined with the conductor\'s send is not told, parked or queued', async () => {
  const { c, w, wInst } = await conducted();
  await throughOverage(wInst, async () => {
    await callTool('send_prompt', { sessionId: w, text: 'queued brief' }, { caller: c });
    await pluginPrompt(w, 'queued mail');
  });
  assert.ok(summaryOf(await nthCompletion(c, w, 0)).startsWith(finished(w)));
  await waitFor(() => instForSession(instances, c).status === 'idle' && wInst.status === 'idle');
  await openFlaggedTurn(w, c);
  await callTool('send_prompt', { sessionId: w, text: 'parked brief' }, { caller: c });
  await pluginPrompt(w, 'parked mail');
  blockStop(wInst);
  assert.ok(summaryOf(await nthCompletion(c, w, 1)).startsWith(finished(w)));
});

// The user's notice quotes the resume text, which lists every queued message; a second
// quote would stand after it.
const quotedOnce = (w) => `Their message(s), oldest first:\n${echoesOf(w).at(-1).text.split('\n').map(l => `> ${l}`).join('\n')}\n`;

test('after a usage limit the user\'s queued message is quoted once, in the resume text alone', async () => {
  const { c, w, wInst } = await conducted();
  await throughOverage(wInst, () => wsPrompt(w, 'queued human words'));
  const summary = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(quotedOnce(w).includes('queued human words'), 'premise: the resume text lists it');
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes(`${quotedOnce(w)}${finished(w)}`), summary);
});

test('after a usage limit only the page\'s message is quoted apart from the user\'s and the conductor\'s beside it', async () => {
  const { c, w, wInst } = await conducted();
  await throughOverage(wInst, async () => {
    await callTool('send_prompt', { sessionId: w, text: 'queued brief' }, { caller: c });
    await wsPrompt(w, 'queued human words');
    await pagePrompt(w, 'queued review', 'code-review');
  });
  const summary = summaryOf(await nthCompletion(c, w, 0));
  assert.ok(summary.startsWith(HUMAN_NOTICE_LEAD), summary);
  assert.ok(summary.includes(`${quotedOnce(w)}${PLUGIN_NOTICE}\nFrom code-review:\n> queued review\n${finished(w)}`), summary);
});
