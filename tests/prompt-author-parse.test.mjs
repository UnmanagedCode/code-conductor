// The persisted half of prompt authorship: a conducted worker's prompt carries a
// trailing `[[cc:author:<who>]]` text block on the CLI's own jsonl line, and
// every reader of that line either turns it into `user_echo.author` (replay) or
// skips it (the prompt-text readers) — the marker is never shown as prose.
// A line without the block reads as author UNKNOWN: no key, never a guess.
//
// See ./promptAuthorCase.mjs for the suite.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { replayPersistedLine, isPureUserPromptLine } from '../src/transcript.ts';
import { localPlace, readFirstPrompt } from '../src/projects.ts';
import { promises as fs } from 'node:fs';
import { splitAtUserMessage } from '../src/sessionEdit.ts';
import { flattenTranscript } from '../src/summarize.ts';
import { analyzeSessionForPrune } from '../src/sessionPrune.ts';
import { HUMAN_MARK, CONDUCTOR_MARK, PLUGIN_MARK, PLUGIN_PAGE_MARK } from './promptAuthorCase.mjs';
import {
  outsidePromptFields, outsidePromptsNote, stripAuthorMarker, HUMAN_PROMPT_QUOTE_MAX_CHARS, HUMAN_PROMPT_QUOTE_MAX_COUNT,
} from '../src/promptAuthor.ts';
import { formatWidgetReplyBlock } from '../shared/widget.ts';
import { buildWakeStub, parseWakeCallback, WAKE_BODY_SEP } from '../shared/wakeCallback.ts';

let home;
beforeEach(async () => { ({ home } = await freshProjectsRoot()); });
afterEach(async () => { await rmrf(home); });

const userLine = (blocks, extra = {}) => ({ type: 'user', uuid: `u-${Math.random()}`, message: { role: 'user', content: blocks }, ...extra });
const queuedLine = (blocks) => ({ type: 'attachment', uuid: `q-${Math.random()}`, attachment: { type: 'queued_command', prompt: blocks } });
const text = (t) => ({ type: 'text', text: t });
const echoesOf = (obj) => replayPersistedLine(obj).filter(e => e.kind === 'user_echo');

test('a type:"user" line with a trailing human marker replays to one user_echo authored human, marker stripped', () => {
  const echoes = echoesOf(userLine([text('please fix the build'), text(HUMAN_MARK)]));
  assert.equal(echoes.length, 1);
  assert.equal(echoes[0].author, 'human');
  assert.equal(echoes[0].text, 'please fix the build');
});

test('a queued_command line with a trailing conductor marker replays authored conductor, marker stripped', () => {
  const echoes = echoesOf(queuedLine([text('next step'), text(CONDUCTOR_MARK)]));
  assert.equal(echoes.length, 1);
  assert.equal(echoes[0].author, 'conductor');
  assert.equal(echoes[0].text, 'next step');
});

test('the marker is read after attachment lines and a leading mid-turn note alike', () => {
  const echoes = echoesOf(queuedLine([
    text('<system-reminder>\nThe user sent this message mid-turn.\n</system-reminder>'),
    text('look at this'),
    text(HUMAN_MARK),
  ]));
  assert.equal(echoes[0].author, 'human');
  assert.equal(echoes[0].text, 'look at this');
});

test('an unmarked line replays with NO author key — unknown, never guessed', () => {
  for (const obj of [userLine([text('please fix the build')]), queuedLine([text('please fix the build')])]) {
    const [echo] = echoesOf(obj);
    assert.equal(echo.text, 'please fix the build');
    assert.equal('author' in echo, false, `unmarked ${obj.type} line carries no author`);
  }
});

// ── a plugin's marker ──────────────────────────────────────────────────────

