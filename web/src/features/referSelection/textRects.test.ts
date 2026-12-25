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

// A long run of siblings, as a highlighted script's <pre> holds: node `i` is the line at `i * 10`, 10 high. An empty
// text node has no box.
describe('a long run of siblings', () => {
  const lineOf = (node: Node) => [...node.parentNode!.childNodes].indexOf(node as ChildNode);
  /** The lines measured in any way. */
  let touched: Set<number>;
  let measurements: number;

  beforeEach(() => {
    touched = new Set();
    measurements = 0;
    const touch = (node: Node) => { measurements++; touched.add(lineOf(node)); };
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      touch(this.startContainer);
      const top = lineOf(this.startContainer) * 10;
      return [{ left: 0, top, right: 100, bottom: top + 10 }] as unknown as DOMRectList;
    });
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      touch(this.startContainer);
      const text = this.startContainer as Text;
      const top = lineOf(text) * 10;
      return (text.length ? { top, bottom: top + 10, width: 100, height: 10 } : { top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
    });
  });

  function run(tag: 'pre' | 'div', count: number, textOf = (i: number) => `n${i} `): Element {
    const el = document.body.appendChild(document.createElement(tag));
    for (let i = 0; i < count; i++) el.appendChild(document.createTextNode(textOf(i)));
    return el;
  }
  const all = (el: Element) => range(el, 0, el, el.childNodes.length);
  /** Ten lines on screen, from line `first`. */
  const bandAt = (first: number) => ({ top: first * 10, bottom: first * 10 + 100 });
  const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
  const onScreen = (rects: { top: number; bottom: number }[], band: { top: number; bottom: number }) =>
    rects.filter((r) => r.bottom > band.top && r.top < band.bottom).map((r) => r.top / 10);

  // Invariant: no node outside the range is measured, whether its ends are in text nodes or between children.
  it('never measures a node outside the range', () => {
    for (const tag of ['pre', 'div'] as const) {
      const el = run(tag, 1000);
      for (const [r, from, to] of [
        [range(el.childNodes[500], 1, el.childNodes[504], 2), 500, 505],
        [range(el, 500, el, 505), 500, 505],
        [range(el.childNodes[100], 0, el.childNodes[900], 1), 100, 901],
      ] as const) {
        touched.clear();
        textRects([r], { top: 0, bottom: 100_000 });
        expect([...touched].sort((a, b) => a - b)).toEqual(lines(from, to));
      }
      el.remove();
    }
  });

  // Invariant: in a <pre> the work does not grow with the run, at its top, middle or bottom, and every line on screen is returned.
  it('measures a bounded number of nodes however long the run in a <pre> is', () => {
    for (const count of [1000, 8000]) {
      const el = run('pre', count);
      for (const first of [0, count / 2, count - 10]) {
        measurements = 0;
        const rects = textRects([all(el)], bandAt(first));
        expect(measurements).toBeLessThan(60);
        expect(onScreen(rects, bandAt(first))).toEqual(lines(first, first + 10));
      }
      el.remove();
    }
  });

  // Invariant: nodes with no box of their own do not throw the search off.
  it('finds the lines on screen among nodes with no box', () => {
    const el = run('pre', 1000, (i) => (i % 3 === 0 || (i > 480 && i < 530) ? '' : 'x'));
    for (const first of [0, 470, 525, 990]) {
      const band = bandAt(first);
      const drawn = lines(first, first + 10).filter((i) => (el.childNodes[i] as Text).length > 0);
      expect(onScreen(textRects([all(el)], band), band).filter((i) => drawn.includes(i))).toEqual(drawn);
    }
  });

  // Invariant: in a <pre> every node showing in the band is returned when boxes sharing a line differ in top and bottom,
  // by less than the slack, so positions do not strictly increase: at both edges, wherever the band falls.
  it('returns every node showing at either edge when boxes on a line are of uneven height', () => {
    // Four nodes to a 20px line; every fifth node's box reaches 35px further up and down.
    const boxOf = (i: number) => {
      const out = i % 5 === 2 ? 35 : 0;
      const top = Math.floor(i / 4) * 20;
      return { left: i, right: i + 1, top: top - out, bottom: top + 20 + out, width: 1, height: 20 + 2 * out };
    };
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      return [boxOf(lineOf(this.startContainer))] as unknown as DOMRectList;
    });
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return boxOf(lineOf(this.startContainer)) as DOMRect;
    });
    const el = run('pre', 600);
    const whole = all(el);
    const boxes = lines(0, 600).map(boxOf);
    for (let top = 1000; top < 1200; top++) {
      const band = { top, bottom: top + 100 };
      const returned = new Set(textRects([whole], band).map((r) => r.left));
      const missing = boxes.filter((b) => b.bottom > band.top && b.top < band.bottom && !returned.has(b.left)).map((b) => b.left);
      expect(missing, `band at ${top}`).toEqual([]);
    }
  });

  // Invariant: outside a <pre> siblings may sit in any order (columns side by side), so none is passed over.
  it('measures every node of a run outside a <pre>', () => {
    const el = run('div', 100);
    textRects([all(el)], bandAt(50));
    expect([...touched]).toEqual(lines(0, 100));
  });
});
