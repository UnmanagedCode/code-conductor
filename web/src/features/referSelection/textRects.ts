// The line rects of a selection, measured from its selected text alone: `Range.getClientRects()` on the whole range also
// returns the border box of every element it encloses (a table cell, a list item), which is not a line of text.
import type { Rect } from './placement';

export const rectOf = (r: Rect): Rect => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/**
 * One rect per line box of each selected text node. An element wholly above or below `band` is not descended into, so a
 * very long selection costs what is on screen, not what is selected.
 */
export function textRects(ranges: readonly Range[], band: { top: number; bottom: number }): Rect[] {
  const out: Rect[] = [];
  for (const range of ranges) {
    const part = document.createRange();
    const visit = (node: Node) => {
      if (node instanceof Text) {
        if (!range.intersectsNode(node)) return;
        part.setStart(node, node === range.startContainer ? range.startOffset : 0);
        part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
        for (const r of part.getClientRects()) out.push(rectOf(r));
        return;
      }
      if (node instanceof Element) {
        const box = node.getBoundingClientRect();
        // A box with no height can still have content laid out (`display: contents`).
        if (box.height > 0 && (box.bottom <= band.top || box.top >= band.bottom)) return;
      }
      for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
    };
    visit(range.commonAncestorContainer);
  }
  return out;
}