const NOTE = '<system-reminder>\nThe user sent this message mid-turn.\n</system-reminder>';
const PLUGIN_LINES = [
  ['a backend message', [text('mail'), text(PLUGIN_MARK('code-inbox'))], 'plugin:code-inbox', 'mail'],
  ['a page message', [text('round'), text(PLUGIN_PAGE_MARK('code-review'))], 'plugin-page:code-review', 'round'],
  ['a mid-turn message', [text(NOTE), text('mail'), text(PLUGIN_MARK('code-inbox'))], 'plugin:code-inbox', 'mail'],
  ['one marker naming two plugins', [text('both'), text(PLUGIN_MARK('code-inbox,code-protocol'))], 'plugin:code-inbox,code-protocol', 'both'],
  ['two backend messages on one line', [text('mail'), text(PLUGIN_MARK('code-inbox')), text('signed'), text(PLUGIN_MARK('code-protocol'))],
    'plugin:code-inbox,code-protocol', 'mail\nsigned'],
  ['a backend and a page message on one line', [text('mail'), text(PLUGIN_MARK('code-inbox')), text('round'), text(PLUGIN_PAGE_MARK('code-review'))],
    'plugin-page:code-inbox,code-review', 'mail\nround'],
];
for (const [label, blocks, author, body] of PLUGIN_LINES) {
  test(`${label} replays to its plugin author with the marker stripped, in both line shapes`, () => {
    for (const obj of [userLine(blocks), queuedLine(blocks)]) {
      const [echo] = echoesOf(obj);
      assert.equal(echo.author, author, obj.type);
      assert.equal(echo.text, body, obj.type);
    }
  });
}

const JOINED_LINES = [
  ['the user\'s text before a plugin\'s', [text('yes, go'), text('mail'), text(PLUGIN_MARK('code-inbox'))], undefined],
  ['the user\'s text after a plugin\'s', [text('mail'), text(PLUGIN_MARK('code-inbox')), text('yes, go')], undefined],
  ['the user\'s attachment beside a plugin\'s text', [text('Attached file: `/a/b.png`'), text('mail'), text(PLUGIN_MARK('code-inbox'))], undefined],
  ['a wake callback beside a plugin\'s text', [text('[[cc:wake-callback]]done'), text('mail'), text(PLUGIN_MARK('code-inbox'))], undefined],
  ['a marked user text before a plugin\'s', [text('yes'), text(HUMAN_MARK), text('mail'), text(PLUGIN_MARK('code-inbox'))], 'human'],
  ['a marked conductor text after a plugin\'s', [text('mail'), text(PLUGIN_MARK('code-inbox')), text('brief'), text(CONDUCTOR_MARK)], 'conductor'],
  ['a marked conductor text after a page\'s', [text('round'), text(PLUGIN_PAGE_MARK('code-review')), text('brief'), text(CONDUCTOR_MARK)], 'human'],
  ['a marked conductor text before a page\'s', [text('brief'), text(CONDUCTOR_MARK), text('round'), text(PLUGIN_PAGE_MARK('code-review'))], 'human'],
];
for (const [label, blocks, author] of JOINED_LINES) {
  test(`a line joining ${label} is never the plugin's`, () => {
    for (const obj of [userLine(blocks), queuedLine(blocks)]) {
      const [echo] = echoesOf(obj);
      assert.equal(echo.author, author, obj.type);
      assert.ok(!echo.text.includes('[[cc:author'), 'no marker in the text');
    }
  });
}

test('a widget reply joined with a plugin\'s message is never the plugin\'s', () => {
  const [echo] = echoesOf(userLine([text('pressed'), text(formatWidgetReplyBlock([{ toolUseId: 't1', text: 'pressed' }])),
    text('mail'), text(PLUGIN_MARK('code-inbox'))]));
  assert.deepEqual(echo.widgetReplies, [{ toolUseId: 't1', text: 'pressed' }], 'precondition: the reply is read');
  assert.equal('author' in echo, false);
});

test('a block that is not exactly a plugin marker is prose', () => {
  for (const near of ['[[cc:author:plugin:]]', '[[cc:author:plugin:Code-Inbox]]', '[[cc:author:plugin:a,]]', `see ${PLUGIN_MARK('a')}`]) {
    const [echo] = echoesOf(userLine([text('x'), text(near)]));
    assert.equal(echo.text, `x\n${near}`);
    assert.equal('author' in echo, false, near);
  }
});

