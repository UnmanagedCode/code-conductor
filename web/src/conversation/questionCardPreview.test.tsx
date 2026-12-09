// Option previews on an AskUserQuestion card: an option's `preview` string is shown as preformatted text, in one
// shared pane beside the options on a wide screen or inline in its own tile on a phone. Viewing a preview never
// picks, sends or writes the card's saved input; the pick is always marked on the tile itself.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, within } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: vi.fn(async () => ({ t: 'ack', ok: true })) }));

import { setUiMode } from '@shared/viewOnly';
import { send } from '@shared/ws';
import { appStore } from '@/state/app';
import { stubMediaFeatures } from '@/test/mediaFeatures';
import { CardInputs } from './cardInputs';
import { ConversationModel, type QuestionNode } from './model';
import { flush } from './renderModel';
import { CARD, CARD_RESULT, TURN_END, opt, show, stamped, statusOf } from './questionTestkit';

const APPLE = 'APPLE preview\n  indented line\n    deeper';
const BANANA = 'BANANA preview';
const Q = (over: Record<string, unknown> = {}) => ({
  header: 'Fruit',
  question: 'Pick a fruit',
  multiSelect: false,
  options: [{ label: 'Apple', description: 'crunchy', preview: APPLE }, { label: 'Banana', preview: BANANA }, { label: 'Cherry' }],
  ...over,
});
const UNPICKED = 'Pick an option or write your own';

beforeEach(() => appStore.set({ activeId: 'inst-1' }));
afterEach(() => {
  setUiMode('full');
  vi.unstubAllGlobals();
  vi.mocked(send).mockClear();
});

const toggle = (card: HTMLElement, label: string) => card.querySelector(`[data-preview-toggle="${label}"]`) as HTMLButtonElement | null;
const toggles = (card: HTMLElement) => [...card.querySelectorAll<HTMLButtonElement>('[data-preview-toggle]')];
const pane = (card: HTMLElement) => card.querySelector('[data-preview-pane]') as HTMLElement | null;
const paneText = (card: HTMLElement) => pane(card)?.querySelector('[data-preview]')?.textContent;
const inline = (card: HTMLElement, label: string) => card.querySelector(`[data-preview-for="${label}"]`) as HTMLElement | null;
/** The single question card's node as its model holds it, independent of what the DOM last rendered. */
const nodeOf = (m: ConversationModel) => m.items.find((i) => i.type === 'question') as QuestionNode;
/** A model whose card input store has a scope, so any write to it would be readable. */
const scopedModel = () => new ConversationModel({ cardInputs: new CardInputs(() => 'sess-1') });

async function click(el: HTMLElement) {
  fireEvent.click(el);
  await flush();
}

/** Nothing was picked, sent or saved: the model's answers are all `none`, the status is unpicked, no send, no saved input. */
function expectNothingPicked(m: ConversationModel, card: HTMLElement) {
  expect(nodeOf(m).answers.every((a) => a.kind === 'none')).toBe(true);
  for (const b of card.querySelectorAll<HTMLButtonElement>('[data-option]')) expect(b.getAttribute('aria-pressed')).toBe('false');
  expect(statusOf(card)).toBe(UNPICKED);
  expect(send).not.toHaveBeenCalled();
  expect(m.cardInputs!.question('tu_q')).toBeUndefined();
}

