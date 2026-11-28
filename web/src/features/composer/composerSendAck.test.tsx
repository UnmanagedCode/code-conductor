// The composer clears only on the server's ok ack; a refused send keeps the text, the attachments and
// the draft, and names the reason. Send is also off for a rewrite hold (`rewriteBlocksPrompts`).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

type Deferred = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const sent: [string, any][] = [];
const calls: Deferred[] = [];
vi.mock('@shared/ws', () => ({
  bus: new EventTarget(),
  connect: () => {},
  send: (t: string, p: any) => new Promise((resolve, reject) => { sent.push([t, p]); calls.push({ resolve, reject }); }),
}));
const toastError = vi.fn();
vi.mock('@/ui/feedback', async (orig) => ({ ...(await orig<typeof import('@/ui/feedback')>()), toast: { error: (...a: unknown[]) => toastError(...a) } }));

import { TooltipProvider } from '@/components/ui/tooltip';
import { emit } from '@/app/events';
import type { Instance } from '@/state/types';
import { Composer } from './Composer';
import { draftStore } from './drafts';
import { attachmentStore } from './attachments';
import { settle } from '@/test/settle';

const inst = (sessionId: string, extra: Partial<Instance> = {}): Instance => ({ id: `i-${sessionId}`, project: 'demo', status: 'idle', sessionId, mode: 'x', ...extra });
const OK = { t: 'ack', reqId: 'c1', ok: true };

beforeEach(() => {
  sent.length = 0;
  calls.length = 0;
  toastError.mockClear();
  localStorage.clear();
  draftStore.clear('s1');
  draftStore.clear('s2');
  URL.createObjectURL = () => 'blob:x';
  URL.revokeObjectURL = () => {};
});

function mount(i: Instance) {
  const tree = (x: Instance) => <TooltipProvider><Composer inst={x} /></TooltipProvider>;
  const r = render(tree(i));
  return { ...r, swap: (x: Instance) => r.rerender(tree(x)) };
}
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement;
const sendBtn = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
const type = (v: string) => fireEvent.change(box(), { target: { value: v } });
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' });
const hasAttachment = (name: string) => document.querySelector(`[aria-label="Remove ${name}"]`) !== null;
async function attach(container: HTMLElement, name: string) {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['abc'], name, { type: 'text/plain' })] });
  fireEvent.change(input);
  await settle();
}

describe('a refused send keeps everything', () => {
  it.each([
    ['the rewind refusal', 'session is being rewritten (rewind/prune) — retry in a moment', 'session is being rewritten'],
    ['a closed socket', 'not connected', 'not connected'],
    ['no reply', 'timeout', 'check the transcript'],
  ])('%s', async (_n, message, expected) => {
    // Invariant: no text loss on any refusal, and the user is told why.
    const c = mount(inst('s1'));
    type('keep me');
    await attach(c.container, 'note.txt');
    draftStore.save('s1', { text: 'keep me', transcribed: false });
    enter();
    expect(sent).toHaveLength(1);
    await act(async () => { calls[0].reject(new Error(message)); });
    await settle();
    expect(box().value).toBe('keep me');
    expect(hasAttachment('note.txt')).toBe(true);
    expect(draftStore.load('s1')?.text).toBe('keep me');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toBe('Message not sent');
    expect(String(toastError.mock.calls[0][1])).toContain(expected);
    // The lock is released: the user can send again.
    expect(box().readOnly).toBe(false);
    expect(sendBtn().disabled).toBe(false);
  });
});

