import { beforeAll, describe, expect, it } from 'vitest';
import { ConversationModel, type CompactionNode, type GroupNode, type ResultNode, type SystemNode, type ThinkingNode, type ToolNode, type UserNode } from './model';
import { assistants, feed, groupsOf, groupText, replayLines, serverModules, shape, text, thinking, tool, toolResult, turnEnd, users } from './testkit';

const twoRunFeed = () => [
  ...thinking('m1', 0),
  ...tool('m1', 1, 'tu1', 'Bash'),
  ...tool('m1', 2, 'tu2', 'Read'),
  ...text('m1', 3, 'prose one'),
  ...tool('m1', 4, 'tu3', 'Edit'),
  ...tool('m1', 5, 'tu4', 'Grep'),
  ...text('m1', 6, 'prose two'),
];

const onlyGroup = (m: ConversationModel) => groupsOf(assistants(m)[0])[0];

describe('action groups', () => {
  it('each contiguous machinery run becomes exactly one group, prose stays outside', () => {
    const m = new ConversationModel();
    feed(m, twoRunFeed());
    expect(assistants(m)).toHaveLength(1);
    const wrap = assistants(m)[0];
    expect(wrap.children.map((c) => c.type)).toEqual(['group', 'text', 'group', 'text']);
    const [g1, g2] = groupsOf(wrap);
    expect(g1.children).toHaveLength(3);
    expect(g2.children).toHaveLength(2);
    expect(wrap.children.filter((c) => c.type === 'text').map((t: any) => t.buffer)).toEqual(['prose one', 'prose two']);
  });

  it('grouping wraps blocks without changing them: results attach to their tool, thinking finalizes', () => {
    const m = new ConversationModel();
    feed(m, twoRunFeed());
    const tools = groupsOf(assistants(m)[0]).flatMap((g) => g.children).filter((c): c is ToolNode => c.type === 'tool');
    expect(tools).toHaveLength(4);
    expect(tools.every((t) => t.result?.type === 'result' && t.status === 'done')).toBe(true);
    const th = groupsOf(assistants(m)[0])[0].children[0];
    expect(th).toMatchObject({ type: 'thinking', finalized: true, buffer: 'pondering' });
  });

  it('a run still accumulating is open; prose ends it and folds the same group', () => {
    const m = new ConversationModel();
    feed(m, [...thinking('m1', 0), ...tool('m1', 1, 'tu1', 'Bash')]);
    const g = onlyGroup(m);
    expect(g.open).toBe(true);
    feed(m, text('m1', 2, 'the prose'));
    expect(onlyGroup(m)).toBe(g);
    expect(g.open).toBe(false);
    expect(assistants(m)[0].children[1].type).toBe('text');
  });

  it("a user toggle is the user's choice: auto-collapse leaves it, appends never reopen it", () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    const g = onlyGroup(m);
    m.setGroupOpen(g, false);
    feed(m, [...tool('m1', 1, 'tu2', 'Read'), ...thinking('m1', 2)]);
    expect(g.open).toBe(false);
    expect(g.children).toHaveLength(3);
    m.setGroupOpen(g, true);
    feed(m, text('m1', 3, 'prose that would normally fold it'));
    expect(g.open).toBe(true);
    expect(g.userToggled).toBe(true);
  });

  const closers: [string, object][] = [
    ['user_echo', { kind: 'user_echo', text: 'next' }],
    ['turn_end', { kind: 'turn_end', durationMs: 1 }],
    ['plan_request', { kind: 'plan_request', toolUseId: 'p1', plan: 'x', planPath: null }],
    ['user_question', { kind: 'user_question', toolUseId: 'q1', questions: [] }],
    ['history_gap', { kind: 'history_gap' }],
    ['segment_seam', { kind: 'segment_seam', segmentId: 's2' }],
    ['history_replayed', { kind: 'system', subtype: 'history_replayed', data: { count: 2 } }],
    ['soft_interrupted', { kind: 'system', subtype: 'soft_interrupted', data: { text: 'user interrupt' } }],
    ['exit', { kind: 'system', subtype: 'exit', data: { code: 1 } }],
    ['compaction status', { kind: 'system', subtype: 'status', data: { status: 'compacting' } }],
  ];
  for (const [name, closer] of closers) {
    it(`${name} folds a trailing machinery run`, () => {
      const m = new ConversationModel();
      feed(m, [...tool('m1', 0, 'tu1', 'Bash'), ...tool('m1', 1, 'tu2', 'Read')]);
      const g = onlyGroup(m);
      expect(g.open).toBe(true);
      m.apply(closer as any);
      expect(g.open).toBe(false);
    });
    // Invariant: every run-ender leaves a run the reader has a card open in.
    it(`${name} leaves a run with an open card open`, () => {
      const m = new ConversationModel();
      feed(m, [...tool('m1', 0, 'tu1', 'Bash'), ...tool('m1', 1, 'tu2', 'Read')]);
      const g = onlyGroup(m);
      const card = g.children[0] as ToolNode;
      m.setReader(card, { open: true });
      expect(card.reader.open, 'control: the card is open').toBe(true);
      expect(g.open, 'control: the run is open while it collects').toBe(true);
      m.apply(closer as any);
      expect(g.open).toBe(true);
    });
    it(`${name} folds a group on the reused floating wrap`, () => {
      const m = new ConversationModel();
      feed(m, [
        toolResult({ toolUseId: 'orphan1', content: 'a' }),
        ...text('m1', 0, 'prose'),
        toolResult({ toolUseId: 'orphan2', content: 'b' }),
      ]);
      const stranded = groupsOf(assistants(m)[0])[1];
      expect(stranded.open).toBe(true);
      m.apply(closer as any);
      expect(stranded.open).toBe(false);
    });
  }

  it('a system note the turn survives does not collapse the group', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    m.apply({ kind: 'system', subtype: 'playbook_warn', data: { tool: 'x' } });
    m.apply({ kind: 'system', subtype: 'task_notification', data: { notified: true, status: 'completed' } });
    expect(onlyGroup(m).open).toBe(true);
    feed(m, [toolResult({ toolUseId: 'tu1', content: 'ok' })]);
    expect((onlyGroup(m).children[0] as ToolNode).status).toBe('done');
  });

  it('the header tallies count, first-appearance names and errors', () => {
    const a = new ConversationModel();
    feed(a, [
      ...tool('m1', 0, 't1', 'Bash'), ...tool('m1', 1, 't2', 'Read'), ...tool('m1', 2, 't3', 'Bash'),
      ...thinking('m1', 3), ...tool('m1', 4, 't4', 'Read'), ...tool('m1', 5, 't5', 'Bash'),
    ]);
    expect(groupText(onlyGroup(a))).toBe('6 actions · Bash ×3, Read ×2, thinking');

    const b = new ConversationModel();
    feed(b, ['A', 'B', 'C', 'D', 'E', 'F'].flatMap((n, i) => tool('m1', i, `t${i}`, n)));
    expect(groupText(onlyGroup(b))).toBe('6 actions · A, B, C, D, +2 more');

    const c = new ConversationModel();
    feed(c, [...tool('m1', 0, 't1', 'Bash', { isError: true }), ...tool('m1', 1, 't2', 'Read')]);
    expect(groupText(onlyGroup(c))).toBe('2 actions · Bash, Read · 1 error');
  });

  it('labels keep first-appearance order even when a later one out-counts them', () => {
    const m = new ConversationModel();
    feed(m, [...tool('m1', 0, 't1', 'Bash'), ...tool('m1', 1, 't2', 'Read'), ...tool('m1', 2, 't3', 'Read'), ...tool('m1', 3, 't4', 'Read')]);
    expect(groupText(onlyGroup(m))).toBe('4 actions · Bash, Read ×3');
  });

  it('the header updates per block and never reorders itself', () => {
    const m = new ConversationModel();
    m.apply({ kind: 'tool_use_start', msgId: 'm1', blockIdx: 0, toolUseId: 't1', name: 'Bash' });
    const g = onlyGroup(m);
    expect(groupText(g)).toBe('1 action · Bash');
    m.apply({ kind: 'tool_use_start', msgId: 'm1', blockIdx: 1, toolUseId: 't2', name: 'Bash' });
    expect(groupText(g)).toBe('2 actions · Bash ×2');
    m.apply({ kind: 'tool_use_start', msgId: 'm1', blockIdx: 2, toolUseId: 't3', name: 'Read' });
    expect(groupText(g)).toBe('3 actions · Bash ×2, Read');
  });

  it('the header follows a tool renamed by its finalizing tool_use', () => {
    const m = new ConversationModel();
    m.apply({ kind: 'tool_use_start', msgId: 'm1', blockIdx: 0, toolUseId: 'tu1', name: 'Bash' });
    expect(groupText(onlyGroup(m))).toBe('1 action · Bash');
    m.apply({ kind: 'tool_use', msgId: 'm1', blockIdx: 0, toolUseId: 'tu1', name: 'BashOutput', input: {} });
    expect(groupText(onlyGroup(m))).toBe('1 action · BashOutput');
  });

  it('an MCP tool is tallied by its chip and label, not the raw name', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 't1', 'mcp__code-conductor__spawn_instance'));
    expect(groupText(onlyGroup(m))).toBe('1 action · cc: Spawn instance');
  });

  it('an Agent block keeps its sub-conversation, which groups its own run', () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'agent1', 'Agent', { result: null, input: { description: 'd' } }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'agent1', message: { content: [
        { type: 'thinking', thinking: 'nested pondering' },
        { type: 'tool_use', id: 'sub-t1', name: 'Read', input: {} },
      ] } },
    ]);
    const outer = onlyGroup(m);
    expect(groupText(outer)).toBe('1 action · Agent');
    const agent = outer.children[0] as ToolNode;
    const nested = groupsOf(assistants(agent.sub!)[0])[0];
    expect(groupText(nested)).toBe('2 actions · thinking, Read');
    expect((nested.children[0] as any).buffer).toBe('nested pondering');
  });

  it('an errored tool inside a sub-agent does not count against the outer group', () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'agent1', 'Agent', { result: null }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'agent1', message: { content: [{ type: 'tool_use', id: 'sub-t1', name: 'Read', input: {} }] } },
      toolResult({ toolUseId: 'sub-t1', parentToolUseId: 'agent1', content: 'nope', isError: true }),
      toolResult({ toolUseId: 'agent1', content: 'done' }),
    ]);
    const outer = onlyGroup(m);
    const agent = outer.children[0] as ToolNode;
    expect(groupText(groupsOf(assistants(agent.sub!)[0])[0])).toBe('1 action · Read · 1 error');
    expect(groupText(outer)).toBe('1 action · Agent');
  });

  it("run-enders fold a sub-agent's groups too, two levels down", () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'a1', 'Agent', { result: null }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'a1', message: { content: [{ type: 'tool_use', id: 'a2', name: 'Agent', input: {} }] } },
      { kind: 'assistant_message', msgId: 's2', blockIdx: 0, parentToolUseId: 'a2', message: { content: [{ type: 'tool_use', id: 'deep', name: 'Read', input: {} }] } },
    ]);
    const a1 = onlyGroup(m).children[0] as ToolNode;
    const a2 = groupsOf(assistants(a1.sub!)[0])[0].children[0] as ToolNode;
    const deep = groupsOf(assistants(a2.sub!)[0])[0];
    expect(deep.open).toBe(true);
    m.apply(turnEnd());
    expect(deep.open).toBe(false);
  });

  it('an errored orphan tool_result counts toward the error clause', () => {
    const m = new ConversationModel();
    feed(m, [...tool('m1', 0, 't1', 'Bash'), toolResult({ toolUseId: 'nope', content: 'x', isError: true })]);
    expect(groupText(onlyGroup(m))).toBe('2 actions · Bash, tool_result · 1 error');
  });

  it('a tool_result or bare thinking_delta with no head still joins the group', () => {
    const m = new ConversationModel();
    feed(m, [
      toolResult({ toolUseId: 'nohead', content: 'x' }),
      { kind: 'thinking_delta', msgId: 'm1', blockIdx: 0, text: 'cut off mid-block' },
    ]);
    const wrap = assistants(m)[0];
    expect(wrap.children.map((c) => c.type)).toEqual(['group']);
    expect((wrap.children[0] as GroupNode).children.map((c) => c.type)).toEqual(['result', 'thinking']);
  });

  it('a group that left the wrap is replaced, not appended into', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    const wrap = assistants(m)[0];
    const detached = wrap.children[0] as GroupNode;
    wrap.children = [];
    feed(m, tool('m1', 1, 'tu2', 'Read'));
    const fresh = wrap.children[0] as GroupNode;
    expect(fresh).not.toBe(detached);
    expect(fresh.children).toHaveLength(1);
    expect(detached.children).toHaveLength(1);
  });

  describe('yielded results (an interactive tool handed to the user)', () => {
    it('adds no error clause and reads "handed to user"', () => {
      const m = new ConversationModel();
      feed(m, tool('m1', 0, 't1', 'AskUserQuestion', { isError: true, yielded: true }));
      expect(groupText(onlyGroup(m))).toBe('1 action · AskUserQuestion');
      expect((onlyGroup(m).children[0] as ToolNode).status).toBe('handed to user');
    });
    it('the same errored result without the flag still counts', () => {
      const m = new ConversationModel();
      feed(m, tool('m1', 0, 't1', 'AskUserQuestion', { isError: true }));
      expect(groupText(onlyGroup(m))).toBe('1 action · AskUserQuestion · 1 error');
    });
    it('a yielded orphan result is not counted as an error; a real one beside it is', () => {
      const m = new ConversationModel();
      feed(m, [
        toolResult({ toolUseId: 'o1', content: 'x', isError: true, yielded: true }),
        ...tool('m1', 0, 't2', 'Bash', { isError: true }),
      ]);
      expect(groupText(onlyGroup(m))).toBe('2 actions · tool_result, Bash · 1 error');
    });
  });
});

