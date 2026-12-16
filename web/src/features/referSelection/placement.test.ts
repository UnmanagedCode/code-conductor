// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { REFER_EDGE_MARGIN_PX, REFER_GAP_PX, REFER_TOUCH_GAP_PX, placeReferButton, type Rect } from './placement';

const bounds: Rect = { left: 0, top: 0, right: 400, bottom: 600 };
const button = { width: 120, height: 32 };
const line = (left: number, top: number, right: number): Rect => ({ left, top, right, bottom: top + 20 });
const place = (lines: Rect[], over: Partial<{ bounds: Rect; gap: number }> = {}) =>
  placeReferButton({ lines, bounds: over.bounds ?? bounds, button, gap: over.gap ?? REFER_GAP_PX, margin: REFER_EDGE_MARGIN_PX });
const box = (p: { left: number; top: number }): Rect => ({ left: p.left, top: p.top, right: p.left + button.width, bottom: p.top + button.height });
const overlaps = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const inside = (r: Rect, b: Rect) => r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom;

describe('placeReferButton', () => {
  // Invariant: with room below, the button goes below the last line and covers no selected line.
  it('goes below the last line of a mid-pane selection and touches no line', () => {
    const lines = [line(50, 200, 300), line(20, 220, 180)];
    const p = place(lines)!;
    expect(p.top).toBeGreaterThanOrEqual(240);
    for (const l of lines) expect(overlaps(box(p), l)).toBe(false);
  });

  // Invariant: with no room below, it flips above the first line and still covers no line.
  it('flips above the first line when nothing fits below', () => {
    const lines = [line(50, 540, 300), line(20, 560, 180)];
    const p = place(lines)!;
    expect(box(p).bottom).toBeLessThanOrEqual(540);
    for (const l of lines) expect(overlaps(box(p), l)).toBe(false);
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
    expect(p.top).toBeGreaterThanOrEqual(120);
    expect(inside(box(p), bounds)).toBe(true);
  });

  // Invariant: a selection filling the pane puts the button on the pane's bottom edge, inside the bounds.
  it('falls back to the bottom edge when the selection fills the pane', () => {
    const p = place([line(50, -10, 300), line(50, 300, 300), line(50, 590, 300)])!;
    expect(box(p).bottom).toBe(bounds.bottom);
    expect(inside(box(p), bounds)).toBe(true);
  });

  // Invariant: a touch selection leaves more room than a mouse one, for the platform's handle.
  it('uses a larger gap for touch', () => {
    expect(REFER_TOUCH_GAP_PX).toBeGreaterThan(REFER_GAP_PX);
    const lines = [line(50, 200, 300)];
    const mouse = place(lines, { gap: REFER_GAP_PX })!;
    const touch = place(lines, { gap: REFER_TOUCH_GAP_PX })!;
    expect(touch.top - mouse.top).toBe(REFER_TOUCH_GAP_PX - REFER_GAP_PX);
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

  // Invariant: with the first line scrolled out and the last at the bottom edge, the button goes above the first VISIBLE line,
  // neither via the off-screen line nor the bottom-edge fallback.
  it('flips above the first visible line when the first line is off-screen', () => {
    const lines = [line(50, -50, 300), line(50, 560, 300), line(50, 578, 300)];
    const p = place(lines)!;
    expect(p.top).toBe(560 - REFER_GAP_PX - button.height);
    expect(p.top).not.toBe(bounds.bottom - button.height);
  });
});
