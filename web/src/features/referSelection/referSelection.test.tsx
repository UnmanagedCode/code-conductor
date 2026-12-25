// Refer to selection as the real SessionView renders it: the button's gating, its one PUT, its dismissals, the
// touch press race and the refusal toasts. happy-dom lays nothing out, so Range rects and the wrapper's rect are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: () => {}, send: vi.fn() }));

import { TooltipProvider } from '@/components/ui/tooltip';
import { appStore } from '@/state/app';
import { conversation } from '@/app/controller';
import { setUiMode, setInstanceSessionLookup } from '@shared/viewOnly';
import { setFocus } from '@shared/focus';
import { SERVER_UNREACHABLE_MESSAGE } from '@shared/http';
import type { Instance } from '@/state/types';
import type { UiEvent } from '@shared/uiEvent';
import { held, routeFetch, type RoutedCall } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { ToastHost } from '@/ui/feedback';
import { text, tool } from '@/conversation/testkit';
import { flush } from '@/conversation/renderModel';
import { SessionView } from '@/features/session/SessionView';
import { REFER_EDGE_MARGIN_PX, REFER_GAP_PX, REFER_TOUCH_GAP_PX } from './placement';
import { TOUCH_QUERY } from '@/lib/textEntry';
import { draftStore } from '@/features/composer/drafts';
import { selectInstance } from '@/app/controller';
import { pinStore } from '@/conversation/stickyPrompt';

type R = { left: number; top: number; right: number; bottom: number };
const IN_VIEW: R[] = [{ left: 50, top: 200, right: 300, bottom: 220 }];
const OUT_OF_VIEW: R[] = [{ left: 50, top: 5000, right: 300, bottom: 5020 }];
let rects: R[] = IN_VIEW;
let wrapperRect: R = { left: 0, top: 0, right: 400, bottom: 600 };
/** The pane's clientWidth/clientHeight when a test narrows them below its rect (a classic scrollbar); null = the rect's size. */
let paneClient: { w: number; h: number } | null = null;
let pinRect: R | null = null;
/** The pane's clientLeft/clientTop (its borders); 0 unless a test sets them. */
let paneBorder = { l: 0, t: 0 };

const inst = (over: Partial<Instance> = {}): Instance => ({
  id: 'A', project: 'proj-A', status: 'idle', displayStatus: 'idle', sessionId: 'sess-A', mode: 'plan',
  model: 'claude-opus-5-5', backend: 'claude', effort: 'high', contextWindowTokens: 200_000, ...over,
});
function show(opts: { instance?: Instance; ended?: boolean } = {}) {
  const i = opts.instance ?? inst();
  appStore.set({
    connection: 'open', everDropped: false, activeId: i.id, sidebarStatus: null, projects: [], workspaces: [], conductSessions: [],
    conductorSpawns: {}, instances: opts.ended ? [] : [i], ended: opts.ended ? { ...i, ended: { source: 'session', worktreeName: null } } : null,
  });
  return render(<TooltipProvider><SessionView /><ToastHost /></TooltipProvider>);
}
async function feed(events: UiEvent[]) {
  act(() => { for (const ev of events) conversation.apply(ev); });
  await flush();
}
const pane = () => document.querySelector('[data-conversation]') as HTMLElement;
const sel = () => document.getSelection()!;
const button = () => screen.queryAllByRole('button', { name: 'Refer to selection' });
/** The text node holding `needle` under `root`. */
function textNode(root: Element, needle: string): Text {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (n.nodeValue?.includes(needle)) return n as Text;
  throw new Error(`no text node with "${needle}"`);
}
/** Selects `needle` inside the text node that holds it. */
async function selectWord(root: Element, needle: string) {
  const n = textNode(root, needle);
  const at = n.nodeValue!.indexOf(needle);
  sel().setBaseAndExtent(n, at, n, at + needle.length);
  await settle();
}
const promptEl = () => document.getElementById('composer-input') as HTMLTextAreaElement;
/** A draft typed into the composer. */
const draft = (value: string) => fireEvent.change(promptEl(), { target: { value } });
const puts = (calls: RoutedCall[]) => calls.filter((c) => c.method === 'PUT');

