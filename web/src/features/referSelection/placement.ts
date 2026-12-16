// Where the Refer to selection button sits: DOM-free, so the rules are testable on injected rects.
// Rects are in one coordinate space (the viewport's); the caller converts the result.

export type Rect = { left: number; top: number; right: number; bottom: number };
export type Size = { width: number; height: number };

/** Space between the selection's edge line and the button mouse and keyboard selections get. */
export const REFER_GAP_PX = 8;
/** The larger gap after a touch: it keeps the button clear of the platform's selection handle. */
export const REFER_TOUCH_GAP_PX = 28;
/** The button keeps at least this far from the bounds' left and right edges. */
export const REFER_EDGE_MARGIN_PX = 8;

export type PlaceInput = {
  /** The selection's client rects, one per line box. */
  lines: readonly Rect[];
  /** Where the button may be: the transcript pane intersected with the visual viewport. */
  bounds: Rect;
  button: Size;
  gap: number;
  margin: number;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/**
 * The button's top-left, or null when no part of the selection is inside `bounds` or the bounds cannot hold the button
 * (narrower than it plus both margins, or shorter than it). In order: below the last visible
 * line, above the first visible line, and, when the selection fills the bounds vertically, on the bounds' bottom edge
 * (the one case it covers selected text: nowhere is free).
 */
export function placeReferButton({ lines, bounds, button, gap, margin }: PlaceInput): { left: number; top: number } | null {
  if (bounds.right - bounds.left < button.width + 2 * margin || bounds.bottom - bounds.top < button.height) return null;
  const visible = lines.filter((r) => r.bottom > bounds.top && r.top < bounds.bottom && r.right > bounds.left && r.left < bounds.right);
  if (visible.length === 0) return null;
  const first = visible.reduce((a, b) => (b.top < a.top ? b : a));
  const last = visible.reduce((a, b) => (b.bottom > a.bottom ? b : a));
  const leftAt = (centre: number) => clamp(centre - button.width / 2, bounds.left + margin, bounds.right - margin - button.width);

  const below = last.bottom + gap;
  if (below + button.height <= bounds.bottom) return { left: leftAt(last.right), top: below };
  const above = first.top - gap - button.height;
  if (above >= bounds.top) return { left: leftAt(first.left), top: above };
  return { left: leftAt(last.right), top: bounds.bottom - button.height };
}
