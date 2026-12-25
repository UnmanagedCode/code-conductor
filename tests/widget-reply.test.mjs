// A chat widget's reply end to end on a real in-process server with the fake
// CLI: the `prompt` frame's `widgetReply` field, to the CLI's stdin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, waitFor, userStdinLines } from './helpers.mjs';
import { MID_TURN_NOTE } from '../src/instances.ts';
import { composeChipMessage } from '../shared/contextChip.ts';
import { formatWidgetReplyBlock } from '../shared/widget.ts';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-basic.json');

const textsOf = (o) => (typeof o.message.content === 'string' ? [o.message.content]
  : o.message.content.filter(b => b.type === 'text').map(b => b.text))
  .filter(t => t !== MID_TURN_NOTE);

// One server, one idle session, one socket; `prompt` sends a frame and resolves with its ack.
async function withSession(run) {
  const ctx = await bootServer({ scenarioPath: SCENARIO });
  const prevTranscript = process.env.FAKE_CLAUDE_TRANSCRIPT;
  let ws = null;
  try {
    const transcript = path.join(ctx.tmpHome, 'stdin.log');
    process.env.FAKE_CLAUDE_TRANSCRIPT = transcript;
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'widget' });
    const r = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'widget', mode: 'bypassPermissions' });
    if (!r.body?.id) throw new Error('spawn failed: ' + JSON.stringify(r));
    const inst = ctx.instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle');
    const messages = [];
    ws = new WebSocket(ctx.wsUrl);
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    let n = 0;
    const prompt = async (fields) => {
      const reqId = `r${++n}`;
      ws.send(JSON.stringify({ t: 'prompt', id: inst.id, reqId, ...fields }));
      return waitFor(() => messages.find(m => m.t === 'ack' && m.reqId === reqId));
    };
    const stdin = async () => (await userStdinLines(transcript).catch(() => [])).map(textsOf);
    await run({ inst, prompt, stdin });
  } finally {
    if (ws) await new Promise(r => { ws.once('close', r); ws.close(); });
    if (prevTranscript === undefined) delete process.env.FAKE_CLAUDE_TRANSCRIPT; else process.env.FAKE_CLAUDE_TRANSCRIPT = prevTranscript;
    await ctx.close();
  }
}

// Invariant: a reply reaches the CLI as ONE message, its text as sent and a record naming the call it answers beside it, sent by the human through the composer's own path.
test('a prompt frame with widgetReply writes one stdin message with its record, authored human', async () => {
  await withSession(async ({ inst, prompt, stdin }) => {
    const sent = [];
    const send = inst.promptOrQueueSteer.bind(inst);
    inst.promptOrQueueSteer = (text, atts, opts) => { sent.push(opts); return send(text, atts, opts); };
    const ack = await prompt({ text: 'yes', widgetReply: 'toolu_01-A' });
    assert.equal(ack.ok, true, ack.error);
    await waitFor(async () => (await stdin()).length >= 1);
    assert.deepEqual(await stdin(), [['yes', formatWidgetReplyBlock([{ toolUseId: 'toolu_01-A', text: 'yes' }])]]);
    assert.deepEqual(sent, [{ author: 'human', widgetReplies: [{ toolUseId: 'toolu_01-A', text: 'yes' }] }]);
  });
});

// Invariant: a widget's reply leaves the pending context chip alone, for the user's own next send to take.
test('a reply does not take the pending chip; the next composer send does', async () => {
  await withSession(async ({ inst, prompt, stdin }) => {
    const chip = inst.contextChip.set('sel', 'x');
    assert.equal((await prompt({ text: 'yes', widgetReply: 'toolu_1' })).ok, true);
    assert.equal(inst.contextChip.get()?.rev, chip.rev, 'still pending');
    assert.equal((await prompt({ text: 'about this', chip: chip.rev })).ok, true);
    assert.equal(inst.contextChip.get(), null);
    await waitFor(async () => (await stdin()).length >= 2);
    assert.deepEqual(await stdin(), [
      ['yes', formatWidgetReplyBlock([{ toolUseId: 'toolu_1', text: 'yes' }])],
      [composeChipMessage({ title: 'sel', data: 'x' }, 'about this')],
    ]);
  });
});

// Invariant: a frame that is no valid reply is refused whole: acked false, nothing written, a pending chip kept.
test('a malformed id, empty text or a chip beside the reply is refused and nothing is written', async () => {
  await withSession(async ({ inst, prompt, stdin }) => {
    const chip = inst.contextChip.set('sel', 'x');
    for (const fields of [
      { text: 'yes', widgetReply: '' },
      { text: 'yes', widgetReply: 'a]]b' },
      { text: 'yes', widgetReply: 'x'.repeat(129) },
      { text: 'yes', widgetReply: 7 },
      { text: 'yes', widgetReply: null },
      { text: ' \n', widgetReply: 'toolu_1' },
      { widgetReply: 'toolu_1' },
      { text: 'yes', widgetReply: 'toolu_1', chip: chip.rev },
    ]) {
      const ack = await prompt(fields);
      assert.equal(ack.ok, false, JSON.stringify(fields));
    }
    assert.equal(inst.contextChip.get()?.rev, chip.rev, 'the chip was not consumed');
    // A message sent after the refusals is the first and only one the CLI gets.
    assert.equal((await prompt({ text: 'after' })).ok, true);
    await waitFor(async () => (await stdin()).length >= 1);
    assert.deepEqual(await stdin(), [['after']]);
  });
});
