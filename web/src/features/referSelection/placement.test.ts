// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { REFER_EDGE_MARGIN_PX, REFER_GAP_PX, REFER_TOUCH_GAP_PX, placeReferButton, type Rect } from './placement';

const bounds: Rect = { left: 0, top: 0, right: 400, bottom: 600 };
const button = { width: 120, height: 32 };
const line = (left: number, top: number, right: number): Rect => ({ left, top, right, bottom: top + 20 });
const place = (lines: Rect[], over: Partial<{ bounds: Rect; touch: boolean }> = {}) =>
  placeReferButton({ lines, bounds: over.bounds ?? bounds, button, touch: over.touch ?? false, margin: REFER_EDGE_MARGIN_PX });
const box = (p: { left: number; top: number }): Rect => ({ left: p.left, top: p.top, right: p.left + button.width, bottom: p.top + button.height });
const overlaps = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const inside = (r: Rect, b: Rect) => r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom;

describe('placeReferButton', () => {
  // Invariant: a mouse selection with room above gets the button above the first line, starting where that line starts, over no line.
  it('puts a mouse selection\'s button above the first line, aligned with its start', () => {
    const lines = [line(50, 200, 300), line(20, 220, 180)];
    const p = place(lines)!;
    expect(p).toEqual({ left: 50, top: 200 - REFER_GAP_PX - button.height });
    for (const l of lines) expect(overlaps(box(p), l)).toBe(false);
  });

  // Invariant: the start of a line is its leftmost rect, not the topmost one (an inline box can stand higher mid-line).
  it('aligns with the leftmost rect of the line, not the topmost', () => {
    const inline: Rect = { left: 200, top: 197, right: 260, bottom: 221 };
    expect(place([line(50, 200, 200), inline, line(260, 200, 300)])!.left).toBe(50);
    expect(place([line(50, 20, 200), { ...inline, top: 17, bottom: 41 }])!.left).toBe(50);
  });

  // Invariant: a neighbouring line starting further left does not move the button, even where tightly set lines' boxes overlap.
  it('ignores the start of a second line', () => {
    expect(place([line(150, 200, 300), line(20, 218, 180)])!.left).toBe(150);
  });

  // Invariant: with no room above, the button goes below the last line, aligned with that line's start.
  it('goes below the last line when nothing fits above', () => {
    const lines = [line(150, 10, 300), line(20, 30, 180)];
    const p = place(lines)!;
    expect(p).toEqual({ left: 20, top: 50 + REFER_GAP_PX });
    for (const l of lines) expect(overlaps(box(p), l)).toBe(false);
  });

  // Invariant: a mouse selection starting near either edge keeps the button inside both margins.
  it('clamps a mouse selection\'s start inside the margins', () => {
    expect(place([line(390, 200, 399)])!.left).toBe(bounds.right - REFER_EDGE_MARGIN_PX - button.width);
    expect(place([line(2, 200, 100)])!.left).toBe(bounds.left + REFER_EDGE_MARGIN_PX);
  });

  // Invariant: a mouse selection whose first line is scrolled out is placed from the first VISIBLE line.
  it('places from the first visible line when the first line is scrolled out', () => {
    expect(place([line(20, -50, 300), line(90, 100, 300)])).toEqual({ left: 90, top: 100 - REFER_GAP_PX - button.height });
  });

  // Invariant: a touch selection gets the button below the last line by the touch gap, centred on that line's end.
  it('puts a touch selection\'s button below, centred on the last line\'s end', () => {
    expect(REFER_TOUCH_GAP_PX).toBeGreaterThan(REFER_GAP_PX);
    const p = place([line(50, 200, 300), line(20, 220, 180)], { touch: true });
    expect(p).toEqual({ left: 180 - button.width / 2, top: 240 + REFER_TOUCH_GAP_PX });
  });

  // Invariant: a touch selection with no room below gets the button above the first visible line, centred on its start.
  it('flips a touch selection\'s button above the first visible line when nothing fits below', () => {
    const p = place([line(10, -50, 300), line(150, 540, 300), line(20, 560, 180)], { touch: true });
    expect(p).toEqual({ left: 150 - button.width / 2, top: 540 - REFER_TOUCH_GAP_PX - button.height });
  });

  // Invariant: a line ending at the pane's edge cannot push the button out of the bounds.
  it('clamps horizontally inside the bounds at a narrow width', () => {
    const narrow: Rect = { left: 0, top: 0, right: 200, bottom: 600 };
    for (const lines of [[line(100, 100, 200)], [line(0, 100, 30)]]) {
      const p = place(lines, { bounds: narrow })!;
      expect(inside(box(p), narrow)).toBe(true);
      expect(p.left).toBeGreaterThanOrEqual(narrow.left + REFER_EDGE_MARGIN_PX);
      expect(box(p).right).toBeLessThanOrEqual(narrow.right - REFER_EDGE_MARGIN_PX);
    }
  });

  // Invariant: bounds already narrowed by the visual viewport are the limit, not the pane's own rect.
  it('stays inside bounds that start away from the origin', () => {
    const vv: Rect = { left: 60, top: 100, right: 300, bottom: 400 };
    const p = place([line(250, 300, 300)], { bounds: vv })!;
    expect(inside(box(p), vv)).toBe(true);
  });

  // Invariant: a selection with no rect in the bounds has nowhere to show the button.
  it('returns null when every line is outside the bounds', () => {
    expect(place([line(50, -100, 300), line(50, 700, 300)])).toBeNull();
    expect(place([])).toBeNull();
  });

  // Invariant: only the visible lines place the button: a scrolled-off first line does not pull it out of view.
  it('ignores lines scrolled out of the bounds', () => {
    const p = place([line(50, -300, 300), line(50, 100, 300)])!;
    expect(inside(box(p), bounds)).toBe(true);
  });

  // Invariant: a selection filling the pane puts the button on the pane's bottom edge, inside the bounds, by mouse or touch.
  it('falls back to the bottom edge when the selection fills the pane', () => {
    for (const touch of [false, true]) {
      const p = place([line(50, -10, 300), line(50, 300, 300), line(50, 590, 300)], { touch })!;
      expect(box(p).bottom).toBe(bounds.bottom);
      expect(inside(box(p), bounds)).toBe(true);
    }
  });

  // Invariant: bounds that cannot hold the button (too narrow with margins, or too short) hide it even with a line inside them;
  // bounds exactly as big as the button still place it.
  it('returns null when the bounds are smaller than the button, with a line inside them', () => {
    const lines = [line(10, 0, 50)];
    const narrow = (right: number): Rect => ({ left: 0, top: 0, right, bottom: 600 });
    const short = (bottom: number): Rect => ({ left: 0, top: 0, right: 400, bottom });
    const minWidth = button.width + 2 * REFER_EDGE_MARGIN_PX;
    expect(place(lines, { bounds: narrow(minWidth - 1) })).toBeNull();
    expect(place(lines, { bounds: narrow(minWidth) })).not.toBeNull();
    expect(place(lines, { bounds: short(button.height - 1) })).toBeNull();
    expect(place(lines, { bounds: short(button.height) })).toEqual({ left: expect.any(Number), top: 0 });
  });

  // Invariant: a line wholly left or right of the bounds (a sideways-scrolled code block) does not place the button.
  it('ignores lines outside the bounds horizontally', () => {
    const pane: Rect = { left: 100, top: 0, right: 500, bottom: 600 };
    for (const off of [line(20, 100, 100), line(500, 100, 620)]) {
      expect(place([off], { bounds: pane })).toBeNull();
      // Above the visible lines in the view, and level with the first of them.
      for (const lines of [[off, line(200, 200, 300)], [{ ...off, top: 200, bottom: 220 }, line(200, 200, 300)]]) {
        expect(place(lines, { bounds: pane })).toEqual({ left: 200, top: 200 - REFER_GAP_PX - button.height });
      }
      // Below the last visible line.
      expect(place([line(200, 20, 300), { ...off, top: 300, bottom: 320 }], { bounds: pane })).toEqual({ left: 200, top: 40 + REFER_GAP_PX });
    }
  });

  // Invariant: a rect is on a line's row whichever of the two boxes is the taller, even with the taller one's midline
  // past the other box, so it counts towards where the line starts.
  it('counts a rect on the same line whichever box is the taller', () => {
    const higher: Rect = { left: 300, top: 200, right: 360, bottom: 220 };
    const tallerBelow: Rect = { left: 50, top: 202, right: 300, bottom: 260 };
    expect(place([higher, tallerBelow])!.left).toBe(50);
    const tall: Rect = { left: 300, top: 200, right: 360, bottom: 260 };
    const shortAbove: Rect = { left: 50, top: 202, right: 300, bottom: 222 };
    expect(place([tall, shortAbove])!.left).toBe(50);
  });

  // Invariant: an empty rect, as measured at a paragraph's end right of its text, places nothing: the button goes by the
  // words below it, mouse or touch.
  it('ignores an empty first rect', () => {
    const wide: Rect = { left: 0, top: 0, right: 1200, bottom: 900 };
    const lines: Rect[] = [{ left: 845, top: 250, right: 845, bottom: 269 }, { left: 348, top: 282, right: 498, bottom: 301 }];
    expect(place(lines, { bounds: wide })).toEqual({ left: 348, top: 282 - REFER_GAP_PX - button.height });
    // Touch, with no room below: above the first line that has text, centred on its start.
    const low = { ...wide, bottom: 320 };
    expect(place(lines, { bounds: low, touch: true })).toEqual({ left: 348 - button.width / 2, top: 282 - REFER_TOUCH_GAP_PX - button.height });
  });

  // Invariant: an empty rect below the last selected words does not move the button that goes under them.
  it('ignores an empty last rect', () => {
    const lines: Rect[] = [line(50, 10, 300), { left: 20, top: 40, right: 20, bottom: 60 }];
    expect(place(lines)).toEqual({ left: 50, top: 30 + REFER_GAP_PX });
    expect(place(lines, { touch: true })).toEqual({ left: 300 - button.width / 2, top: 30 + REFER_TOUCH_GAP_PX });
  });

  // Invariant: an empty rect further left on a line is not that line's start.
  it('ignores an empty rect when finding a line\'s start', () => {
    expect(place([line(150, 200, 300), { left: 20, top: 200, right: 20, bottom: 220 }])!.left).toBe(150);
  });

  // Invariant: a selection with only empty rects has nowhere to show the button.
  it('returns null when every rect is empty', () => {
    for (const touch of [false, true]) {
      expect(place([{ left: 100, top: 200, right: 100, bottom: 220 }, { left: 50, top: 240, right: 90, bottom: 240 }], { touch })).toBeNull();
    }
  });
});
