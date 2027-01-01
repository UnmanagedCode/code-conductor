import * as React from 'react';

/**
 * Keeps the keyboard's place when the focused control is removed by a render, which drops the focus to the page.
 * `remember` names what was focused, and `find` the control that now stands for it. Spread the result on the element
 * around the controls.
 */
export function useKeepFocus<T>(remember: (el: HTMLElement) => T | null, find: (was: T) => HTMLElement | null | undefined) {
  const held = React.useRef<{ el: HTMLElement; was: T } | null>(null);
  React.useLayoutEffect(() => {
    const h = held.current;
    if (!h || h.el.isConnected) return;
    if (document.activeElement && document.activeElement !== document.body) { held.current = null; return; }
    // A control still disabled by the action that is ending does not take the focus; the render that frees it tries again.
    const next = find(h.was);
    next?.focus({ preventScroll: true });
    if (!next) held.current = null;
  });
  return {
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      const was = remember(e.target);
      held.current = was === null ? null : { el: e.target, was };
    },
    // A removal is not a blur to keep: the element is already out of the page, or React has its events off.
    onBlur: (e: React.FocusEvent<HTMLElement>) => { if (e.target.isConnected) held.current = null; },
  };
}
