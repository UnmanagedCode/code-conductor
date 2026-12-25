// The floating "Refer to selection" button beside a text selection in the live session's transcript.
// Selection state comes from `document` `selectionchange` (mouse, keyboard and touch handles alike); the
// button is absolute inside the transcript wrapper, never fixed (the iOS shell is translated).
import * as React from 'react';
import { QuoteIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useStore } from '@/state/createStore';
import { appStore, activeInstance } from '@/state/app';
import { useSessionViewOnly } from '@/state/viewOnly';
import { isLiveStatus } from '@shared/conductors';
import { focusPromptAfterSelect, promptBox } from '@/features/session/promptFocus';
import { REFER_EDGE_MARGIN_PX, placeReferButton, type Rect } from './placement';
import { liveTarget, sameRanges, scopedSelection } from './scope';
import { referSelection } from './refer';

/** What the button was shown for: captured when it appears, so a press that clears the selection still sends it. */
type Target = { text: string; sessionId: string; ranges: Range[]; touch: boolean };

const rectOf = (r: { left: number; top: number; right: number; bottom: number }): Rect => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/**
 * Where the button may be: the scroll pane's content box (a classic scrollbar's track is outside it), narrowed to the
 * visual viewport (pinch zoom, the soft keyboard) and below the sticky pinned prompt while that is shown.
 */
function boundsOf(pane: HTMLElement, wrapper: Element): Rect {
  const p = rectOf(pane.getBoundingClientRect());
  const left = p.left + pane.clientLeft;
  const top = p.top + pane.clientTop;
  const vv = window.visualViewport;
  const v: Rect = vv
    ? { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
    : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const pin = wrapper.querySelector<HTMLElement>('[data-pinned-prompt]');
  const pinBottom = pin && !pin.hidden ? pin.getBoundingClientRect().bottom : -Infinity;
  return {
    left: Math.max(left, v.left),
    top: Math.max(top, v.top, pinBottom),
    right: Math.min(left + pane.clientWidth, v.right),
    bottom: Math.min(top + pane.clientHeight, v.bottom),
  };
}

export function ReferSelection({ pane }: { pane: React.RefObject<HTMLElement | null> }) {
  const inst = useStore(appStore, activeInstance);
  const sessionId = inst?.sessionId ?? null;
  const viewOnly = useSessionViewOnly(sessionId);
  const eligible = !!sessionId && !inst?.ended && isLiveStatus(inst?.status) && !viewOnly;

  const [target, setTarget] = React.useState<Target | null>(null);
  const [pos, setPos] = React.useState<{ left: number; top: number } | null>(null);
  const targetRef = React.useRef<Target | null>(null);
  targetRef.current = target;
  const btnRef = React.useRef<HTMLButtonElement>(null);
  /** A touch press is on the button: a selection change then must not unmount it before its `click`. */
  const pressing = React.useRef(false);
  /** The ranges of the last press: the button stays hidden until the selection's endpoints differ. */
  const pressed = React.useRef<Range[] | null>(null);
  /** The live effect's re-read of the selection, for a refusal that lands after the press. */
  const reread = React.useRef<() => void>(() => {});

  const reposition = React.useCallback(() => {
    const t = targetRef.current;
    const btn = btnRef.current;
    const scroller = pane.current;
    const wrapper = scroller?.parentElement;
    if (!t || !btn || !scroller || !wrapper) return;
    const lines = t.ranges.flatMap((r) => Array.from(r.getClientRects(), rectOf));
    const at = placeReferButton({
      lines,
      bounds: boundsOf(scroller, wrapper),
      button: { width: btn.offsetWidth, height: btn.offsetHeight },
      touch: t.touch,
      margin: REFER_EDGE_MARGIN_PX,
    });
    if (!at) { setTarget(null); return; }
    const origin = wrapper.getBoundingClientRect();
    setPos({ left: at.left - origin.left, top: at.top - origin.top });
  }, [pane]);

  React.useLayoutEffect(() => { reposition(); }, [target, reposition]);

  React.useEffect(() => {
    if (!eligible || !sessionId) return;
    let mouseHeld = false;
    let touch = false;
    let frame = 0;
    let release = 0;
    const onButton = (e: Event) => e.target instanceof Node && !!btnRef.current?.contains(e.target);

    const evaluate = () => {
      if (pressing.current) return;
      const scope = pane.current;
      const sel = scope ? scopedSelection(document.getSelection(), scope) : null;
      if (!sel) { pressed.current = null; setTarget(null); return; }
      if (mouseHeld || (pressed.current && sameRanges(pressed.current, sel.ranges))) { setTarget(null); return; }
      setTarget((prev) => prev && prev.sessionId === sessionId && prev.text === sel.text && sameRanges(prev.ranges, sel.ranges)
        ? prev
        : { text: sel.text, sessionId, ranges: sel.ranges.map((r) => r.cloneRange()), touch });
    };
    // A moved pane or viewport re-places the button; with none shown (the selection had scrolled out) it re-reads the selection, so scrolling back restores it.
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (targetRef.current) reposition(); else evaluate(); });
    };
    const onDown = (e: PointerEvent) => {
      if (onButton(e)) { pressing.current = true; return; }
      touch = e.pointerType !== 'mouse';
      if (!touch) { mouseHeld = true; setTarget(null); }
    };
    const onUp = () => {
      if (mouseHeld) { mouseHeld = false; evaluate(); }
      if (pressing.current) {
        cancelAnimationFrame(release);
        release = requestAnimationFrame(() => { pressing.current = false; evaluate(); });
      }
    };

    reread.current = evaluate;
    // A selection already there when the session becomes eligible counts at once.
    evaluate();
    document.addEventListener('selectionchange', evaluate);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    pane.current?.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);
    const scope = pane.current;
    return () => {
      document.removeEventListener('selectionchange', evaluate);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      scope?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(release);
      pressing.current = false;
      pressed.current = null;
      reread.current = () => {};
      setTarget(null);
    };
  }, [eligible, sessionId, pane, reposition]);

  // The effect's cleanup clears `target` a commit after a gate or session change: this render must not outlive it.
  if (!liveTarget(target, eligible, sessionId)) return null;
  return (
    <Button
      ref={btnRef}
      size="sm"
      variant="secondary"
      className="absolute z-20 select-none border bg-popover text-popover-foreground shadow-lg transition-none hover:bg-accent hover:text-accent-foreground"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
      // A desktop press keeps the selection alive until the click has read it.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        const t = liveTarget(targetRef.current, eligible, sessionId);
        pressing.current = false;
        if (!t) return;
        pressed.current = t.ranges;
        setTarget(null);
        // Focus before the PUT answers, so nothing typed during the round trip is lost.
        const box = promptBox();
        focusPromptAfterSelect(true, box);
        // A range left in the draft would be replaced by the next character typed.
        if (box && document.activeElement === box) box.setSelectionRange(box.selectionEnd, box.selectionEnd);
        void referSelection(t.sessionId, t.text).then((stored) => {
          // Not for a newer press, or a selection since cleared.
          if (stored || pressed.current !== t.ranges) return;
          pressed.current = null;
          reread.current();
        });
      }}
    >
      <QuoteIcon />
      Refer to selection
    </Button>
  );
}