describe('a run that ends while the reader has a row open', () => {
  const prose = () => text('m1', 3, 'the prose');

  function threeRows() {
    const m = new ConversationModel();
    feed(m, [
      ...thinking('m1', 0),
      ...tool('m1', 1, 'tu1', 'Bash'),
      toolResult({ toolUseId: 'orphan', content: 'x'.repeat(601) }),
    ]);
    const g = onlyGroup(m);
    const [think, card, loose] = g.children;
    expect([think.type, card.type, loose.type], 'fixture check: the three rows').toEqual(['thinking', 'tool', 'result']);
    expect((loose as ResultNode).reader.open, 'fixture check: a long loose result starts closed').toBe(false);
    return { m, g, think: think as ThinkingNode, card: card as ToolNode, loose: loose as ResultNode };
  }

  // Invariant: an expanded row of any kind in the run keeps it open when the run ends.
  for (const [name, pick] of [
    ['a tool card', (r: ReturnType<typeof threeRows>) => r.card],
    ['a thinking block', (r: ReturnType<typeof threeRows>) => r.think],
    ['a long loose result', (r: ReturnType<typeof threeRows>) => r.loose],
  ] as const) {
    it(`${name} the reader opened keeps the run open`, () => {
      const r = threeRows();
      const row = pick(r);
      r.m.setReader(row, { open: true });
      expect(row.reader.open, 'control: the row is open').toBe(true);
      expect(r.g.open, 'control: the run is open while it collects').toBe(true);
      feed(r.m, prose());
      expect(r.g.open).toBe(true);
    });
  }

  // Invariant: with no row expanded the run folds.
  it('the same run with nothing opened folds', () => {
    const r = threeRows();
    expect(r.g.open, 'control: the run is open while it collects').toBe(true);
    feed(r.m, prose());
    expect(r.g.open).toBe(false);
  });

  // Invariant: narration ends a run by the same rule.
  it('narration leaves a run with an open card open', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    const g = onlyGroup(m);
    m.setReader(g.children[0] as ToolNode, { open: true });
    expect(g.open, 'control').toBe(true);
    m.apply({ kind: 'thinking_delta', msgId: 'm1', blockIdx: 1, text: 'note', narration: true });
    expect(assistants(m)[0].children.map((c) => c.type), 'fixture check: the note ended the run').toEqual(['group', 'narration']);
    expect(g.open).toBe(true);
  });

  // Invariant: a held run folding at the next message follows the same rule.
  it('the next message after a steer held the run leaves it open', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    const g = onlyGroup(m);
    m.setReader(g.children[0] as ToolNode, { open: true });
    m.apply({ kind: 'user_echo', text: 'steer', userIndex: 1 });
    feed(m, [toolResult({ toolUseId: 'tu1', content: 'ok' })]);
    expect(g.open, 'control: held through the steer').toBe(true);
    feed(m, thinking('m2', 0));
    expect(shape(m), 'fixture check: the next message started').toEqual(['assistant', 'user', 'assistant']);
    expect(g.open).toBe(true);
  });

  // Invariant: a background task's end judges its sub-agent's groups by the same rule.
  it("a background sub-agent's task end leaves its group with an open card open", () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'A', 'Agent', { result: null }),
      { kind: 'system', subtype: 'task_started', data: { is_backgrounded: true, tool_use_id: 'A', task_id: 't1' } },
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'A', message: { content: [{ type: 'tool_use', id: 'sr1', name: 'Read', input: {} }] } },
    ]);
    m.apply(turnEnd());
    const nested = assistants((onlyGroup(m).children[0] as ToolNode).sub!).flatMap(groupsOf)[0];
    m.setReader(nested.children[0] as ToolNode, { open: true });
    expect(nested.open, 'control: the background run outlived the turn').toBe(true);
    m.apply({ kind: 'system', subtype: 'task_notification', toolUseId: 'A', data: { notified: true, task_id: 't1', status: 'completed' } });
    expect(nested.open).toBe(true);
  });

  /** A running Agent whose sub-agent has a skill prompt with a hook context, a task notification, a compaction, then thinking and a running Read. */
  function richAgent() {
    const m = new ConversationModel();
    const sub = { parentToolUseId: 'A' };
    feed(m, [
      ...tool('m1', 0, 'A', 'Agent', { result: null, input: { description: 'survey' } }),
      { kind: 'user_echo', text: 'skill body', skillLoad: { skill: 's' }, ...sub },
      { kind: 'hook_context', hookEvent: 'UserPromptSubmit', toolUseId: null, toolName: null, text: 'recall', ...sub },
      { kind: 'compaction', trigger: 'auto', preTokens: 1, postTokens: 1, durationMs: 1, ...sub },
      { kind: 'system', subtype: 'task_notification', data: { notified: true, status: 'completed', summary: 'done' }, ...sub },
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, ...sub, message: { content: [
        { type: 'thinking', thinking: 'nested pondering' },
        { type: 'tool_use', id: 'sr1', name: 'Read', input: {} },
      ] } },
    ]);
    const outer = onlyGroup(m);
    const agent = outer.children[0] as ToolNode;
    const items = agent.sub!.items;
    const prompt = items.find((i): i is UserNode => i.type === 'user')!;
    const note = items.find((i): i is SystemNode => i.type === 'system')!;
    const compaction = items.find((i): i is CompactionNode => i.type === 'compaction')!;
    const nested = assistants(agent.sub!).flatMap(groupsOf).at(-1)!;
    const [think, read] = nested.children as [ThinkingNode, ToolNode];
    expect([think.type, read.type, prompt.hookContexts.length], 'fixture check: the sub-agent rows').toEqual(['thinking', 'tool', 1]);
    return { m, outer, agent, prompt, hook: prompt.hookContexts[0], note, compaction, nested, think, read };
  }
  type Rich = ReturnType<typeof richAgent>;

  // Invariant: an expanded row inside a sub-agent's section keeps the outer run open.
  const nestedRows: [string, (r: Rich) => void, (r: Rich) => boolean][] = [
    ['a nested tool card', (r) => r.m.setReader(r.read, { open: true }), (r) => r.read.reader.open],
    ['a nested thinking block', (r) => r.m.setReader(r.think, { open: true }), (r) => r.think.reader.open],
    ['a nested group closed then opened by hand', (r) => { r.m.setGroupOpen(r.nested, false); r.m.setGroupOpen(r.nested, true); }, (r) => r.nested.open && r.nested.userToggled],
    ["a sub-agent's skill fold", (r) => r.m.setReader(r.prompt, { foldOpen: true }), (r) => r.prompt.reader.foldOpen],
    ["a sub-agent prompt's hook context", (r) => r.m.setReader(r.hook, { open: true }), (r) => r.hook.reader.open],
    ['a sub-agent task notification', (r) => r.m.setReader(r.note, { open: true }), (r) => r.note.reader.open],
    ['a sub-agent compaction summary', (r) => r.m.setReader(r.compaction, { open: true }), (r) => r.compaction.reader.open],
  ];
  for (const [name, open, isOpen] of nestedRows) {
    it(`${name} keeps the outer run open`, () => {
      const r = richAgent();
      open(r);
      expect(isOpen(r), 'control: the row is open').toBe(true);
      expect(r.outer.open, 'control: the run is open while it collects').toBe(true);
      r.m.apply(turnEnd());
      expect(r.outer.open).toBe(true);
    });
  }

  // Invariant: each group decides from its own rows.
  it('an open Agent card keeps the outer run open and not the nested one', () => {
    const r = richAgent();
    r.m.setReader(r.agent, { open: true });
    expect([r.outer.open, r.nested.open], 'control: both collecting').toEqual([true, true]);
    r.m.apply(turnEnd());
    expect(r.outer.open).toBe(true);
    expect(r.nested.open).toBe(false);
  });

  // Invariant: what is open without the reader (the sub-agent section, its collecting group) does not count.
  it('a sub-agent the reader opened nothing in lets the outer run fold', () => {
    const r = richAgent();
    expect([r.agent.reader.subOpen, r.nested.open, r.outer.open], 'control: open by default').toEqual([true, true, true]);
    r.m.apply(turnEnd());
    expect(r.outer.open).toBe(false);
  });

  // Invariant: a short loose result, open by default, does not count.
  it('an untouched short loose result lets the run fold', () => {
    const m = new ConversationModel();
    feed(m, [...tool('m1', 0, 'tu1', 'Bash'), toolResult({ toolUseId: 'orphan', content: 'short' })]);
    const g = onlyGroup(m);
    expect((g.children[1] as ResultNode).reader.open, 'control: open by default').toBe(true);
    expect(g.open, 'control').toBe(true);
    feed(m, text('m1', 1, 'the prose'));
    expect(g.open).toBe(false);
  });

  // Invariant: a row that is expanded but not on screen does not count.
  const hidden: [string, (r: Rich) => void, (r: Rich) => boolean][] = [
    ['a nested card under a closed sub-agent section', (r) => { r.m.setReader(r.read, { open: true }); r.m.setReader(r.agent, { subOpen: false }); }, (r) => r.read.reader.open && !r.agent.reader.subOpen],
    ['a nested card in a group closed by hand', (r) => { r.m.setReader(r.read, { open: true }); r.m.setGroupOpen(r.nested, false); }, (r) => r.read.reader.open && !r.nested.open],
    ['thinking opened, then redacted', (r) => { r.m.setReader(r.think, { open: true }); r.m.apply({ kind: 'thinking_redacted', msgId: 's1', blockIdx: 0, parentToolUseId: 'A' }); }, (r) => r.think.reader.open && r.think.redacted],
  ];
  for (const [name, arrange, arranged] of hidden) {
    it(`${name} lets the outer run fold`, () => {
      const r = richAgent();
      arrange(r);
      expect(arranged(r), 'control: expanded but hidden').toBe(true);
      expect(r.outer.open, 'control').toBe(true);
      r.m.apply(turnEnd());
      expect(r.outer.open).toBe(false);
    });
  }

  // Invariant: a run kept open is not marked as the reader's own toggle.
  it('a run kept open for an open row is not marked as toggled by the reader', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    const g = onlyGroup(m);
    m.setReader(g.children[0] as ToolNode, { open: true });
    m.apply(turnEnd());
    expect(g.open, 'control: kept open').toBe(true);
    expect(g.userToggled).toBe(false);
  });

  // Invariant: a nested group kept open for a row does not count once that row is closed.
  it('a nested group kept open for a row since closed lets the outer run fold', () => {
    const r = richAgent();
    r.m.setReader(r.read, { open: true });
    r.m.apply({ kind: 'compaction', trigger: 'auto', preTokens: 1, postTokens: 1, durationMs: 1, parentToolUseId: 'A' });
    expect(assistants(r.agent.sub!)[0].openGroup, 'control: the nested run has ended').toBeNull();
    r.m.setReader(r.read, { open: false });
    expect([r.nested.open, r.read.reader.open, r.outer.open], 'control: nested kept open, its row closed, outer collecting').toEqual([true, false, true]);
    r.m.apply(turnEnd());
    expect(r.outer.open).toBe(false);
  });

  // Invariant: a per-call usage line, which the reader cannot expand, does not keep a run open.
  it('a run holding a usage line and nothing expanded folds', () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'tu1', 'Bash'),
      { kind: 'call_usage', msgId: 'm1', outputTokens: 1, thinkingTokens: null, inputTokens: null, cacheReadTokens: null, cacheCreationTokens: null },
    ]);
    const g = onlyGroup(m);
    expect(g.children.map((c) => c.type), 'control: the usage line is in the run').toEqual(['tool', 'call_usage']);
    expect(g.open, 'control').toBe(true);
    m.apply(turnEnd());
    expect(g.open).toBe(false);
  });

  // Invariant: prose in a sub-agent's section, which the reader cannot expand, does not keep the outer run open.
  it('a sub-agent section holding only prose lets the outer run fold', () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'A', 'Agent', { result: null }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'A', message: { content: [{ type: 'text', text: 'sub reply' }] } },
    ]);
    const g = onlyGroup(m);
    const agent = g.children[0] as ToolNode;
    expect(assistants(agent.sub!)[0].children.map((c) => c.type), 'control: the prose is in the section').toEqual(['text']);
    expect([agent.reader.subOpen, g.open], 'control: section and run open').toEqual([true, true]);
    m.apply(turnEnd());
    expect(g.open).toBe(false);
  });

  // Invariant: the decision is made once, when the run ends.
  it('closing the row afterwards does not fold a kept-open run', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    const g = onlyGroup(m);
    const card = g.children[0] as ToolNode;
    m.setReader(card, { open: true });
    expect(g.open, 'control').toBe(true);
    feed(m, text('m1', 1, 'the prose'));
    expect(g.open, 'kept open at the prose').toBe(true);
    m.setReader(card, { open: false });
    expect(g.open, 'after the card closed').toBe(true);
    m.apply(turnEnd());
    expect(g.open, 'after the turn end').toBe(true);
    m.apply({ kind: 'user_echo', text: 'next' });
    expect(g.open, 'after a new prompt').toBe(true);
  });
});