let calls: RoutedCall[];
beforeEach(() => {
  rects = IN_VIEW;
  wrapperRect = { left: 0, top: 0, right: 400, bottom: 600 };
  paneClient = null;
  pinRect = null;
  paneBorder = { l: 0, t: 0 };
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(() => rects as unknown as DOMRectList);
  const zero = { left: 0, top: 0, right: 0, bottom: 0 };
  const full = (r: R) => ({ ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-conversation') || this.querySelector(':scope > [data-conversation]')) return full(wrapperRect);
    if (this.hasAttribute('data-pinned-prompt')) return full(pinRect ?? zero);
    return full(zero);
  });
  vi.spyOn(HTMLElement.prototype, 'clientLeft', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-conversation') ? paneBorder.l : 0; });
  vi.spyOn(HTMLElement.prototype, 'clientTop', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-conversation') ? paneBorder.t : 0; });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-conversation') ? (paneClient?.w ?? wrapperRect.right - wrapperRect.left) : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-conversation') ? (paneClient?.h ?? wrapperRect.bottom - wrapperRect.top) : 0;
  });
  calls = routeFetch({});
});
afterEach(() => {
  cleanup();
  draftStore.clear('sess-A');
  sel().removeAllRanges();
  conversation.clear();
  pinStore.set({ pin: { kind: 'hidden' } });
  setUiMode('full');
  setFocus(null);
  setInstanceSessionLookup(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Refer to selection', () => {
  // Invariant: a selection in each kind of transcript content (prose, a code block, an expanded tool result, a sub-agent's text) shows exactly one button.
  it('appears for a selection in prose, a code block, a tool result and a sub-agent conversation', async () => {
    show();
    await feed([
      ...text('m1', 0, 'PROSE-WORDS here\n\n```\nCODE-WORDS()\n```'),
      ...tool('m1', 1, 'tuB', 'Bash', { result: 'RESULT-WORDS' }),
      { kind: 'tool_use_start', msgId: 'm1', blockIdx: 2, toolUseId: 'tuA', name: 'Agent' },
      { kind: 'tool_use', msgId: 'm1', blockIdx: 2, toolUseId: 'tuA', name: 'Agent', input: { description: 'sub' } },
      { kind: 'assistant_message', msgId: 'ms', blockIdx: 0, parentToolUseId: 'tuA', message: { content: [{ type: 'text', text: 'SUB-WORDS' }] } },
    ]);
    await selectWord(pane(), 'PROSE-WORDS');
    expect(button()).toHaveLength(1);
    await selectWord(pane(), 'CODE-WORDS');
    expect(button()).toHaveLength(1);
    // Open whatever is still folded: a running group may already be open, and a click would close it.
    for (const t of ['[data-group-trigger]', '[data-tool-trigger]']) {
      for (const el of document.querySelectorAll(t)) if (el.getAttribute('aria-expanded') === 'false') fireEvent.click(el);
      await flush();
    }
    for (const d of document.querySelectorAll<HTMLDetailsElement>('[data-tool-result]')) { d.open = true; await flush(); }
    await selectWord(pane(), 'RESULT-WORDS');
    expect(button()).toHaveLength(1);
    await selectWord(pane(), 'SUB-WORDS');
    expect(button()).toHaveLength(1);
  });

  // Invariant: a press makes one PUT to the shown session's chip route with the fixed title and the selection's exact text; the button goes.
  it('a press puts the verbatim selection on that session\'s chip', async () => {
    show();
    await feed([...text('m1', 0, 'first block'), ...text('m1', 1, 'second block')]);
    const a = textNode(pane(), 'first block');
    const b = textNode(pane(), 'second block');
    sel().setBaseAndExtent(a, 6, b, 6);
    const data = sel().toString();
    expect(a.parentElement, 'fixture check: the selection spans two blocks').not.toBe(b.parentElement);
    await settle();
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => [c.url, c.body])).toEqual([['/api/sessions/sess-A/chip', { title: 'Selected from this conversation', data }]]);
    expect(button()).toHaveLength(0);
  });

  // Invariant: a press moves the focus to the prompt box, keeps the draft, and sends the one PUT.
  it('a press focuses the prompt box and keeps the draft', async () => {
    show();
    await feed(text('m1', 0, 'focus words here'));
    draft('half a question');
    await selectWord(pane(), 'focus');
    fireEvent.click(button()[0]);
    expect(document.activeElement, 'focused in the click itself, before the PUT answers').toBe(promptEl());
    await settle();
    expect(promptEl().value).toBe('half a question');
    expect(puts(calls).map((c) => c.body)).toEqual([{ title: 'Selected from this conversation', data: 'focus' }]);
  });

  // Invariant: a range left selected in the draft is collapsed at its end, so typing cannot replace it.
  it('collapses a range left in the draft to its end', async () => {
    show();
    await feed(text('m1', 0, 'range words here'));
    draft('half a question');
    promptEl().setSelectionRange(2, 6);
    await selectWord(pane(), 'range');
    fireEvent.click(button()[0]);
    await settle();
    expect([promptEl().selectionStart, promptEl().selectionEnd]).toEqual([6, 6]);
  });

  // Invariant: on a touch-primary device a press does not focus the box (no keyboard), and the selection stays.
  it('leaves the box unfocused and the selection standing on a touch-primary device', async () => {
    show();
    await feed(text('m1', 0, 'tablet words here'));
    await selectWord(pane(), 'tablet');
    vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({ matches: q === TOUCH_QUERY, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls)).toHaveLength(1);
    expect(document.activeElement).not.toBe(promptEl());
    expect(sel().toString()).toBe('tablet');
  });

  // Invariant: the pressed selection stays without a button; clearing it and selecting the same words offers it again.
  it('offers a pressed selection again once it was cleared and selected anew', async () => {
    show();
    await feed(text('m1', 0, 'again words here'));
    await selectWord(pane(), 'again');
    fireEvent.click(button()[0]);
    await settle();
    document.dispatchEvent(new Event('selectionchange'));
    await settle();
    expect(button()).toHaveLength(0);
    sel().removeAllRanges();
    await settle();
    await selectWord(pane(), 'again');
    expect(button()).toHaveLength(1);
  });

  // Invariant: a refused PUT shows the toast, keeps the draft, and brings the button back for a standing selection to retry.
  it('brings the button back after a refusal while the selection stands', async () => {
    calls = routeFetch({ 'PUT /api/sessions/sess-A/chip': () => ({ status: 400, json: { code: 'INVALID_ARGUMENT', error: 'refused for retry' } }) });
    show();
    await feed(text('m1', 0, 'retry words here'));
    draft('kept draft');
    await selectWord(pane(), 'retry');
    fireEvent.click(button()[0]);
    await settle();
    expect((await screen.findAllByText('refused for retry')).length).toBeGreaterThan(0);
    expect(promptEl().value).toBe('kept draft');
    expect(button()).toHaveLength(1);
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls)).toHaveLength(2);
  });

  // Invariant: a refusal landing after the selection was cleared offers no button until a new selection.
  it('offers nothing when a refusal lands after the selection was cleared', async () => {
    const answer = held<{ status: number; json: unknown }>();
    calls = routeFetch({ 'PUT /api/sessions/sess-A/chip': () => answer.answer });
    show();
    await feed(text('m1', 0, 'late words here'));
    await selectWord(pane(), 'late');
    fireEvent.click(button()[0]);
    sel().removeAllRanges();
    await settle();
    answer.release({ status: 400, json: { code: 'INVALID_ARGUMENT', error: 'refused late' } });
    await settle();
    expect((await screen.findAllByText('refused late')).length).toBeGreaterThan(0);
    expect(button()).toHaveLength(0);
    await selectWord(pane(), 'words');
    expect(button()).toHaveLength(1);
  });

  // Invariant: a refusal arriving after a newer press does not bring back the newer press's button.
  it('a late refusal of an older press leaves a newer press alone', async () => {
    const first = held<{ status: number; json: unknown }>();
    const second = held<{ status: number; json: unknown }>();
    const answers = [first.answer, second.answer];
    calls = routeFetch({ 'PUT /api/sessions/sess-A/chip': () => answers.shift()! });
    show();
    await feed(text('m1', 0, 'older and newer words'));
    await selectWord(pane(), 'older');
    fireEvent.click(button()[0]);
    await settle();
    await selectWord(pane(), 'newer');
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => c.body.data)).toEqual(['older', 'newer']);
    first.release({ status: 400, json: { code: 'INVALID_ARGUMENT', error: 'refused older' } });
    await settle();
    expect((await screen.findAllByText('refused older')).length).toBeGreaterThan(0);
    expect(sel().toString(), 'fixture check: the newer selection still stands').toBe('newer');
    expect(button()).toHaveLength(0);
  });

  // Invariant: a press holds only while the session stays eligible: after view-only and back, a standing selection is offered again.
  it('offers a pressed selection again after the session was ineligible', async () => {
    setInstanceSessionLookup((id) => appStore.get().instances.find((i) => i.id === id)?.sessionId ?? null);
    show();
    await feed(text('m1', 0, 'standing words here'));
    await selectWord(pane(), 'standing');
    fireEvent.click(button()[0]);
    await settle();
    expect(button()).toHaveLength(0);
    act(() => { setUiMode('view'); });
    await settle();
    act(() => { setUiMode('full'); });
    await settle();
    expect(sel().toString(), 'fixture check: the same selection stands').toBe('standing');
    expect(button()).toHaveLength(1);
  });

  // Invariant: on a touch-primary device a press leaves the draft's range and the selection alone, even with the box already focused.
  it('moves neither caret nor selection on a touch-primary device when the box is already focused', async () => {
    show();
    await feed(text('m1', 0, 'focused words here'));
    draft('half a question');
    promptEl().focus();
    promptEl().setSelectionRange(2, 6);
    await selectWord(pane(), 'focused');
    expect(document.activeElement, 'fixture check: the box is the active element').toBe(promptEl());
    vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({ matches: q === TOUCH_QUERY, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls)).toHaveLength(1);
    expect([promptEl().selectionStart, promptEl().selectionEnd]).toEqual([2, 6]);
    expect(sel().toString()).toBe('focused');
  });

  // Invariant: the button is placed by the selected text's lines, not by the box of an element the range encloses
  // (here a table drag's measured text line and the next cell's taller box).
  it('places by the text lines, not an enclosed element\'s box', async () => {
    wrapperRect = { left: 0, top: 0, right: 1200, bottom: 900 };
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    const textLine = { left: 446, top: 470, right: 700, bottom: 489 };
    const cellBox = { left: 1099, top: 463, right: 1160, bottom: 516 };
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      const textOnly = this.startContainer === this.endContainer && this.startContainer.nodeType === Node.TEXT_NODE;
      return (textOnly ? [textLine] : [textLine, cellBox]) as unknown as DOMRectList;
    });
    show();
    await feed([...text('m1', 0, 'first cell'), ...text('m1', 1, 'next cell')]);
    sel().setBaseAndExtent(textNode(pane(), 'first cell'), 0, textNode(pane(), 'next cell'), 4);
    await settle();
    expect([button()[0].style.left, button()[0].style.top]).toEqual(['446px', `${470 - REFER_GAP_PX - 32}px`]);
  });

  // Invariant: the pointer that made the selection decides the side: below after a touch, above otherwise.
  it('places the button below a touch selection and above any other', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    show();
    await feed(text('m1', 0, 'side words here'));
    await selectWord(pane(), 'side');
    expect(button()[0].style.top).toBe(`${200 - REFER_GAP_PX - 32}px`);
    sel().removeAllRanges();
    await settle();
    fireEvent.pointerDown(pane(), { pointerType: 'touch' });
    await selectWord(pane(), 'words');
    expect(button()[0].style.top).toBe(`${220 + REFER_TOUCH_GAP_PX}px`);
  });

  // Invariant: a press on a new selection sends a new PUT with the new text (the server replaces the pending chip).
  it('a second press on a different selection sends a second PUT', async () => {
    show();
    await feed(text('m1', 0, 'alpha beta gamma'));
    await selectWord(pane(), 'alpha');
    fireEvent.click(button()[0]);
    await settle();
    await selectWord(pane(), 'gamma');
    expect(button()).toHaveLength(1);
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => c.body.data)).toEqual(['alpha', 'gamma']);
  });

  // Invariant: after a press the same selection does not bring the button back; a changed selection does.
  it('stays hidden for the pressed selection until its endpoints change', async () => {
    show();
    await feed(text('m1', 0, 'alpha beta gamma'));
    await selectWord(pane(), 'alpha');
    fireEvent.click(button()[0]);
    await settle();
    document.dispatchEvent(new Event('selectionchange'));
    await settle();
    expect(button()).toHaveLength(0);
    await selectWord(pane(), 'beta');
    expect(button()).toHaveLength(1);
  });

  // Invariant: a collapsed or whitespace-only selection offers nothing.
  it('is absent for a collapsed or whitespace-only selection', async () => {
    show();
    await feed(text('m1', 0, 'word   gap'));
    const n = textNode(pane(), 'word');
    sel().setBaseAndExtent(n, 2, n, 2);
    await settle();
    expect(button()).toHaveLength(0);
    sel().setBaseAndExtent(n, 4, n, 7);
    await settle();
    expect(sel().toString().trim(), 'fixture check: whitespace only').toBe('');
    expect(button()).toHaveLength(0);
  });

  // Invariant: a selection reaching outside the transcript (the header, the ended banner, the composer, the pinned prompt) does not count.
  it('is absent when the selection leaves the transcript', async () => {
    show();
    await feed(text('m1', 0, 'inside words'));
    const inside = textNode(pane(), 'inside');
    const header = document.querySelector('header') ?? document.body;
    const outsideNodes = [
      textNode(header, 'proj-A'),
      ...[...document.querySelectorAll('[data-pinned-prompt]')].map((p) => p.firstChild as Node),
    ].filter(Boolean);
    expect(outsideNodes.length, 'fixture check: something outside to select into').toBeGreaterThan(0);
    for (const out of outsideNodes) {
      sel().setBaseAndExtent(inside, 0, out, 0);
      await settle();
      expect(button()).toHaveLength(0);
    }
    const composerBox = document.getElementById('composer-input')!;
    sel().setBaseAndExtent(inside, 0, composerBox, 0);
    await settle();
    expect(button()).toHaveLength(0);
  });

  // Invariant: a pane with no live session (ended, or an exited/crashed instance) has no button.
  it('is absent for an ended pane and for an exited instance', async () => {
    const r = show({ ended: true });
    await feed(text('m1', 0, 'ended words'));
    await selectWord(pane(), 'ended');
    expect(button()).toHaveLength(0);
    r.unmount();
    conversation.clear();
    show({ instance: inst({ status: 'exited', displayStatus: 'exited' }) });
    await feed(text('m1', 0, 'exited words'));
    await selectWord(pane(), 'exited');
    expect(button()).toHaveLength(0);
  });

  // Invariant: the UI-mode rule of the Composer: none under view, none under interact for another session, shown under interact for the focused one.
  it('follows the UI mode: absent under view and for an unfocused session under interact, shown for the focused one', async () => {
    setInstanceSessionLookup((id) => appStore.get().instances.find((i) => i.id === id)?.sessionId ?? null);
    setUiMode('view');
    let r = show();
    await feed(text('m1', 0, 'mode words'));
    await selectWord(pane(), 'mode');
    expect(button()).toHaveLength(0);
    r.unmount();
    setUiMode('interact');
    setFocus({ sessionId: 'sess-other' });
    r = show();
    await selectWord(pane(), 'mode');
    expect(button()).toHaveLength(0);
    r.unmount();
    setFocus({ sessionId: 'sess-A' });
    show();
    await selectWord(pane(), 'mode');
    expect(button()).toHaveLength(1);
  });

  // Invariant: while a mouse button is held the button stays hidden; releasing it shows the button for the selection made.
  it('waits for the mouse button to come up', async () => {
    show();
    await feed(text('m1', 0, 'drag words here'));
    fireEvent.pointerDown(pane(), { pointerType: 'mouse' });
    await selectWord(pane(), 'drag');
    expect(button()).toHaveLength(0);
    fireEvent.pointerUp(pane(), { pointerType: 'mouse' });
    await settle();
    expect(button()).toHaveLength(1);
  });

  // Invariant: clearing the selection removes the button; so does the selection scrolling out of the pane, and scrolling back restores it.
  it('dismisses on a cleared selection and on scrolling the selection out of view, and returns with it', async () => {
    show();
    await feed(text('m1', 0, 'scroll words here'));
    await selectWord(pane(), 'scroll');
    expect(button()).toHaveLength(1);
    rects = OUT_OF_VIEW;
    fireEvent.scroll(pane());
    await settle();
    expect(button()).toHaveLength(0);
    rects = IN_VIEW;
    fireEvent.scroll(pane());
    await settle();
    expect(button()).toHaveLength(1);
    sel().removeAllRanges();
    await settle();
    expect(button()).toHaveLength(0);
  });

  // Invariant: a touch press that clears the selection before its click neither unmounts the button nor changes the text sent.
  it('survives a selection cleared mid-press and sends the captured text', async () => {
    show();
    await feed(text('m1', 0, 'touch words here'));
    await selectWord(pane(), 'touch');
    fireEvent.pointerDown(button()[0], { pointerType: 'touch' });
    sel().removeAllRanges();
    await settle();
    expect(button()).toHaveLength(1);
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => c.body.data)).toEqual(['touch']);
  });

  // Invariant: a refusal shows the server's own message in an error toast; a dead server shows the unreachable message.
  it('shows the server message on a refusal and the unreachable message on a network failure', async () => {
    show();
    await feed(text('m1', 0, 'refuse words here'));
    for (const [answer, message] of [
      [{ status: 404, json: { code: 'SESSION_NOT_LIVE', error: "no live session 'sess-A'" } }, "no live session 'sess-A'"],
      [{ status: 400, json: { code: 'INVALID_ARGUMENT', error: 'data is longer than the limit' } }, 'data is longer than the limit'],
      [new TypeError('fetch failed'), SERVER_UNREACHABLE_MESSAGE],
    ] as const) {
      routeFetch({ 'PUT /api/sessions/sess-A/chip': () => answer });
      sel().removeAllRanges();
      await settle();
      await selectWord(pane(), 'refuse');
      fireEvent.click(button()[0]);
      await settle();
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.getAllByText('Could not refer to the selection').length).toBeGreaterThan(0);
    }
  });

  // Invariant: the PUT carries the selection exactly, leading and trailing whitespace kept.
  it('sends an untrimmed selection verbatim', async () => {
    show();
    await feed(text('m1', 0, 'lead  padded  tail'));
    const n = textNode(pane(), 'lead');
    sel().setBaseAndExtent(n, 4, n, 14);
    await settle();
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => c.body.data)).toEqual(['  padded  ']);
  });

  // Invariant: the button's left/top are in the wrapper's coordinate space: the placement minus the wrapper's origin, with the measured button size.
  it('positions relative to the wrapper origin using the measured button size', async () => {
    wrapperRect = { left: 30, top: 40, right: 430, bottom: 640 };
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    show();
    await feed(text('m1', 0, 'origin words here'));
    await selectWord(pane(), 'origin');
    const el = button()[0];
    // Starting at the line's start (50), above the line's top (200) by the gap and the button's height (32); minus the origin.
    expect(el.style.left).toBe(`${50 - 30}px`);
    expect(el.style.top).toBe(`${200 - REFER_GAP_PX - 32 - 40}px`);
    // Near the wrapper's top nothing fits above, so the button goes below the line.
    rects = [{ left: 50, top: 50, right: 300, bottom: 70 }];
    await selectWord(pane(), 'words');
    const flipped = button()[0];
    expect(flipped.style.top).toBe(`${70 + REFER_GAP_PX - 40}px`);
    expect(flipped.style.left).toBe(`${50 - 30}px`);
  });

  // Invariant: after the app's own session switch the left session gets no PUT: nothing is offered until a new selection, and a press then goes to the new session only.
  it('after switching the active session the only PUT goes to the new session', async () => {
    show();
    await feed(text('m1', 0, 'switch words here'));
    await selectWord(pane(), 'switch');
    expect(button()).toHaveLength(1);
    act(() => {
      appStore.set({ ...appStore.get(), instances: [inst(), inst({ id: 'B', sessionId: 'sess-B', project: 'proj-B' })] });
      selectInstance('B');
    });
    await settle();
    expect(button(), 'the left session\'s button is gone with its transcript').toHaveLength(0);
    expect(puts(calls)).toEqual([]);
    await feed(text('m2', 0, 'second session words'));
    await selectWord(pane(), 'second');
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => [c.url, c.body.data])).toEqual([['/api/sessions/sess-B/chip', 'second']]);
  });

  // Invariant: flipping to view mode removes the button and nothing is sent; returning to full mode with the selection still there offers it again and a press sends exactly one PUT.
  it('under a flip to view mode nothing is sent, and back in full mode a press sends once', async () => {
    setInstanceSessionLookup((id) => appStore.get().instances.find((i) => i.id === id)?.sessionId ?? null);
    show();
    await feed(text('m1', 0, 'view words here'));
    await selectWord(pane(), 'view');
    expect(button()).toHaveLength(1);
    act(() => { setUiMode('view'); });
    await settle();
    expect(button()).toHaveLength(0);
    expect(puts(calls)).toEqual([]);
    act(() => { setUiMode('full'); });
    await settle();
    fireEvent.click(button()[0]);
    await settle();
    expect(puts(calls).map((c) => [c.url, c.body.data])).toEqual([['/api/sessions/sess-A/chip', 'view']]);
  });

  // Invariant: a qualifying selection already present when the session becomes eligible shows the button without a new selection event.
  it('shows the button for a pre-existing selection once the session turns eligible', async () => {
    show({ instance: inst({ status: 'exited', displayStatus: 'exited' }) });
    await feed(text('m1', 0, 'early words here'));
    await selectWord(pane(), 'early');
    expect(button()).toHaveLength(0);
    act(() => { appStore.set({ ...appStore.get(), instances: [inst()] }); });
    await settle();
    expect(button()).toHaveLength(1);
  });

  // Invariant: the button stays inside the pane's content box: a classic scrollbar (clientWidth < the rect's width) is never covered.
  it('clamps to the pane content box, not the border box a scrollbar sits in', async () => {
    paneClient = { w: 385, h: 600 };
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    rects = [{ left: 300, top: 200, right: 399, bottom: 220 }];
    show();
    await feed(text('m1', 0, 'edge words here'));
    await selectWord(pane(), 'edge');
    // Starting at 300 would reach 420: it clamps to content right (385) − margin − width.
    expect(button()[0].style.left).toBe(`${385 - REFER_EDGE_MARGIN_PX - 120}px`);
  });

  // Invariant: while the sticky pinned prompt is shown its bottom is the placement's top bound, so a flip never lands on it (here the bottom-edge fallback applies instead).
  it('keeps clear of a shown pinned prompt', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    rects = [{ left: 50, top: 170, right: 300, bottom: 190 }, { left: 50, top: 578, right: 300, bottom: 598 }];
    show();
    await feed(text('m1', 0, 'pin words here'));
    await selectWord(pane(), 'pin');
    expect(button()[0].style.top, 'precondition: without a pin the button flips above the first line').toBe(`${170 - REFER_GAP_PX - 32}px`);
    pinRect = { left: 0, top: 0, right: 400, bottom: 150 };
    act(() => { pinStore.set({ pin: { kind: 'status', text: 'pinned' } }); });
    fireEvent.scroll(pane());
    await settle();
    // Above the first line would be 130, under the pin's 150: nothing fits above or below, so the bottom edge.
    expect(button()[0].style.top).toBe(`${600 - 32}px`);
  });

  // Invariant: the bounds are the pane's content box on all four sides: clientLeft/clientTop move the left and top
  // edges, and clientHeight (not the rect's height) is the bottom, while the output stays relative to the wrapper's origin.
  it('uses the pane content box on all four sides', async () => {
    wrapperRect = { left: 30, top: 40, right: 430, bottom: 640 };
    paneBorder = { l: 5, t: 3 };
    paneClient = { w: 380, h: 500 }; // content box: x 35..415, y 43..543
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    show();
    await feed(text('m1', 0, 'box words here and there'));
    // Left edge: a line starting at x=36 clamps to content left (35) + margin, then minus the wrapper origin.
    rects = [{ left: 36, top: 200, right: 100, bottom: 220 }];
    await selectWord(pane(), 'box');
    expect(button()[0].style.left).toBe(`${35 + REFER_EDGE_MARGIN_PX - 30}px`);
    expect(button()[0].style.top).toBe(`${200 - REFER_GAP_PX - 32 - 40}px`);
    // Top edge: a first line at 83 fits above exactly on content top 43.
    rects = [{ left: 50, top: 83, right: 300, bottom: 103 }];
    await selectWord(pane(), 'words');
    expect(button()[0].style.top).toBe(`${43 - 40}px`);
    // A first line at 80 would start at 40, inside the border box but above content top 43, and below a last line ending at
    // 540 would pass content bottom 543 (the border box reaches 640): the bottom edge.
    rects = [{ left: 50, top: 80, right: 300, bottom: 100 }, { left: 50, top: 520, right: 300, bottom: 540 }];
    await selectWord(pane(), 'here');
    expect(button()[0].style.top).toBe(`${543 - 32 - 40}px`);
  });
});