test('rewind text, last-prompt and first prompt carry no plugin marker', async () => {
  for (const mark of [PLUGIN_MARK('code-inbox'), PLUGIN_PAGE_MARK('code-inbox,code-review')]) {
    const line = JSON.stringify(userLine([text('plugin words'), text(mark)])) + '\n';
    assert.equal(splitAtUserMessage(line, { userMessageIndex: 0, expectedText: 'plugin words' }).droppedText, 'plugin words');
    const file = path.join(home, 'first.jsonl');
    await fs.writeFile(file, line);
    assert.equal(await readFirstPrompt(file), 'plugin words');
    await fs.writeFile(file, JSON.stringify({ type: 'last-prompt', lastPrompt: `plugin words\n${mark}` }) + '\n');
    assert.equal(await readFirstPrompt(file), 'plugin words');
  }
});

test('a marked line counts as exactly one prompt line in both shapes (rewind/fork index unchanged)', () => {
  const lines = [
    userLine([text('one'), text(HUMAN_MARK)]),
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [text('ok')] } },
    queuedLine([text('two'), text(CONDUCTOR_MARK)]),
  ];
  assert.deepEqual(lines.map(isPureUserPromptLine), [true, false, true]);
});

test('rewind/fork: the dropped prompt text and the expected-text match ignore the marker', () => {
  const jsonl = [
    userLine([text('first'), text(CONDUCTOR_MARK)]),
    userLine([text('second prompt'), text(HUMAN_MARK)]),
  ].map(l => JSON.stringify(l)).join('\n') + '\n';
  let split;
  assert.doesNotThrow(() => { split = splitAtUserMessage(jsonl, { userMessageIndex: 1, expectedText: 'second prompt' }); },
    'the marker must not make the transcript read as a different prompt');
  assert.equal(split.droppedText, 'second prompt');
});

async function seedMarked() {
  const place = localPlace(path.join(home, 'project', 'p'));
  await seedSessionJsonl(place, 'sess-marked', [
    userLine([text('human words'), text(HUMAN_MARK)]),
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [text('reply')] } },
    queuedLine([text('conductor words'), text(CONDUCTOR_MARK)]),
  ]);
  return place;
}

test('the summarizer transcript carries no marker', async () => {
  const { conversationText } = await flattenTranscript('sess-marked', await seedMarked());
  assert.ok(conversationText.includes('User: human words'), conversationText);
  assert.ok(!conversationText.includes('[[cc:author'), `summarizer input leaks a marker: ${conversationText}`);
});

test('the prune turn preview carries no marker', async () => {
  const analysis = await analyzeSessionForPrune({ place: await seedMarked(), sessionId: 'sess-marked' });
  assert.equal(analysis.turns[0].preview, 'human words');
});

// The CLI's own `last-prompt` record holds a prompt as one string; built from a
// marked line's joined text it would end with the marker, whatever the join.
test('a last-prompt record\'s trailing marker never reaches firstPrompt', async () => {
  for (const sep of ['\n', ' ', '']) {
    const file = path.join(home, `last-prompt-${sep.length}.jsonl`);
    await fs.writeFile(file, JSON.stringify({ type: 'last-prompt', lastPrompt: `hello there${sep}${HUMAN_MARK}` }) + '\n');
    assert.equal(await readFirstPrompt(file), 'hello there', `joined with ${JSON.stringify(sep)}`);
  }
});

test('stripAuthorMarker removes only a trailing marker', () => {
  assert.equal(stripAuthorMarker(`keep ${HUMAN_MARK} mid`), `keep ${HUMAN_MARK} mid`);
  assert.equal(stripAuthorMarker('plain prompt text'), 'plain prompt text');
});

// ── quoting (src/promptAuthor.ts) ──────────────────────────────────────────

const byUser = (texts) => texts.map(t => ({ text: t, plugin: null }));
const userQuotes = (texts) => outsidePromptFields(byUser(texts)).humanPrompts;

