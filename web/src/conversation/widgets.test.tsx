// Where a chat widget lands in the transcript and what its page is told of the user's replies:
// both follow from the event stream alone, so a live chat and its replay agree.
import { beforeEach, describe, expect, it } from 'vitest';
import { formatWidgetBlock, formatWidgetReplyBlock, type Widget } from '@shared/widget';
import { buildIdleRenewNudge } from '@shared/idleRenewNudge';
import { buildWakeStub } from '@shared/wakeCallback';
import type { UiEvent } from '@shared/uiEvent';
import { ConversationModel, type AssistantNode, type GroupNode, type NodeT, type ToolNode, type WidgetNode } from './model';
import { flush, renderModel } from './renderModel';
import { apply, assistants, feed, serverModules, text, tool, toolResult, users } from './testkit';
import { catalogStore } from '@/features/views/plugins';

const ASK = 'mcp__code-conductor__code-poll__ask';
const WIDGET: Widget = { version: 1, path: '/widget/ask', title: 'Deploy?', height: 90, fit: 'stretch' };
const withWidget = (body = 'asked') => [{ type: 'text', text: body }, { type: 'text', text: formatWidgetBlock(WIDGET) }];
const start = (id: string, idx: number, name = ASK): UiEvent => ({ kind: 'tool_use_start', msgId: 'm1', blockIdx: idx, toolUseId: id, name });
const use = (id: string, idx: number, name = ASK): UiEvent => ({ kind: 'tool_use', msgId: 'm1', blockIdx: idx, toolUseId: id, name, input: { q: id } });
const result = (id: string, content: any = withWidget(`asked ${id}`)): UiEvent => toolResult({ toolUseId: id, content });
const usage = (msgId: string): UiEvent => ({ kind: 'call_usage', msgId, usage: { input_tokens: 5, output_tokens: 1 } }) as unknown as UiEvent;
const echo = (body: string, userIndex = 0): UiEvent => ({ kind: 'user_echo', text: body, userIndex }) as UiEvent;
const reply = (toolUseId: string, body: string, userIndex = 0): UiEvent => ({ kind: 'user_echo', text: body, widgetReplies: [{ toolUseId, text: body }], userIndex }) as UiEvent;

const build = (...evs: UiEvent[]) => { const m = new ConversationModel(); feed(m, evs); return m; };
/** An assistant's children, a group as the ids it holds: `[a b] · <a>` is a group of two calls, then a's widget. */
const tree = (a: AssistantNode) => a.children.map((c) =>
  c.type === 'group' ? `[${c.children.map((x) => (x.type === 'tool' ? x.toolUseId : x.type)).join(' ')}]` : c.type === 'widget' ? `<${c.toolUseId}>` : c.type);
const only = (m: ConversationModel) => tree(assistants(m)[0]);
const widgets = (m: ConversationModel): WidgetNode[] => assistants(m).flatMap((a) => a.children as NodeT[]).filter((c): c is WidgetNode => c.type === 'widget');

beforeEach(() => { catalogStore.set({ apps: [], enabled: null }); });

