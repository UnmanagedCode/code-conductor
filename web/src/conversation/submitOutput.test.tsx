// The `submit_output` call in the transcript: a card of its own, outside the
// action groups, with what was submitted on show.
import { describe, expect, it } from 'vitest';
import { within } from '@testing-library/react';
import { SUBMIT_OUTPUT_WIRE_NAME } from '@shared/toolName';
import type { UiEvent } from '@shared/uiEvent';
import { ConversationModel, type AssistantNode } from './model';
import { flush, renderModel } from './renderModel';
import { assistants, feed, serverModules, text, tool } from './testkit';

const submit = (idx: number, id: string, opts: { input?: Record<string, unknown>; result?: string; isError?: boolean } = {}) =>
  tool('m1', idx, id, SUBMIT_OUTPUT_WIRE_NAME, { input: { verdict: 'ship' }, result: 'Accepted.', ...opts });
const build = (...evs: UiEvent[]) => { const m = new ConversationModel(); feed(m, evs); return m; };
/** An assistant's children, a group as the tool ids it holds. */
const tree = (a: AssistantNode) => a.children.map((c) =>
  c.type === 'group' ? `[${c.children.map((x) => (x.type === 'tool' ? x.toolUseId : x.type)).join(' ')}]` : c.type === 'tool' ? `<${c.toolUseId}>` : c.type);
const show = async (m: ConversationModel) => { const r = renderModel(m); await flush(); return r; };

describe('a submit_output call', () => {
  // Invariant: the call stands outside the action groups, between what ran before and after it, and the prose after it is a text block.
  it('stands outside the action groups', () => {
    const m = build(...tool('m1', 0, 'a', 'Bash'), ...submit(1, 's'), ...tool('m1', 2, 'b', 'Bash'), ...text('m1', 3, 'All good.'));
    expect(tree(assistants(m)[0])).toEqual(['[a]', '<s>', '[b]', 'text']);
  });

  // Invariant: the submitted JSON and the answer are visible without opening anything.
  it('shows what was submitted without a click', async () => {
    const { root } = await show(build(...submit(0, 's')));
    const card = root.querySelector('[data-submit-output]') as HTMLElement;
    expect(within(card).getByText('Submit output')).toBeTruthy();
    const args = card.querySelector('[data-tool-args]') as HTMLDetailsElement;
    expect(args.open).toBe(true);
    expect(args.textContent).toContain('"ship"');
    expect(within(card).getByText('Accepted.')).toBeTruthy();
  });

  // Invariant: a rejected call shows its errors.
  it('shows a rejected call\'s errors', async () => {
    const { root } = await show(build(...submit(0, 's', { result: '$.verdict: expected string, got integer', isError: true })));
    const card = root.querySelector('[data-submit-output]') as HTMLElement;
    expect(card.textContent).toContain('$.verdict: expected string, got integer');
    expect(card.querySelector('[title="errored"]')).not.toBeNull();
  });

  // Invariant: the replayed transcript lays the call out as the live one did.
  it('replays as it was live', async () => {
    const S = await serverModules();
    const use = { type: 'tool_use', id: 's', name: SUBMIT_OUTPUT_WIRE_NAME, input: { verdict: 'ship' } };
    const replayed = new ConversationModel();
    for (const line of [
      { type: 'assistant', uuid: 'l1', message: { id: 'm1', role: 'assistant', content: [use] } },
      { type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's', content: 'Accepted.' }] } },
      { type: 'assistant', uuid: 'l2', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'All good.' }] } },
    ]) feed(replayed, S.replayPersistedLine(line));
    expect(tree(assistants(replayed)[0])).toEqual(['<s>', 'text']);
    const { root } = await show(replayed);
    expect((root.querySelector('[data-submit-output] [data-tool-args]') as HTMLDetailsElement).open).toBe(true);
  });
});
