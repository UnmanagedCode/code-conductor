// The dock's back stack as a pure store: its bound, the pop's skip over unlisted origins, and the Back target rule.
import { beforeEach, describe, expect, it } from 'vitest';
import { backTarget, clearDockBack, DOCK_BACK_LIMIT, dockBackStore, popDockBack, pushDockBack } from './dockBack';

const o = (id: string, subpath = '/') => ({ id, subpath });

beforeEach(() => { clearDockBack(); });

describe('the stack', () => {
  // Pins: a push keeps the newest entry last, and past DOCK_BACK_LIMIT the oldest entries are dropped.
  it('keeps the newest entries up to the bound', () => {
    for (let i = 0; i < DOCK_BACK_LIMIT + 3; i++) pushDockBack(o(`p${i}`));
    const { stack } = dockBackStore.get();
    expect(stack).toHaveLength(DOCK_BACK_LIMIT);
    expect(stack[0].id).toBe('p3');
    expect(stack.at(-1)!.id).toBe(`p${DOCK_BACK_LIMIT + 2}`);
  });

  // Pins: a pop returns the newest listed entry, dropping it and every unlisted entry above it while keeping the ones below.
  it('pop skips unlisted entries above the one it returns', () => {
    for (const id of ['a', 'b', 'c', 'd']) pushDockBack(o(id, `/${id}`));
    expect(popDockBack((id) => id === 'b' || id === 'a')).toEqual(o('b', '/b'));
    expect(dockBackStore.get().stack).toEqual([o('a', '/a')]);
  });

  // Pins: with no listed entry a pop returns null and leaves the stack as it was, so a catalog blip never wipes it.
  it('pop with nothing listed leaves the stack unchanged', () => {
    pushDockBack(o('a'));
    pushDockBack(o('b'));
    const before = dockBackStore.get().stack;
    expect(popDockBack(() => false)).toBeNull();
    expect(dockBackStore.get().stack).toEqual(before);
  });
});

describe('backTarget', () => {
  const stack = [o('a'), o('b'), o('c')];
  // Pins: the full view names the entry's origin when listed and not the shown plugin; beside the session the newest listed stack entry; each mode ignores the other's source.
  it.each([
    ['full: a listed origin', { full: true, viewId: 'x', from: 'a', stack: [], listed: ['a', 'x'] }, 'a'],
    ['full: an unlisted origin', { full: true, viewId: 'x', from: 'a', stack: [], listed: ['x'] }, null],
    ['full: the origin is the shown plugin', { full: true, viewId: 'a', from: 'a', stack: [], listed: ['a'] }, null],
    ['full: no origin', { full: true, viewId: 'x', from: null, stack: [], listed: ['x'] }, null],
    ['full: ignores the stack', { full: true, viewId: 'x', from: null, stack, listed: ['a', 'b', 'c'] }, null],
    ['beside: newest listed', { full: false, viewId: null, from: null, stack, listed: ['a', 'b', 'c'] }, 'c'],
    ['beside: skips an unlisted newest', { full: false, viewId: null, from: null, stack, listed: ['a', 'b'] }, 'b'],
    ['beside: none listed', { full: false, viewId: null, from: null, stack, listed: [] }, null],
    ['beside: ignores the origin', { full: false, viewId: null, from: 'a', stack: [], listed: ['a'] }, null],
  ])('%s', (_n, input, want) => {
    expect(backTarget(input)).toBe(want);
  });
});