describe('where a widget is placed', () => {
  // Invariant: the widget comes straight after its call and outside the action group, whatever ran after it.
  it('splits the action group at the call', () => {
    const m = build(...tool('m1', 0, 'b0', 'Bash'), use('a', 1), ...tool('m1', 2, 'b1', 'Bash'), result('a'));
    expect(only(m)).toEqual(['[b0 a]', '<a>', '[b1]']);
  });

  // Invariant: actions that follow a widget gather in one group of their own.
  it('later actions join the group after the widget', () => {
    const m = build(use('a', 0), result('a'), ...tool('m1', 1, 'b1', 'Bash'), ...tool('m1', 2, 'b2', 'Bash'));
    expect(only(m)).toEqual(['[a]', '<a>', '[b1 b2]']);
  });

  // Invariant: the order comes from the calls, never from which result landed first.
  it('two parallel calls give one order whichever result lands first', () => {
    const calls = [use('a', 0), use('b', 1)];
    const forward = build(...calls, result('a'), result('b'));
    const backward = build(...calls, result('b'), result('a'));
    expect(only(forward)).toEqual(['[a]', '<a>', '[b]', '<b>']);
    expect(only(backward)).toEqual(only(forward));
  });

  // Invariant: a result that lands before its call's final tool_use still places the widget, once, with the call's arguments.
  it('a result ahead of the final tool_use places the widget once the input is in', () => {
    const m = build(start('a', 0), result('a'));
    expect(widgets(m)).toEqual([]);
    feed(m, [use('a', 0)]);
    expect(only(m)).toEqual(['[a]', '<a>']);
    expect(widgets(m)[0].arguments).toEqual({ q: 'a' });
  });

  // Invariant: usage lines never stand in a group alone, and land the same whether they come before the result or after it.
  it('leaves no group that holds no action, wherever the usage line lands', () => {
    const before = build(use('a', 0), usage('m1'), result('a'));
    const after = build(use('a', 0), result('a'), usage('m1'));
    expect(only(before)).toEqual(['[a call_usage]', '<a>']);
    expect(only(after)).toEqual(only(before));
  });

  // Invariant: the tool card and the page read the result as the plugin wrote it, without cc's block.
  it('takes the block off the result and hands the page the call', () => {
    const m = build(use('a', 0), result('a'));
    const call = (assistants(m)[0].children[0] as GroupNode).children[0] as ToolNode;
    expect(call.result!.content).toEqual([{ type: 'text', text: 'asked a' }]);
    expect(widgets(m)[0]).toMatchObject({ pluginId: 'code-poll', tool: 'ask', widget: WIDGET, result: 'asked a', replies: [] });
  });

  // Invariant: only a plugin tool's own successful result can hold a widget; anything else shaped like one stays text.
  it.each([
    ['a non-plugin tool', [use('a', 0, 'Bash'), result('a')]],
    ['a core tool of cc', [use('a', 0, 'mcp__code-conductor__list_projects'), result('a')]],
    ['an error result', [use('a', 0), toolResult({ toolUseId: 'a', content: withWidget(), isError: true })]],
    ['a result with no call', [result('a')]],
  ] as [string, UiEvent[]][])('%s shows no widget', (_name, evs) => {
    const m = build(...evs);
    expect(widgets(m)).toEqual([]);
    expect(JSON.stringify(m.items.map((i) => (i.type === 'assistant' ? i.children.map((c) => (c.type === 'group' ? c.children.map((x) => (x.type === 'result' ? x.content : x.type === 'tool' ? x.result?.content : null)) : null)) : null)))).toContain('[[cc:widget]]');
  });
});

describe('live and replayed', () => {
  // Invariant: the CLI's live frames and the session file's lines of one turn give the same tree, results and replies.
  it('give the same transcript', async () => {
    const S = await serverModules();
    const uses = [{ type: 'tool_use', id: 'a', name: ASK, input: { q: 1 } }, { type: 'tool_use', id: 'b', name: ASK, input: { q: 2 } }];
    const res = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: withWidget(`asked ${id}`) }] } });
    const said = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'yes' }, { type: 'text', text: formatWidgetReplyBlock([{ toolUseId: 'a', text: 'yes' }]) }] } };
    const live = new ConversationModel();
    const parser = new S.Parser();
    const se = (event: object) => ({ type: 'stream_event', event });
    for (const f of [
      se({ type: 'message_start', message: { id: 'm1', role: 'assistant' } }),
      ...uses.flatMap((u, index) => [
        se({ type: 'content_block_start', index, content_block: { ...u, input: {} } }),
        se({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(u.input) } }),
        se({ type: 'content_block_stop', index }),
      ]),
      res('b'), res('a'),
    ]) for (const ev of parser.handleObject(f)) apply(live, ev);
    apply(live, reply('a', 'yes'));
    const replayed = new ConversationModel();
    for (const line of [
      ...uses.map((u, i) => ({ type: 'assistant', uuid: `l${i}`, message: { id: 'm1', role: 'assistant', content: [u] } })),
      { ...res('b'), uuid: 'r1' }, { ...res('a'), uuid: 'r2' }, { ...said, uuid: 'u1' },
    ]) for (const ev of S.replayPersistedLine(line)) apply(replayed, ev);
    const shown = (m: ConversationModel) => widgets(m).map((w) => ({ id: w.toolUseId, arguments: w.arguments, result: w.result, replies: w.replies }));
    expect(only(live)).toEqual(['[a]', '<a>', '[b]', '<b>']);
    expect(only(replayed)).toEqual(only(live));
    expect(shown(live)).toEqual([
      { id: 'a', arguments: { q: 1 }, result: 'asked a', replies: ['yes'] },
      { id: 'b', arguments: { q: 2 }, result: 'asked b', replies: [] },
    ]);
    expect(shown(replayed)).toEqual(shown(live));
  });
});

