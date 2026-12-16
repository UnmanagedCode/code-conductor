// What counts as a selection to refer to: text inside the transcript pane, every range of it.

export type ScopedSelection = { text: string; ranges: Range[] };

/** The selection, if it is non-empty, not whitespace only, and every range starts and ends inside `scope`. A range is contiguous, so its endpoints inside is the whole range inside. */
export function scopedSelection(sel: Selection | null, scope: Element): ScopedSelection | null {
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const ranges: Range[] = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i);
    if (!scope.contains(r.startContainer) || !scope.contains(r.endContainer)) return null;
    ranges.push(r);
  }
  const text = sel.toString();
  return text.trim() === '' ? null : { text, ranges };
}

/** Whether two range lists have the same endpoints. */
export function sameRanges(a: readonly Range[], b: readonly Range[]): boolean {
  return a.length === b.length && a.every((r, i) =>
    r.startContainer === b[i].startContainer && r.startOffset === b[i].startOffset
    && r.endContainer === b[i].endContainer && r.endOffset === b[i].endOffset);
}

/** The one gate for showing and pressing: `target` only while the session is eligible and is the one the target was captured for. */
export function liveTarget<T extends { sessionId: string }>(target: T | null, eligible: boolean, sessionId: string | null): T | null {
  return target && eligible && target.sessionId === sessionId ? target : null;
}