describe('a mid-turn prompt (steer)', () => {
  const steer = { kind: 'user_echo', text: 'steer', userIndex: 1 } as const;
  const wrapGroup = (m: ConversationModel) => groupsOf(assistants(m)[0])[0];
  let S: Awaited<ReturnType<typeof serverModules>>;
  beforeAll(async () => { S = await serverModules(); });

  // Invariant: a steer never folds a run with a running call; the run folds when the model's next message
  // starts, below the prompt.
  it('leaves a run with a pending tool open, through the result, until the next message starts', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    const g = onlyGroup(m);
    m.apply(steer);
    expect(g.open).toBe(true);
    expect(assistants(m)[0].openGroup).toBe(g);
    feed(m, [toolResult({ toolUseId: 'tu1', content: 'ok' })]);
    expect(g.open).toBe(true);
    feed(m, thinking('m2', 0));
    expect(g.open).toBe(false);
    expect(shape(m)).toEqual(['assistant', 'user', 'assistant']);
    expect(groupsOf(assistants(m)[1])[0].open).toBe(true);
  });

  // Invariant: blocks of the in-flight message join the held run, as on replay.
  it('keeps one run when the steered message continues after its thinking', () => {
    const m = new ConversationModel();
    feed(m, [
      { kind: 'thinking_start', msgId: 'm1', blockIdx: 0 },
      { kind: 'thinking_delta', msgId: 'm1', blockIdx: 0, text: 'pondering' },
    ]);
    m.apply(steer);
    expect(onlyGroup(m).open).toBe(true);
    feed(m, [{ kind: 'thinking_end', msgId: 'm1', blockIdx: 0 }, ...tool('m1', 1, 'tu1', 'Read')]);
    expect(groupsOf(assistants(m)[0])).toHaveLength(1);
    expect(onlyGroup(m).children.map((c) => c.type)).toEqual(['thinking', 'tool']);
  });

  // Invariant: liveness follows the active thinking block, not `finalized` (redacted thinking never finalizes).
  it('holds a run whose active thinking is redacted', () => {
    const m = new ConversationModel();
    feed(m, [
      { kind: 'thinking_start', msgId: 'm1', blockIdx: 0 },
      { kind: 'thinking_redacted', msgId: 'm1', blockIdx: 0 } as any,
    ]);
    m.apply(steer);
    expect(onlyGroup(m).open).toBe(true);
  });

  // Invariant: the ordinary prose rule still ends a held run.
  it('folds a held run on prose in its own bubble', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    m.apply(steer);
    feed(m, [toolResult({ toolUseId: 'tu1', content: 'ok' }), ...text('m1', 1, 'prose')]);
    expect(onlyGroup(m).open).toBe(false);
  });

  // Invariant: a hold never outlives the turn or the process.
  for (const [name, ender] of [
    ['turn_end', turnEnd()],
    ['soft_interrupted', { kind: 'system', subtype: 'soft_interrupted', data: { text: 'user interrupt' } }],
    ['exit', { kind: 'system', subtype: 'exit', data: { code: 1 } }],
  ] as [string, any][]) {
    it(`${name} folds a held run`, () => {
      const m = new ConversationModel();
      feed(m, tool('m1', 0, 'tu1', 'Bash', { result: null }));
      m.apply(steer);
      expect(onlyGroup(m).open).toBe(true);
      m.apply(ender);
      expect(onlyGroup(m).open).toBe(false);
    });
  }

  // Invariant: outside a live run, the prompt folds as before; with no group at all it is just a bubble.
  it('folds a run with nothing live at once, and tolerates having no run', () => {
    const m = new ConversationModel();
    feed(m, tool('m1', 0, 'tu1', 'Bash'));
    m.apply(steer);
    expect(onlyGroup(m).open).toBe(false);
    const empty = new ConversationModel();
    feed(empty, text('m1', 0, 'hi'));
    empty.apply(steer);
    expect(shape(empty)).toEqual(['assistant', 'user']);
  });

  // Invariant: auto-fold never overrides the user's own open/close choice.
  it("never overrides the reader's choice, closed or open", () => {
    const a = new ConversationModel();
    feed(a, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    const ga = onlyGroup(a);
    a.setGroupOpen(ga, false);
    a.apply(steer);
    expect(ga.open, 'stays closed through the steer').toBe(false);
    feed(a, [toolResult({ toolUseId: 'tu1', content: 'ok' }), ...thinking('m2', 0)]);
    expect(ga.open).toBe(false);

    const b = new ConversationModel();
    feed(b, tool('m1', 0, 'tu1', 'Bash'));
    const gb = onlyGroup(b);
    b.setGroupOpen(gb, true);
    b.apply(steer);
    feed(b, thinking('m2', 0));
    expect(gb.open).toBe(true);
  });

  // Invariant: a reload renders a steered turn the same way live did.
  it('replays to the same shape as live: one folded run above the prompt, the answer below', () => {
    const live = new ConversationModel();
    feed(live, tool('m1', 0, 'tu1', 'Bash', { result: null }));
    live.apply(steer);
    feed(live, [toolResult({ toolUseId: 'tu1', content: 'ok' }), ...text('m2', 0, 'answer')]);

    const replayed = new ConversationModel();
    replayLines(replayed, S.replayPersistedLine, [
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'x' } }] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
      { type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'steer' }] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
    ]);
    for (const m of [live, replayed]) {
      expect(shape(m)).toEqual(['assistant', 'user', 'assistant']);
      expect(groupsOf(assistants(m)[0])).toHaveLength(1);
      expect(wrapGroup(m).open).toBe(false);
      expect(users(m)).toHaveLength(1);
    }
  });
  // Invariant: a tool whose input is still streaming (no tool_use yet) is live, so a steer leaves its run open.
  it('holds a run whose tool input is still streaming', () => {
    const m = new ConversationModel();
    feed(m, [{ kind: 'tool_use_start', msgId: 'm1', blockIdx: 0, toolUseId: 'tu1', name: 'Bash' }]);
    expect((onlyGroup(m).children[0] as ToolNode).status).toBe('streaming');
    m.apply(steer);
    expect(onlyGroup(m).open).toBe(true);
    feed(m, [{ kind: 'tool_use', msgId: 'm1', blockIdx: 0, toolUseId: 'tu1', name: 'Bash', input: { command: 'x' } }]);
    expect(groupsOf(assistants(m)[0])).toHaveLength(1);
  });

  // Invariant: a running sub-agent is left untouched by an outer steer even when its own run has nothing live
  // (its last tool has a result and it is between messages).
  it("leaves a running sub-agent's idle run open", () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'A', 'Agent', { result: null, input: { description: 'survey' } }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'A', message: { content: [{ type: 'tool_use', id: 'sr1', name: 'Read', input: {} }] } },
      toolResult({ toolUseId: 'sr1', content: 'ok', parentToolUseId: 'A' } as any),
    ]);
    const agent = onlyGroup(m).children[0] as ToolNode;
    const sub = assistants(agent.sub!).flatMap(groupsOf)[0];
    expect((sub.children[0] as ToolNode).status, 'fixture check: nothing live in the sub-agent').toBe('done');
    expect(agent.status).toBe('running');
    m.apply(steer);
    expect(sub.open).toBe(true);
  });

  // Invariant: a hold set only by a running sub-agent's live run (the outer wrap has no open run of its own,
  // as after a compaction folded it mid-Agent) still makes the outer model's next new message fold the sub's run.
  it("a sub-agent's held run folds when the outer model's next message starts, with no outer run open", () => {
    const m = new ConversationModel();
    feed(m, [
      ...tool('m1', 0, 'A', 'Agent', { result: null, input: { description: 'survey' } }),
      { kind: 'assistant_message', msgId: 's1', blockIdx: 0, parentToolUseId: 'A', message: { content: [{ type: 'tool_use', id: 'sr1', name: 'Read', input: {} }] } },
    ]);
    m.apply({ kind: 'compaction', trigger: 'auto', preTokens: 1, postTokens: 1, durationMs: 1 });
    feed(m, [{ kind: 'assistant_message', msgId: 's1', blockIdx: 1, parentToolUseId: 'A', message: { content: [{ type: 'tool_use', id: 'sb1', name: 'Bash', input: {} }] } }]);
    const agent = groupsOf(assistants(m)[0])[0].children[0] as ToolNode;
    expect(assistants(m)[0].openGroup, 'fixture check: the outer wrap has no open run').toBeNull();
    const live = assistants(agent.sub!).flatMap(groupsOf).at(-1)!;
    expect(live.open, 'fixture check: the sub-agent has a live run').toBe(true);
    m.apply(steer);
    expect(live.open, 'held through the steer').toBe(true);
    feed(m, text('m2', 0, 'answer'));
    expect(live.open).toBe(false);
  });
});
