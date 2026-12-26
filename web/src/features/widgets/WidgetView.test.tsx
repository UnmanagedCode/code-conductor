// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// What a chat widget's frame is told and may do. happy-dom loads no frame document and measures nothing,
// so each frame gets a stand-in window; sizes and real loading are web/e2e/widgets.spec.ts.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));

import { send } from '@shared/ws';
import { ViewOnlyError } from '@shared/viewOnly';
import { formatWidgetBlock, WIDGET_HEIGHT, type Widget } from '@shared/widget';
import type { UiEvent } from '@shared/uiEvent';
import { on } from '@/app/events';
import { ConversationModel, type AssistantNode, type WidgetNode } from '@/conversation/model';
import { feed, toolResult } from '@/conversation/testkit';
import { catalogStore, refreshCatalog } from '@/features/views/plugins';
import { appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import { WidgetView } from './WidgetView';

const sendMock = vi.mocked(send);
const inst = (id: string, over: Partial<Instance> = {}): Instance => ({ id, project: 'p', status: 'idle', sessionId: `s-${id}`, mode: 'default', worktree: null, ...over });
const WIDGET: Widget = { version: 1, path: '/widget/ask?x=1', title: 'Deploy?', height: 90, fit: 'stretch' };

/** The observers the page made; `near` reports their element as come near the transcript. */
let observers: { cb: IntersectionObserverCallback }[] = [];
const near = () => act(async () => { for (const o of observers) o.cb([{ isIntersecting: true } as IntersectionObserverEntry], o as unknown as IntersectionObserver); });

type Win = { posted: any[]; origins: unknown[]; location: { pathname: string }; postMessage(m: unknown, origin?: unknown): void };
const makeWin = (pathname = '/plugins/code-poll/widget/ask'): Win => {
  const w: Win = { posted: [], origins: [], location: { pathname }, postMessage(m, o) { w.posted.push(m); w.origins.push(o); } };
  return w;
};
const frame = () => document.querySelector('iframe');

function modelWith(widget: Widget = WIDGET, id = 'tu1') {
  const m = new ConversationModel();
  feed(m, [
    { kind: 'tool_use', msgId: 'm1', blockIdx: 0, toolUseId: id, name: 'mcp__code-conductor__code-poll__ask', input: { q: 'ok?' } } as UiEvent,
    toolResult({ toolUseId: id, content: [{ type: 'text', text: 'asked' }, { type: 'text', text: formatWidgetBlock(widget) }] }),
  ]);
  const node = (m.items[0] as AssistantNode).children.find((c): c is WidgetNode => c.type === 'widget')!;
  return { m, node };
}

/** Shows the widget, brought near, its frame given a stand-in window. */
async function show(opts: { widget?: Widget; id?: string } = {}) {
  const { m, node } = modelWith(opts.widget, opts.id);
  const view = () => <WidgetView node={node} rev={node.rev} model={m} />;
  const r = render(view());
  await near();
  const win = makeWin();
  if (frame()) Object.defineProperty(frame()!, 'contentWindow', { configurable: true, value: win });
  return { ...r, m, node, win, rerender: () => act(async () => { r.rerender(view()); }) };
}
const say = (source: unknown, data: Record<string, unknown>, origin = location.origin) => act(async () => {
  window.dispatchEvent(Object.assign(new Event('message'), { source, origin, data: { cc: 1, ...data } }));
});
const calls = (w: Win) => w.posted.filter((p) => p.type === 'toolCall');
const results = (w: Win) => w.posted.filter((p) => p.type === 'result');
const reply = async (w: Win, text: unknown) => {
  await say(w, { type: 'sendReply', id: 'c1', text });
  await vi.waitFor(() => expect(results(w)).toHaveLength(1));
  return results(w)[0];
};
const CALL = { cc: 1, type: 'toolCall', toolUseId: 'tu1', tool: 'ask', arguments: { q: 'ok?' }, result: 'asked', replies: [] };

beforeEach(() => {
  observers = [];
  vi.stubGlobal('IntersectionObserver', class { cb: IntersectionObserverCallback; constructor(cb: IntersectionObserverCallback) { this.cb = cb; observers.push(this); } observe() {} disconnect() {} });
  sendMock.mockReset();
  sendMock.mockResolvedValue({ ok: true } as never);
  appStore.set({ instances: [inst('a'), inst('b')], pristine: null, activeId: 'a' });
  catalogStore.set({ apps: [], enabled: new Map([['code-poll', 'Poll']]) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  appStore.set({ instances: [], pristine: null, activeId: null });
  catalogStore.set({ apps: [], enabled: null });
});

describe('what the page is told', () => {
  it('its own ready is answered with the tool call, again on a second ready', async () => {
    // Invariant: a page that announces itself, reloaded or not, gets the whole call, on cc's origin.
    const { win } = await show();
    expect(calls(win), 'nothing before the page is ready').toEqual([]);
    await say(win, { type: 'ready' });
    expect(win.posted).toEqual([CALL]);
    expect(win.origins).toEqual([location.origin]);
    await say(win, { type: 'ready' });
    expect(calls(win)).toEqual([CALL, CALL]);
  });

  it('a new reply posts the whole call again', async () => {
    // Invariant: the page learns of each reply through the same message, with every reply so far.
    const { m, win, rerender } = await show();
    await say(win, { type: 'ready' });
    feed(m, [{ kind: 'user_echo', text: 'yes', widgetReplies: [{ toolUseId: 'tu1', text: 'yes' }], userIndex: 0 } as UiEvent]);
    await rerender();
    expect(calls(win)).toEqual([CALL, { ...CALL, replies: ['yes'] }]);
  });

  it('another window, or another origin, is told nothing', async () => {
    // Invariant: only this widget's own frame on cc's origin is answered.
    const { win } = await show();
    const other = makeWin();
    await say(other, { type: 'ready' });
    await say(win, { type: 'ready' }, 'http://evil');
    expect(other.posted).toEqual([]);
    expect(win.posted).toEqual([]);
  });

  it.each(['/plugins/other/widget/ask', '/plugins/code-poll-2/x', '/'])('a frame now at %s is told nothing and may send nothing', async (pathname) => {
    // Invariant: the call and the right to reply belong to the plugin's own pages, not to whatever the frame shows later.
    const { win } = await show();
    win.location.pathname = pathname;
    await say(win, { type: 'ready' });
    await say(win, { type: 'sendReply', id: 'c1', text: 'yes' });
    expect(win.posted).toEqual([]);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('sendReply', () => {
  it('sends the text to the chat, naming the call', async () => {
    // Invariant: a reply is a prompt of the widget's own session that names its tool call.
    const { win } = await show();
    expect(await reply(win, '  yes ')).toEqual({ cc: 1, type: 'result', id: 'c1', ok: true });
    expect(sendMock).toHaveBeenCalledExactlyOnceWith('prompt', { id: 'a', text: 'yes', widgetReply: 'tu1' }, { ack: true });
  });

  it('never reaches a session selected since', async () => {
    // Invariant: with another chat in front the reply is refused, not sent there.
    const { win } = await show();
    act(() => { appStore.set({ activeId: 'b' }); });
    expect(await reply(win, 'yes')).toMatchObject({ ok: false, code: 'SESSION_NOT_LIVE' });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('is refused as VIEW_ONLY in view-only mode', async () => {
    // Invariant: a view-only page cannot send through a widget, and the widget learns why.
    sendMock.mockRejectedValue(new ViewOnlyError('prompt frame'));
    const { win } = await show();
    expect(await reply(win, 'yes')).toMatchObject({ ok: false, code: 'VIEW_ONLY' });
  });

  it.each<unknown>(['', '  \n', 7])('%j is INVALID_ARGUMENT', async (text) => {
    // Invariant: a reply with nothing to say never reaches the chat.
    const { win } = await show();
    expect(await reply(win, text)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it.each(['openSession', 'sendPrompt', 'setChip', 'clearChip'])('%s is answered NOT_IN_WIDGET', async (type) => {
    // Invariant: a widget's one way to act on cc is sendReply; every other call gets an answer that says so.
    const { win } = await show();
    await say(win, { type, id: 'c1', sessionId: 's-a', text: 'x' });
    expect(win.posted).toEqual([{ cc: 1, type: 'result', id: 'c1', ok: false, code: 'NOT_IN_WIDGET' }]);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('when there is a frame', () => {
  it('only once the widget comes near, at the page the plugin named', async () => {
    // Invariant: a far widget holds its place and loads nothing.
    const { m, node } = modelWith();
    render(<WidgetView node={node} rev={node.rev} model={m} />);
    expect(screen.getByRole('region', { name: 'Deploy?' })).toBeTruthy();
    expect(frame()).toBeNull();
    await near();
    expect(new URL(frame()!.src).pathname + new URL(frame()!.src).search).toBe('/plugins/code-poll/widget/ask?x=1');
  });

  it('none while the enabled plugins are unknown, with the space held', async () => {
    // Invariant: before the first catalog read nothing loads and nothing moves later.
    catalogStore.set({ enabled: null });
    await show();
    expect(screen.getByRole('region', { name: 'Deploy?' })).toBeTruthy();
    expect(frame()).toBeNull();
  });

  it('nothing at all for a plugin that is not enabled', async () => {
    // Invariant: a disabled or removed plugin leaves the tool card alone.
    catalogStore.set({ enabled: new Map([['other', 'Other']]) });
    const { container } = await show();
    expect(container.childElementCount).toBe(0);
  });

  it('a page that loads without ready is taken off; one that says ready stays', async () => {
    // Invariant: cc's error body for a dead backend never stays in the chat, and a working page is never removed.
    vi.useFakeTimers();
    const good = await show();
    await say(good.win, { type: 'ready' });
    fireEvent.load(frame()!);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(frame()).not.toBeNull();
    good.unmount();
    const bad = await show();
    fireEvent.load(frame()!);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(bad.container.childElementCount).toBe(0);
  });
});

describe('the enabled plugins', () => {
  it('include page-less ones, exclude disabled ones, and survive a failed read', async () => {
    // Invariant: a widget of a plugin with no page of its own shows, and a dropped request does not take widgets away.
    const row = (id: string, enabled: boolean, hasFrontend: boolean) => ({ id, name: id, enabled, hasFrontend });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ rows: [row('bare', true, false), row('paged', true, true), row('off', false, true)] }))));
    await refreshCatalog();
    expect([...catalogStore.get().enabled!.keys()]).toEqual(['bare', 'paged']);
    expect(catalogStore.get().apps.map((a) => a.id)).toEqual(['paged']);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await refreshCatalog();
    expect([...catalogStore.get().enabled!.keys()]).toEqual(['bare', 'paged']);
  });
});

describe('the height cap', () => {
  it('a tall widget has a labelled expand button, a short one none', async () => {
    // Invariant: the button exists only where there is more to show, and says which way it is.
    const short = await show();
    expect(screen.queryByRole('button')).toBeNull();
    short.unmount();
    const tall = await show({ widget: { ...WIDGET, height: 1200 } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand widget', expanded: false }));
    await tall.rerender();
    expect(screen.getByRole('button', { name: 'Collapse widget', expanded: true })).toBeTruthy();
  });
});

describe('a widget with no declared height', () => {
  const { height: _, ...AUTO } = WIDGET;
  const TALL = 1200;
  const expand = () => screen.queryByRole('button', { name: 'Expand widget' });
  // Each test has a call id of its own: a widget's last height is kept by it for as long as the page lives.
  let n = 0;
  const showAuto = () => show({ widget: AUTO, id: `auto-${++n}` });

  it('its page is asked to follow, after the tool call; one with a declared height is not', async () => {
    // Invariant: the page is drawn before it is measured, and a declared height is never measured.
    const auto = await showAuto();
    await say(auto.win, { type: 'ready' });
    expect(auto.win.posted.map((p) => p.type)).toEqual(['toolCall', 'followHeight']);
    auto.unmount();
    const declared = await show();
    await say(declared.win, { type: 'ready' });
    expect(declared.win.posted.map((p) => p.type)).toEqual(['toolCall']);
  });

  it('the expand button comes and goes with the reported height', async () => {
    // Invariant: the cap is judged on the current height.
    const { win } = await showAuto();
    expect(expand()).toBeNull();
    await say(win, { type: 'height', height: TALL });
    expect(expand()).not.toBeNull();
    await say(win, { type: 'height', height: 100 });
    expect(expand()).toBeNull();
  });

  it('a widget expanded, shrunk and grown again is still expanded', async () => {
    // Invariant: the reader's choice outlives the button. Each step is shown as the model then has it, as the transcript does.
    const { win, rerender } = await showAuto();
    await say(win, { type: 'height', height: TALL });
    fireEvent.click(expand()!);
    await rerender();
    await say(win, { type: 'height', height: 100 });
    await rerender();
    expect(screen.queryByRole('button')).toBeNull();
    await say(win, { type: 'height', height: TALL });
    await rerender();
    expect(screen.getByRole('button', { name: 'Collapse widget' })).toBeTruthy();
  });

  it('a report below the minimum height is raised to it', async () => {
    // Invariant: a page with next to nothing in it still leaves a widget to see.
    const { win, container } = await showAuto();
    await say(win, { type: 'height', height: WIDGET_HEIGHT.min - 1 });
    expect(container.querySelector<HTMLElement>('[data-widget-inner]')!.style.height).toBe(`${WIDGET_HEIGHT.min}px`);
  });

  it('announces each change of its box as the px gained or lost since the last, and nothing else', async () => {
    // Invariant: `widgetResized` is positive for growth, negative for shrinking, and only sent for a change: the transcript
    // counts the shrinks, to tell them from the reader's own scroll.
    let px = 150;
    const box = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => px);
    const by: number[] = [];
    const off = on('widgetResized', (e) => { by.push(e.by); });
    try {
      const { win } = await showAuto();
      expect(by, 'its first box is no change').toEqual([]);
      const resize = async (to: number) => { px = to; await say(win, { type: 'height', height: to }); };
      await resize(350);
      await resize(100);
      expect(by).toEqual([200, -250]);
      act(() => { catalogStore.set({ enabled: new Map([['code-poll', 'Renamed']]) }); });
      expect(screen.getByText('Renamed'), 'fixture check: rendered again, its box as it was').toBeTruthy();
      expect(by).toEqual([200, -250]);
      await resize(130);
      expect(by).toEqual([200, -250, 30]);
    } finally {
      off();
      box.mockRestore();
    }
  });

  it('a report changes nothing where the height is declared', async () => {
    // Invariant: a page cannot move a height its plugin declared.
    const { win } = await show();
    await say(win, { type: 'height', height: TALL });
    expect(expand()).toBeNull();
  });

  it('a report from elsewhere, or of no finite number, changes nothing', async () => {
    // Invariant: only the widget's own frame, on cc's origin and on its plugin's page, sets its height, and only to a number.
    const { win } = await showAuto();
    await say(makeWin(), { type: 'height', height: TALL });
    await say(win, { type: 'height', height: TALL }, 'http://evil');
    for (const height of [String(TALL), Infinity, NaN, null, undefined]) await say(win, { type: 'height', height });
    win.location.pathname = '/plugins/other/x';
    await say(win, { type: 'height', height: TALL });
    expect(expand()).toBeNull();
    win.location.pathname = '/plugins/code-poll/widget/ask';
    await say(win, { type: 'height', height: TALL });
    expect(expand(), 'the same report from the page itself counts').not.toBeNull();
  });
});
