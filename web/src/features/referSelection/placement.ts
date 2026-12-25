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
  /** The selected text's client rects, one per line box of each text node. */
  lines: readonly Rect[];
  /** Where the button may be: the transcript pane intersected with the visual viewport. */
  bounds: Rect;
  button: Size;
  /** A touch selection: the button goes below first, further off and centred, clear of the platform's selection menu and handles. */
  touch: boolean;
  margin: number;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

const holdsMid = (a: Rect, b: Rect) => { const mid = (a.top + a.bottom) / 2; return mid > b.top && mid < b.bottom; };
/** The leftmost edge on `rect`'s line: an inline box (a `code` span) can sit higher than the text beside it. */
const lineStart = (rects: readonly Rect[], rect: Rect) => Math.min(...rects.filter((r) => holdsMid(r, rect) || holdsMid(rect, r)).map((r) => r.left));

/**
 * The button's top-left, or null when no non-empty rect of the selection is inside `bounds` or the bounds cannot hold the button
 * (narrower than it plus both margins, or shorter than it). Mouse and keyboard: above the first visible line, else below
 * the last, starting where the selection starts on that line. Touch: below the last visible line centred on its end,
 * else above the first centred on its start. When the selection fills the bounds vertically, the button sits on the
 * bounds' bottom edge (the one case it covers selected text: nowhere is free).
 */
export function placeReferButton({ lines, bounds, button, touch, margin }: PlaceInput): { left: number; top: number } | null {
  if (bounds.right - bounds.left < button.width + 2 * margin || bounds.bottom - bounds.top < button.height) return null;
  // An empty rect (from a range starting or ending where a line has no selected character) highlights nothing and places nothing.
  const visible = lines.filter((r) => r.right > r.left && r.bottom > r.top && r.bottom > bounds.top && r.top < bounds.bottom && r.right > bounds.left && r.left < bounds.right);
  if (visible.length === 0) return null;
  const first = visible.reduce((a, b) => (b.top < a.top ? b : a));
  const last = visible.reduce((a, b) => (b.bottom > a.bottom ? b : a));
  const gap = touch ? REFER_TOUCH_GAP_PX : REFER_GAP_PX;
  const inBounds = (left: number) => clamp(left, bounds.left + margin, bounds.right - margin - button.width);
  const below = { left: inBounds(touch ? last.right - button.width / 2 : lineStart(visible, last)), top: last.bottom + gap };
  const above = { left: inBounds(touch ? first.left - button.width / 2 : lineStart(visible, first)), top: first.top - gap - button.height };
  const fits = (p: { top: number }) => p.top >= bounds.top && p.top + button.height <= bounds.bottom;
  return (touch ? [below, above] : [above, below]).find(fits) ?? { left: below.left, top: bounds.bottom - button.height };
}