describe('option previews (wide screen: one shared pane)', () => {
  // Invariant: a Preview control exists exactly on the options carrying a non-empty string preview; a question with no previews gets no pane and no control, and a non-string or empty preview counts as absent.
  it('renders only where a preview is present', async () => {
    const { card } = await show([CARD([Q({ options: [{ label: 'Apple', preview: APPLE }, { label: 'Banana', preview: '' }, { label: 'Cherry', preview: 42 }, { label: 'Date' }] })])]);
    expect(toggles(card()).map((b) => b.dataset.previewToggle)).toEqual(['Apple']);
    expect(within(card()).getByRole('button', { name: 'Preview: Apple' })).toBe(toggle(card(), 'Apple'));
    expect(paneText(card())).toBe(APPLE);

    const bare = await show([CARD([Q({ options: [{ label: 'Apple', preview: '' }, { label: 'Banana', preview: { x: 1 } }, { label: 'Cherry' }] })], 'tu_bare')]);
    expect(pane(bare.card())).toBeNull();
    expect(toggles(bare.card())).toEqual([]);
    expect(bare.card().querySelector('[data-preview]')).toBeNull();
  });

  // Invariant: on an open card with nothing picked, the pane shows the first option that has a preview, labelled with that option.
  it('the pane defaults to the first option with a preview', async () => {
    const { card } = await show([CARD([Q({ options: [{ label: 'Cherry' }, { label: 'Banana', preview: BANANA }, { label: 'Apple', preview: APPLE }] })])]);
    expect(paneText(card())).toBe(BANANA);
    expect(pane(card())!.getAttribute('aria-label')).toBe('Preview: Banana');
    expect(within(card()).getByRole('region', { name: 'Preview: Banana' })).toBe(pane(card()));
    expect(toggle(card(), 'Banana')!.getAttribute('aria-pressed')).toBe('true');
    expect(toggle(card(), 'Apple')!.getAttribute('aria-pressed')).toBe('false');
  });

  // Invariant: focusing an option's pick button (keyboard navigation) shows its preview and does not pick it, send, or write the saved card input.
  it('focusing an option shows its preview without picking it', async () => {
    const { m, card } = await show([CARD([Q()])], scopedModel());
    act(() => opt(card(), 'Banana').focus());
    await flush();
    expect(paneText(card())).toBe(BANANA);
    expect(pane(card())!.getAttribute('aria-label')).toBe('Preview: Banana');
    expectNothingPicked(m, card());
  });

  // Invariant: clicking an option's Preview control shows that option's preview and marks the control pressed, without picking, sending or saving.
  it('the Preview control shows the preview without picking', async () => {
    const { m, card } = await show([CARD([Q()])], scopedModel());
    await click(toggle(card(), 'Banana')!);
    expect(paneText(card())).toBe(BANANA);
    expect(toggle(card(), 'Banana')!.getAttribute('aria-pressed')).toBe('true');
    expect(toggle(card(), 'Apple')!.getAttribute('aria-pressed')).toBe('false');
    expectNothingPicked(m, card());
  });

  // Invariant: picking an option shows its preview, and the tile's own aria-pressed marks the pick (not the preview alone).
  it('a pick shows the picked option\'s preview and the tile marks the pick', async () => {
    const { card } = await show([CARD([Q()])]);
    await click(opt(card(), 'Banana'));
    expect(paneText(card())).toBe(BANANA);
    expect(opt(card(), 'Banana').getAttribute('aria-pressed')).toBe('true');
    expect(opt(card(), 'Apple').getAttribute('aria-pressed')).toBe('false');
    await click(toggle(card(), 'Apple')!);
    expect(paneText(card()), 'viewing another option leaves the pick').toBe(APPLE);
    expect(opt(card(), 'Banana').getAttribute('aria-pressed')).toBe('true');
  });

  // Invariant: focusing or picking an option that has no preview leaves the pane on the preview it was showing.
  it('an option without a preview leaves the pane where it was', async () => {
    const { card } = await show([CARD([Q()])]);
    await click(toggle(card(), 'Banana')!);
    act(() => opt(card(), 'Cherry').focus());
    await flush();
    expect(paneText(card())).toBe(BANANA);
    await click(opt(card(), 'Cherry'));
    expect(opt(card(), 'Cherry').getAttribute('aria-pressed')).toBe('true');
    expect(paneText(card())).toBe(BANANA);
  });

  // Invariant: a preview is data, not markup: its text is rendered byte-exact (whitespace included) and HTML or markdown in it creates no elements.
  it('a preview renders as preformatted text, never as markup', async () => {
    const source = '<b>raw</b> <img src=x onerror=alert(1)>\n  ## h\n    indented\n- item';
    const { card } = await show([CARD([Q({ options: [{ label: 'Apple', preview: source }] })])]);
    const pre = pane(card())!.querySelector('[data-preview]')!;
    expect(pre.tagName).toBe('PRE');
    expect(pre.textContent).toBe(source);
    expect(pre.querySelector('*')).toBeNull();
    expect(card().querySelector('b, img, h2, ul')).toBeNull();
  });

  // Invariant: on an answered (locked) card the option buttons stay disabled while Preview controls stay usable; the pane defaults to the answered option, and viewing another changes no answer.
  it('a locked card keeps its previews viewable', async () => {
    const questions = [Q()];
    const { m, card } = await show([CARD(questions), CARD_RESULT, TURN_END, stamped(questions, [{ kind: 'option', label: 'Banana' }])]);
    expect(statusOf(card())).toBe('Answered');
    expect(opt(card(), 'Apple').disabled).toBe(true);
    for (const b of toggles(card())) expect(b.disabled).toBe(false);
    expect(paneText(card())).toBe(BANANA);
    await click(toggle(card(), 'Apple')!);
    expect(paneText(card())).toBe(APPLE);
    expect(nodeOf(m).answers).toEqual([{ kind: 'option', label: 'Banana' }]);
    expect(opt(card(), 'Banana').getAttribute('aria-pressed')).toBe('true');
  });

  // Invariant: a view-only card shows Preview controls and the pane; on an answered card the pane defaults to the first option with a preview, never the picked one (view-only tiles don't mark the pick).
  it('a view-only card shows previews and never reveals the pick through the pane', async () => {
    setUiMode('view');
    const questions = [Q()];
    const { card } = await show([CARD(questions), CARD_RESULT, TURN_END, stamped(questions, [{ kind: 'option', label: 'Banana' }])]);
    expect(card().querySelector('[data-option]')).toBeNull();
    expect(toggles(card()).map((b) => b.dataset.previewToggle)).toEqual(['Apple', 'Banana']);
    expect(paneText(card())).toBe(APPLE);
    await click(toggle(card(), 'Banana')!);
    expect(paneText(card())).toBe(BANANA);
  });

  // Invariant: each question of a multi-question card keeps the option it shows across tab switches, and a question without previews shows no pane.
  it('each question keeps its own shown option', async () => {
    const Q2 = Q({ header: 'Veg', question: 'Pick a veg', options: [{ label: 'Leek', preview: 'LEEK' }, { label: 'Kale', preview: 'KALE' }] });
    const Q3 = Q({ header: 'Size', question: 'Pick a size', options: [{ label: 'S' }, { label: 'L' }] });
    const { card } = await show([CARD([Q(), Q2, Q3])]);
    const tab = (i: number) => card().querySelector(`[data-tab="${i}"]`) as HTMLButtonElement;
    await click(toggle(card(), 'Banana')!);
    await click(tab(1));
    expect(paneText(card())).toBe('LEEK');
    await click(toggle(card(), 'Kale')!);
    await click(tab(2));
    expect(pane(card())).toBeNull();
    expect(toggles(card())).toEqual([]);
    await click(tab(0));
    expect(paneText(card())).toBe(BANANA);
    await click(tab(1));
    expect(paneText(card())).toBe('KALE');
  });

  // Invariant: the "Answered" bubble mirrors the answer cc sent (labels and notes) and carries no preview text.
  it('the answer bubble shows no preview', async () => {
    const questions = [Q()];
    const { root } = await show([CARD(questions), CARD_RESULT, TURN_END, stamped(questions, [{ kind: 'option', label: 'Banana' }])]);
    const bubble = root.querySelector('[data-item="user"][data-variant="answer"]') as HTMLElement;
    expect(bubble.textContent).toContain('Banana');
    expect(bubble.textContent).not.toContain('BANANA preview');
    expect(bubble.textContent).not.toContain('APPLE preview');
    expect(bubble.querySelector('[data-preview], [data-preview-pane], [data-preview-toggle]')).toBeNull();
  });

  // Invariant: a multiSelect question renders its options' previews too (the schema allows them there).
  it('a multiSelect question renders its previews', async () => {
    const { card } = await show([CARD([Q({ multiSelect: true })])]);
    expect(toggles(card()).map((b) => b.dataset.previewToggle)).toEqual(['Apple', 'Banana']);
    expect(paneText(card())).toBe(APPLE);
    await click(toggle(card(), 'Banana')!);
    expect(paneText(card())).toBe(BANANA);
  });
});

