// What gets measured for a selection. happy-dom lays nothing out, so the rects and element boxes are stubbed and the
// assertions are on which text is measured.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textRects } from './textRects';

const BAND = { top: 0, bottom: 600 };
let measured: string[];

beforeEach(() => {
  measured = [];
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    measured.push(this.toString());
    return [{ left: 1, top: 2, right: 3, bottom: 4 }] as unknown as DOMRectList;
  });
  // An element's box is its `data-box="top,bottom"`; without one it has no height.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const [top, bottom] = (this.getAttribute('data-box') ?? '0,0').split(',').map(Number);
    return { left: 0, right: 100, top, bottom, width: 100, height: bottom - top } as DOMRect;
  });
});
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

const text = (selector: string) => document.querySelector(selector)!.firstChild as Text;
function range(from: Node, fromAt: number, to: Node, toAt: number): Range {
  const r = document.createRange();
  r.setStart(from, fromAt);
  r.setEnd(to, toAt);
  return r;
}

describe('textRects', () => {
  // Invariant: only selected text is measured, clipped to the range's ends; an enclosed element adds no rect of its own.
  it('measures the selected part of each text node and nothing else', () => {
    document.body.innerHTML = '<div><p id="a">hello </p><table><tbody><tr><td id="b">middle</td></tr></tbody></table><p id="c">world</p><p id="d">after</p></div>';
    const rects = textRects([range(text('#a'), 2, text('#c'), 3)], BAND);
    expect(measured).toEqual(['llo ', 'middle', 'wor']);
    expect(rects).toHaveLength(3);
  });

  // Invariant: a range within one text node measures exactly its own characters.
  it('measures a range inside one text node', () => {
    document.body.innerHTML = '<p id="a">hello world</p>';
    textRects([range(text('#a'), 6, text('#a'), 9)], BAND);
    expect(measured).toEqual(['wor']);
  });

  // Invariant: text under an element wholly above or below the band is not measured; one straddling an edge is.
  it('skips what is off screen', () => {
    document.body.innerHTML = '<div id="all"><p data-box="-100,0">above</p><p data-box="-10,10">top edge</p><p data-box="590,620">bottom edge</p><p data-box="600,700">below</p></div>';
    const all = document.querySelector('#all')!;
    textRects([range(all, 0, all, all.childNodes.length)], BAND);
    expect(measured).toEqual(['top edge', 'bottom edge']);
  });

  // Invariant: a box with no height does not hide its content.
  it('descends into an element with no height', () => {
    document.body.innerHTML = '<div id="all"><div data-box="900,900"><p id="a">inside</p></div></div>';
    const all = document.querySelector('#all')!;
    textRects([range(all, 0, all, 1)], BAND);
    expect(measured).toEqual(['inside']);
  });
});
