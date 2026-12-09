// Links in an AskUserQuestion card: the question text and option descriptions render through the transcript's
// Markdown (its link policy), a description sits beside its option button rather than inside it, and a link click
// never picks or sends. The label stays plain text: it is the button's name and the answer's exact identity.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, within } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: vi.fn(async () => ({ t: 'ack', ok: true })) }));

import { setUiMode } from '@shared/viewOnly';
import { formatUserQuestionAnswers } from '@shared/userQuestionAnswers';
import { send } from '@shared/ws';
import { appStore } from '@/state/app';
import { routeStore, syncRoute } from '@/state/route';
import { clickLink } from '@/test/linkClick';
import type { ConversationModel, QuestionNode } from './model';
import { flush } from './renderModel';
import { CARD, CARD_RESULT, TURN_END, opt, sendBtn, show, stamped, statusOf } from './questionTestkit';

const EXT = 'https://example.com/d';
const Q = (over: Partial<{ question: string; options: { label: string; description?: string }[] }> = {}) => ({
  header: 'Fruit',
  question: 'Pick a fruit',
  multiSelect: false,
  options: [{ label: 'Apple', description: `Crunchy, see [the guide](${EXT})` }, { label: 'Banana', description: 'soft' }],
  ...over,
});
const UNPICKED = 'Pick an option or write your own';

beforeEach(() => {
  history.replaceState(null, '', '/#session=sess-1');
  syncRoute();
  appStore.set({ activeId: 'inst-1' });
});
afterEach(() => {
  setUiMode('full');
  vi.mocked(send).mockClear();
});

/** The single question card's answers as its model holds them, independent of what the DOM last rendered. */
const answersOf = (m: ConversationModel) => (m.items.find((i) => i.type === 'question') as QuestionNode).answers;
const link = (scope: HTMLElement, name: string) => within(scope).getByRole('link', { name }) as HTMLAnchorElement;