describe('option previews (phone: inline disclosure)', () => {
  beforeEach(() => { stubMediaFeatures({ width: 400 }); });

  // Invariant: below the wide breakpoint there is no shared pane; a Preview control is a disclosure that opens that option's preview inside its own tile, one at a time, and a second press closes it, all without picking, sending or saving.
  it('Preview opens the option\'s preview inside its tile, one at a time', async () => {
    const { m, card } = await show([CARD([Q()])], scopedModel());
    expect(pane(card())).toBeNull();
    expect(card().querySelector('[data-preview]')).toBeNull();
    for (const b of toggles(card())) {
      expect(b.getAttribute('aria-expanded')).toBe('false');
      expect(b.hasAttribute('aria-pressed')).toBe(false);
    }

    await click(toggle(card(), 'Apple')!);
    const apple = inline(card(), 'Apple')!;
    expect(toggle(card(), 'Apple')!.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle(card(), 'Apple')!.getAttribute('aria-controls')!)).toBe(apple);
    expect(apple.querySelector('[data-preview]')!.textContent).toBe(APPLE);
    expect(opt(card(), 'Apple').parentElement!.contains(apple), 'the region is inside the option\'s tile').toBe(true);
    expect(apple.getAttribute('aria-label')).toBe('Preview: Apple');

    await click(toggle(card(), 'Banana')!);
    expect(inline(card(), 'Apple')).toBeNull();
    expect(toggle(card(), 'Apple')!.getAttribute('aria-expanded')).toBe('false');
    expect(inline(card(), 'Banana')!.querySelector('[data-preview]')!.textContent).toBe(BANANA);

    await click(toggle(card(), 'Banana')!);
    expect(inline(card(), 'Banana')).toBeNull();
    expect(card().querySelectorAll('[data-preview]')).toHaveLength(0);
    expectNothingPicked(m, card());
  });

  // Invariant: on a phone neither focus nor a pick opens a preview; a pick changes only the selection.
  it('focus and pick open nothing on a phone', async () => {
    const { card } = await show([CARD([Q()])]);
    act(() => opt(card(), 'Apple').focus());
    await flush();
    expect(card().querySelector('[data-preview]')).toBeNull();
    await click(opt(card(), 'Banana'));
    expect(opt(card(), 'Banana').getAttribute('aria-pressed')).toBe('true');
    expect(card().querySelector('[data-preview]')).toBeNull();
    expect(toggle(card(), 'Banana')!.getAttribute('aria-expanded')).toBe('false');
  });
});
