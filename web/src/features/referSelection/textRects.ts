// The line rects of a selection, measured from its selected text alone: `Range.getClientRects()` on the whole range also
// returns the border box of every element it encloses (a table cell, a list item), which is not a line of text.
//
// This runs on every scroll frame. Only the nodes between the range's ends are visited, an element wholly above or below
// the band is not descended into, and in a long run of siblings inside a `<pre>` (a highlighted script) the on-screen
// stretch is found by bisection. Elsewhere every sibling in the range costs one box read, or one measurement if text.
import type { Rect } from './placement';

export const rectOf = (r: Rect): Rect => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

type Band = { top: number; bottom: number };

/** A longer run of siblings in a `<pre>` is bisected. */
const BISECT_OVER = 16;
/** How far past the band the bisected stretch reaches: more than boxes sharing a line differ in top or bottom. */
const SLACK_PX = 40;

/** Each ancestor of `end` up to `root`, mapped to its child on the way down to `end`. */
function pathTo(end: Node, root: Node): Map<Node, Node> {
  const path = new Map<Node, Node>();
  for (let n = end; n !== root && n.parentNode; n = n.parentNode) path.set(n.parentNode, n);
  return path;
}

/**
 * The part of `kids[from, to)` that can show in `band`. For inline flow only, where neither tops nor bottoms go back up
 * by more than the slack.
 */
function inBand(kids: NodeListOf<ChildNode>, from: number, to: number, band: Band, probe: Range): [number, number] {
  // An empty text node, or anything not rendered, has no position to compare.
  const boxOf = (node: Node) => {
    if (!(node instanceof Element)) probe.selectNodeContents(node);
    const box = (node instanceof Element ? node : probe).getBoundingClientRect();
    return box.width > 0 || box.height > 0 ? box : null;
  };
  const firstWhere = (lo: number, hi: number, past: (box: DOMRect) => boolean) => {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      let i = mid;
      let box: DOMRect | null = null;
      while (i < hi && !(box = boxOf(kids[i]))) i++;
      if (!box || past(box)) hi = mid;
      else lo = i + 1;
    }
    return lo;
  };
  const start = firstWhere(from, to, (box) => box.bottom > band.top - SLACK_PX);
  return [start, firstWhere(start, to, (box) => box.top >= band.bottom + SLACK_PX)];
}

/** One rect per line box of each selected text node that can show in `band`. */
export function textRects(ranges: readonly Range[], band: Band): Rect[] {
  const out: Rect[] = [];
  for (const range of ranges) {
    const { startContainer, startOffset, endContainer, endOffset, commonAncestorContainer: root } = range;
    const startPath = pathTo(startContainer, root);
    const endPath = pathTo(endContainer, root);
    const part = document.createRange();
    // The DOM's own index of a node, without listing its siblings.
    const indexOf = (node: Node) => { part.setStartBefore(node); return part.startOffset; };
    const visit = (node: Node) => {
      if (node instanceof Text) {
        part.setStart(node, node === startContainer ? startOffset : 0);
        part.setEnd(node, node === endContainer ? endOffset : node.length);
        for (const r of part.getClientRects()) out.push(rectOf(r));
        return;
      }
      if (node instanceof Element) {
        const box = node.getBoundingClientRect();
        // A box with no height can still have content laid out (`display: contents`).
        if (box.height > 0 && (box.bottom <= band.top || box.top >= band.bottom)) return;
      }
      const first = startPath.get(node);
      const last = endPath.get(node);
      let from = node === startContainer ? startOffset : first ? indexOf(first) : 0;
      let to = node === endContainer ? endOffset : last ? indexOf(last) + 1 : node.childNodes.length;
      if (to - from > BISECT_OVER && node instanceof Element && node.closest('pre')) {
        [from, to] = inBand(node.childNodes, from, to, band, part);
      }
      for (let i = from; i < to; i++) visit(node.childNodes[i]);
    };
    visit(root);
  }
  return out;
}