describe('links in the question card', () => {
  // Invariant: the question text goes through the transcript renderer, so an external link is a new-tab anchor.
  it('the question text renders its links', async () => {
    const { card } = await show([CARD([Q({ question: 'See [docs](https://example.com/q)' })])]);
    const a = link(card(), 'docs');
    expect(a.getAttribute('href')).toBe('https://example.com/q');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
  });

  // Invariant: a description link is a sibling of its option button, never nested in it, and the button names the description through aria-describedby.
  it('a description link sits beside the option button, which it describes', async () => {
    const { card } = await show([CARD([Q()])]);
    const a = link(card(), 'the guide');
    expect(a.getAttribute('href')).toBe(EXT);
    expect(a.closest('button')).toBeNull();
    const ids = opt(card(), 'Apple').getAttribute('aria-describedby');
    expect(ids, 'the option names its description').toBeTruthy();
    expect(document.getElementById(ids!)?.contains(a)).toBe(true);
  });

  // Invariant: clicking a description link opens it (default not prevented) and neither picks the option nor sends.
  it('a link click never picks or sends', async () => {
    const { card } = await show([CARD([Q()])]);
    expect(clickLink(link(card(), 'the guide'))).toBe(false);
    await flush();
    expect(opt(card(), 'Apple').getAttribute('aria-pressed')).toBe('false');
    expect(statusOf(card())).toBe(UNPICKED);
    expect(send).not.toHaveBeenCalled();
  });

  // Invariant: the cc view-link policy is live inside the card: a cc link becomes a same-tab hash anchor whose click opens the view in the app, and that click records no answer in the card's model (read from the model, since the card does not re-render once the view opens).
  it('a cc link in a description opens its view in the app', async () => {
    const { m, card } = await show([CARD([Q({ options: [{ label: 'Apple', description: 'Change it in [Settings](http://cc.internal/#settings)' }] })])]);
    const a = link(card(), 'Settings');
    expect(a.getAttribute('href')).toBe('#settings');
    expect(a.hasAttribute('target')).toBe(false);
    expect(clickLink(a)).toBe(true);
    expect(routeStore.get().route).toMatchObject({ view: 'settings' });
    expect(answersOf(m), 'the cc link click picked nothing').toEqual([{ kind: 'none' }]);
  });

  // Invariant: picking still works on an option whose description has a link, the button's name is exactly the label, and Send carries the label as the answer.
  it('selection still works and the label is the answer identity', async () => {
    const questions = [Q()];
    const { card } = await show([CARD(questions)]);
    expect(within(card()).getByRole('button', { name: 'Apple' })).toBe(opt(card(), 'Apple'));
    fireEvent.click(opt(card(), 'Apple'));
    await flush();
    expect(opt(card(), 'Apple').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(sendBtn(card()));
    await flush();
    expect(send).toHaveBeenCalledWith('prompt', { id: 'inst-1', text: formatUserQuestionAnswers(questions, [{ kind: 'option', label: 'Apple' }]) }, { ack: true });
  });

  // Invariant: a label is never rendered as markdown: the button holds its raw text with no anchor or code, and the sent answer carries it byte-exact.
  it('a label is plain text, shown and sent raw', async () => {
    const label = '[x](https://e.com) `a`';
    const questions = [Q({ options: [{ label }, { label: 'Banana' }] })];
    const { card } = await show([CARD(questions)]);
    const button = [...card().querySelectorAll<HTMLButtonElement>('[data-option]')].find((b) => b.dataset.option === label)!;
    expect(button.querySelector('a, code')).toBeNull();
    expect(button.textContent).toBe(label);
    fireEvent.click(button);
    await flush();
    fireEvent.click(sendBtn(card()));
    await flush();
    expect(send).toHaveBeenCalledWith('prompt', { id: 'inst-1', text: formatUserQuestionAnswers(questions, [{ kind: 'option', label }]) }, { ack: true });
  });

  // Invariant: on an answered (locked) card a description link is still a live anchor, and clicking it changes no pick.
  it('links stay live on a locked card', async () => {
    const questions = [Q()];
    const { card } = await show([CARD(questions), CARD_RESULT, TURN_END, stamped(questions, [{ kind: 'option', label: 'Banana' }])]);
    expect(statusOf(card())).toBe('Answered');
    expect(opt(card(), 'Apple').disabled).toBe(true);
    expect(clickLink(link(card(), 'the guide'))).toBe(false);
    await flush();
    expect(opt(card(), 'Apple').getAttribute('aria-pressed')).toBe('false');
    expect(opt(card(), 'Banana').getAttribute('aria-pressed')).toBe('true');
  });

  // Invariant: a view-only card renders its question and description links as anchors and has no option buttons.
  it('links stay live on a view-only card', async () => {
    setUiMode('view');
    const { card } = await show([CARD([Q({ question: 'See [docs](https://example.com/q)' })])]);
    expect(link(card(), 'docs').getAttribute('href')).toBe('https://example.com/q');
    expect(link(card(), 'the guide').getAttribute('href')).toBe(EXT);
    expect(card().querySelector('[data-option]')).toBeNull();
  });

  // Invariant: the answered bubble renders its question text through the same renderer, so the question's link is an anchor there too.
  it('the answer bubble renders the question text\'s links', async () => {
    const questions = [Q({ question: 'See [docs](https://example.com/q)' })];
    const { root } = await show([stamped(questions, [{ kind: 'option', label: 'Apple' }])]);
    const bubble = root.querySelector('[data-item="user"][data-variant="answer"]') as HTMLElement;
    expect(link(bubble, 'docs').getAttribute('href')).toBe('https://example.com/q');
  });

  // Invariant: model-authored text stays data: raw HTML is not rendered as elements and a javascript: link is never an anchor.
  it('raw HTML and unsafe links in a description stay text', async () => {
    const { card } = await show([CARD([Q({ options: [{ label: 'Apple', description: '<img src=x onerror=alert(1)> [bad](javascript:alert(1))' }] })])]);
    const el = card();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
