// Drag-and-drop for component tests. happy-dom's DataTransfer cannot be handed through testing-library's fireEvent
// (it copies the object's own properties onto a fresh DataTransfer, losing the data and freezing the effect fields),
// so `fireDrag` dispatches the event itself with a stand-in carried as-is: setData/getData over a map, `types`
// listing what is set, and writable effect fields. Pass the same stand-in through every event of one drag.
import { fireEvent } from '@testing-library/react';

export type FakeDataTransfer = ReturnType<typeof fakeDataTransfer>;

export function fakeDataTransfer(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get types() { return [...data.keys()]; },
    setData(type: string, value: string) { data.set(type, value); },
    getData(type: string) { return data.get(type) ?? ''; },
    clearData() { data.clear(); },
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
  };
}

/** Dispatches drag event `type` (dragstart, dragover, drop…) on `el` carrying `dt`; returns false when a handler prevented it. */
export function fireDrag(el: Element, type: string, dt: FakeDataTransfer, init: MouseEventInit = {}): boolean {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(ev, 'dataTransfer', { value: dt });
  return fireEvent(el, ev);
}