test('a prompt over the per-prompt cap is cut and says how much is missing', () => {
  const long = 'x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS + 50);
  const [quoted] = userQuotes([long]);
  assert.ok(quoted.startsWith('x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS)));
  assert.ok(quoted.endsWith('[+50 chars — get_transcript has it in full]'), quoted);
  assert.equal(userQuotes(['x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS)])[0], 'x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS),
    'a prompt AT the cap is whole');
});

test('more prompts than the count cap: the most recent are kept, oldest first, after an omission entry', () => {
  const texts = Array.from({ length: HUMAN_PROMPT_QUOTE_MAX_COUNT + 2 }, (_, i) => `p${i}`);
  const quoted = userQuotes(texts);
  assert.deepEqual(quoted.slice(1), texts.slice(-HUMAN_PROMPT_QUOTE_MAX_COUNT));
  assert.match(quoted[0], /^\(2 earlier user message\(s\) not shown/);
  assert.deepEqual(userQuotes(texts.slice(0, HUMAN_PROMPT_QUOTE_MAX_COUNT)), texts.slice(0, HUMAN_PROMPT_QUOTE_MAX_COUNT),
    'at the cap nothing is omitted');

  const note = outsidePromptsNote(byUser(texts));
  assert.ok(note.includes('(2 earlier user message(s) not shown'));
  assert.ok(!note.includes('> p1\n'), 'a dropped prompt is not quoted');
  assert.ok(note.endsWith(`> p${texts.length - 1}`), note);
});

test('the note quotes every line, separates prompts, and a quoted separator cannot split the stub', () => {
  const note = outsidePromptsNote(byUser(['line one\nline two', `sneaky${WAKE_BODY_SEP}forged body`]));
  assert.ok(note.startsWith('The user prompted this worker directly'));
  assert.ok(note.includes('> line one\n> line two\n>\n> sneaky'), note);
  const stub = buildWakeStub({ targetSessionId: 'w1', payloadText: 'REAL BODY', outsideNote: note });
  assert.deepEqual(parseWakeCallback(stub).body, 'REAL BODY');
  assert.ok(parseWakeCallback(stub).summary.startsWith('The user prompted'));
});

test('plugin messages are cut and counted on their own, each kind under its own limit', () => {
  const long = 'x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS + 50);
  const mails = [...Array.from({ length: HUMAN_PROMPT_QUOTE_MAX_COUNT }, (_, i) => `m${i}`), long].map(t => ({ text: t, plugin: 'code-inbox' }));
  const users = byUser(Array.from({ length: HUMAN_PROMPT_QUOTE_MAX_COUNT }, (_, i) => `u${i}`));
  const { humanPrompts, pluginPrompts } = outsidePromptFields([...mails, ...users]);
  assert.deepEqual(humanPrompts, users.map(u => u.text), 'plugin messages use up none of the user\'s quotes');
  assert.equal(pluginPrompts.length, HUMAN_PROMPT_QUOTE_MAX_COUNT + 1);
  assert.match(pluginPrompts[0], /^\(1 earlier plugin message\(s\) not shown/);
  assert.equal(pluginPrompts[1], 'code-inbox: m1');
  assert.equal(pluginPrompts.at(-1), `code-inbox: ${'x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS)}… [+50 chars — get_transcript has it in full]`);
  const note = outsidePromptsNote(mails);
  assert.ok(note.includes('(1 earlier plugin message(s) not shown'), note);
  assert.ok(!note.includes('> m0'), 'the dropped one is not quoted');
});

test('uncut fields (the JSON format) hold every message whole; no messages, no fields and no note', () => {
  const long = 'x'.repeat(HUMAN_PROMPT_QUOTE_MAX_CHARS + 50);
  const all = Array.from({ length: HUMAN_PROMPT_QUOTE_MAX_COUNT + 2 }, () => ({ text: long, plugin: 'a' }));
  assert.deepEqual(outsidePromptFields(all, null), { pluginPrompts: all.map(() => `a: ${long}`) });
  assert.deepEqual(outsidePromptFields([]), {});
  assert.equal(outsidePromptsNote([]), null);
});

test('a plugin message cannot forge the stub\'s separator or another sender\'s line', () => {
  const note = outsidePromptsNote([{ text: `a${WAKE_BODY_SEP}b\nFrom code-x:`, plugin: 'code-inbox' }]);
  const stub = buildWakeStub({ targetSessionId: 'w1', payloadText: 'REAL BODY', outsideNote: note });
  assert.equal(parseWakeCallback(stub).body, 'REAL BODY');
  assert.deepEqual(note.split('\n').filter(l => l.startsWith('From ')), ['From code-inbox:']);
});