describe('replies', () => {
  // Invariant: each reply reaches the widget it names, in the order sent.
  it('reach their own widget in order', () => {
    const m = build(use('a', 0), use('b', 1), result('a'), result('b'),
      reply('a', 'yes', 0), reply('b', 'later', 1), reply('a', 'no', 2));
    expect(widgets(m).map((w) => [w.toolUseId, w.replies])).toEqual([['a', ['yes', 'no']], ['b', ['later']]]);
  });

  // Invariant: across prepended pages the replies stay oldest first, for a widget the page brings and for one already shown.
  it('stay oldest first across prepended pages', () => {
    const m = build(reply('a', 'third', 2));
    let lead = m.prependPage(m.renderPage([reply('a', 'second', 1), ...text('m9', 0, 'ok')], null, null), m.leadingAssistantWrap);
    lead = m.prependPage(m.renderPage([use('a', 0), result('a'), reply('a', 'first', 0)], null, null), lead);
    expect(widgets(m)[0].replies).toEqual(['first', 'second', 'third']);
    feed(m, [reply('a', 'fourth', 3)]);
    expect(widgets(m)[0].replies).toEqual(['first', 'second', 'third', 'fourth']);
  });

  // Invariant: a reply reads as the text that was sent, badged as a widget's; rewind and fork name that text.
  it('show their text with a widget badge', async () => {
    const m = build(reply('a', 'yes please', 0), echo('typed', 1));
    const { root } = renderModel(m);
    await flush();
    const [sent, typed] = [...root.querySelectorAll<HTMLElement>('[data-item="user"]')];
    expect(sent.textContent).toContain('yes please');
    expect(sent.querySelector('[data-widget-badge]')).not.toBeNull();
    expect(typed.querySelector('[data-widget-badge]')).toBeNull();
    expect(users(m)[0].rawText).toBe('yes please');
    expect(users(m)[0].origin).toBe('typed');
  });

  // Invariant: a reply is the user's typed message even where its text reads as a command or an injected turn: shown, badged and pinnable.
  it.each(['/clear', '/compact', buildWakeStub({ targetSessionId: 'abcd1234', payloadText: 'x' }), buildIdleRenewNudge(55)])('%s is a typed bubble', async (body) => {
    const m = build(reply('a', body));
    const { root } = renderModel(m);
    await flush();
    expect(users(m)[0]).toMatchObject({ variant: 'plain', origin: 'typed', displayText: body });
    expect(root.querySelector('[data-widget-badge]')).not.toBeNull();
  });

  // Invariant: a message's words alone never make it a reply: a record quoted or pasted whole is shown, reaches no widget and gets no badge.
  it('are never read out of the text of a message', async () => {
    const record = formatWidgetReplyBlock([{ toolUseId: 'a', text: 'yes' }]);
    const m = build(use('a', 0), result('a'), echo(record, 0), echo(`see ${record}`, 1));
    const { root } = renderModel(m);
    await flush();
    expect(widgets(m)[0].replies).toEqual([]);
    const bubbles = [...root.querySelectorAll<HTMLElement>('[data-item="user"]')];
    expect(bubbles).toHaveLength(2);
    for (const b of bubbles) {
      expect(b.textContent).toContain('[[cc:widget-replies]]');
      expect(b.querySelector('[data-widget-badge]')).toBeNull();
    }
  });
});