describe('an ok ack clears', () => {
  it('empties the box, the attachments and the draft only once acked', async () => {
    // Invariant: clear on ok only — nothing is cleared before the ack lands.
    const c = mount(inst('s1'));
    type('hello');
    await attach(c.container, 'note.txt');
    draftStore.save('s1', { text: 'hello', transcribed: false });
    enter();
    expect(box().value).toBe('hello');
    expect(hasAttachment('note.txt')).toBe(true);
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    expect(box().value).toBe('');
    expect(hasAttachment('note.txt')).toBe(false);
    expect(draftStore.load('s1')).toBeFalsy();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('in flight', () => {
  it('keeps the text, disables Send and sends exactly one frame for a second Enter and a click', async () => {
    // Invariant: no double send, and nothing cleared before the ack.
    const c = mount(inst('s1'));
    type('once');
    enter();
    enter();
    fireEvent.click(sendBtn());
    expect(sent).toHaveLength(1);
    expect(box().value).toBe('once');
    expect(box().readOnly).toBe(true);
    expect(sendBtn().disabled).toBe(true);
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    expect(sent).toHaveLength(1);
    c.unmount();
  });
});

describe('same-tick double send', () => {
  it('two Enter keydowns before any render send exactly one frame', () => {
    // Invariant: the synchronous in-flight guard, not the rendered disabled state, stops a second send.
    mount(inst('s1'));
    type('once');
    let disabledBetween: boolean | null = null;
    act(() => {
      enter();
      disabledBetween = sendBtn().disabled;
      enter();
    });
    // Positive control: the rendered Send had not yet gone disabled, so only the ref can stop the second send.
    expect(disabledBetween).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe('inertness in flight', () => {
  it('paste, drop, attachment remove, the file input and the attach button change nothing', async () => {
    // Invariant: while a send is in flight the attachment list cannot change.
    const c = mount(inst('s1'));
    type('hold');
    await attach(c.container, 'kept.txt');
    enter();
    const file = new File(['z'], 'late.txt', { type: 'text/plain' });
    fireEvent.paste(box(), { clipboardData: { files: [file] } });
    fireEvent.drop(document.querySelector('[data-composer]')!, { dataTransfer: { files: [file], types: ['Files'] } });
    const input = c.container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    fireEvent.change(input);
    await settle();
    expect(hasAttachment('late.txt')).toBe(false);
    expect((screen.getByRole('button', { name: 'Attach files' }) as HTMLButtonElement).disabled).toBe(true);
    const remove = screen.getByRole('button', { name: 'Remove kept.txt' }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(remove);
    expect(hasAttachment('kept.txt')).toBe(true);
  });
});

describe('the lock is per session', () => {
  it('another session is editable and sendable at once, and the first send still settles into its own', async () => {
    // Invariant: the in-flight lock applies only to the session that sent.
    const c = mount(inst('s1'));
    type('from one');
    draftStore.save('s1', { text: 'from one', transcribed: false });
    enter();
    c.swap(inst('s2'));
    expect(box().readOnly).toBe(false);
    type('from two');
    expect(sendBtn().disabled).toBe(false);
    enter();
    expect(sent).toHaveLength(2);
    expect(sent[1][1]).toMatchObject({ id: 'i-s2', text: 'from two' });
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    expect(draftStore.load('s1')).toBeFalsy();
    await act(async () => { calls[1].resolve(OK); });
    await settle();
    expect(box().value).toBe('');
  });
});

describe('attachments of a send that moved on', () => {
  it('an attachment-only send removes exactly the sent files from its session once acked', async () => {
    // Invariant: on ok, exactly the attachments that were sent leave the sending session, text empty or not.
    const c = mount(inst('s1'));
    await attach(c.container, 'sent.txt');
    enter();
    expect(sent).toHaveLength(1);
    c.swap(inst('s2'));
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    c.swap(inst('s1'));
    expect(hasAttachment('sent.txt')).toBe(false);
  });

  it('an attachment that was not shipped survives the ok', async () => {
    // Invariant: on the moved-on path an ok removes only the shipped ids — a file added to the session
    // while the send was in flight stays listed.
    const c = mount(inst('s1'));
    await attach(c.container, 'sent.txt');
    enter();
    c.swap(inst('s2'));
    act(() => attachmentStore.add('s1', [{ id: 9001, name: 'extra.txt', size: 1, mediaType: 'text/plain', isImage: false, dataBase64: 'eA==' }]));
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    c.swap(inst('s1'));
    expect(hasAttachment('sent.txt')).toBe(false);
    expect(hasAttachment('extra.txt')).toBe(true);
  });
});

describe('switching session mid-flight', () => {
  it('an ok clears the sending session\'s draft and leaves the new session\'s box alone', async () => {
    // Invariant: the outcome applies to the session the send came from.
    const c = mount(inst('s1'));
    type('from one');
    draftStore.save('s1', { text: 'from one', transcribed: false });
    enter();
    draftStore.save('s2', { text: 'two draft', transcribed: false });
    c.swap(inst('s2'));
    expect(box().value).toBe('two draft');
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    expect(draftStore.load('s1')).toBeFalsy();
    expect(box().value).toBe('two draft');
    expect(draftStore.load('s2')?.text).toBe('two draft');
  });

  it('a refusal leaves the sending session\'s draft in place', async () => {
    // Invariant: a failure never clears the session it came from.
    const c = mount(inst('s1'));
    type('from one');
    draftStore.save('s1', { text: 'from one', transcribed: false });
    enter();
    c.swap(inst('s2'));
    await act(async () => { calls[0].reject(new Error('not connected')); });
    await settle();
    expect(draftStore.load('s1')?.text).toBe('from one');
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});

describe('a prefill mid-flight', () => {
  it('survives the ok ack', async () => {
    // Invariant: an ok never wipes text the send did not carry.
    mount(inst('s1'));
    type('sent text');
    enter();
    act(() => emit('prefill', { text: 'rewound text' }));
    expect(box().value).toBe('rewound text');
    await act(async () => { calls[0].resolve(OK); });
    await settle();
    expect(box().value).toBe('rewound text');
  });
});

describe('the rewrite hold', () => {
  it('disables Send and Enter while rewriteBlocksPrompts is set, and enables them when it lifts', () => {
    // Invariant: the status-frame field gates Send even though the status reads idle.
    const c = mount(inst('s1', { rewriteBlocksPrompts: true }));
    type('wait');
    expect(sendBtn().disabled).toBe(true);
    enter();
    expect(sent).toHaveLength(0);
    c.swap(inst('s1', { rewriteBlocksPrompts: false }));
    expect(sendBtn().disabled).toBe(false);
    enter();
    expect(sent).toHaveLength(1);
  });
});
