// A width resized from an edge handle: dragged live, committed on release or
// by the arrow keys (the WAI-ARIA window-splitter pattern), persisted per key.
import * as React from 'react';
import { localStore } from '@shared/pageScope';

/** The edge of the resized box the handle sits on: 'right' grows with +dx (sidebar), 'left' grows with -dx (plugin column). */
export type ResizeEdge = 'left' | 'right';
export const RESIZE_KEY_STEP = 16;
/** The look of an edge handle's strip; callers add the position (`absolute inset-y-0 -left-1`, ...). */
export const RESIZE_HANDLE_CLASS =
  'w-2 cursor-col-resize touch-none outline-none transition-colors hover:bg-primary/20 focus-visible:bg-primary/30 data-[active=true]:bg-primary/30';

export type ResizableWidthOptions = {
  /** The committed width persists here as String(px). */
  storageKey: string;
  /** Floor for stored, dragged and keyed widths. */
  min: number;
  /** Ceiling for dragged and keyed widths, and aria-valuemax; may change every render. */
  max: number;
  /** When nothing (or garbage) is stored. */
  defaultWidth: number;
  edge: ResizeEdge;
  /** The separator's aria-label. */
  label: string;
  /** aria-valuemin reads 0: collapse is a reachable value. */
  collapsible?: boolean;
  /** aria-valuenow reads 0, a drag starts from 0, and the grow key calls onToggle instead of resizing. A function is given the widths, for a caller whose collapse depends on them. */
  collapsed?: boolean | ((w: { preferred: number; width: number }) => boolean);
  /** Pointer release at the unclamped width; false = the caller handled it (a snap), commit nothing. Default: commit. */
  onRelease?: (raw: number) => boolean;
  /** Double-click, Enter, and the grow key while collapsed. Default: remove the key (back to defaultWidth). */
  onToggle?: () => void;
};

function readWidth(key: string, min: number): number | null {
  try {
    const raw = localStore()?.getItem(key);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? Math.max(min, n) : null;
  } catch {
    return null;
  }
}

/** The body flag every edge drag sets: the iframe safeguard and no text selection. */
export function setResizing(on: boolean) {
  document.body.style.userSelect = on ? 'none' : '';
  if (on) document.body.dataset.resizing = '';
  else delete document.body.dataset.resizing;
}

export function useResizableWidth(o: ResizableWidthOptions) {
  const [stored, setStored] = React.useState<number | null>(() => readWidth(o.storageKey, o.min));
  const [live, setLive] = React.useState<number | null>(null);
  const [active, setActive] = React.useState(false);
  const drag = React.useRef<{ startX: number; start: number; raw: number } | null>(null);

  const ceiling = Math.max(o.max, o.min);
  const clamp = (n: number) => Math.min(ceiling, Math.max(o.min, n));
  const preferred = stored ?? Math.max(o.min, o.defaultWidth);
  const width = clamp(preferred);
  const collapsed = typeof o.collapsed === 'function' ? o.collapsed({ preferred, width }) : !!o.collapsed;
  const start = collapsed ? 0 : width;
  const sign = o.edge === 'right' ? 1 : -1;

  const commit = (w: number) => {
    const px = Math.round(w);
    setStored(px);
    try { localStore()?.setItem(o.storageKey, String(px)); } catch { /* private mode */ }
  };
  const reset = () => {
    setStored(null);
    try { localStore()?.removeItem(o.storageKey); } catch { /* ignore */ }
  };
  const toggle = () => (o.onToggle ?? reset)();

  const end = () => {
    const d = drag.current;
    drag.current = null;
    setActive(false);
    setLive(null);
    setResizing(false);
    return d;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    drag.current = { startX: e.clientX, start, raw: start };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    setActive(true);
    setResizing(true);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    d.raw = d.start + sign * (e.clientX - d.startX);
    setLive(clamp(d.raw));
  };
  const onPointerUp = () => {
    const d = end();
    if (d && (o.onRelease?.(d.raw) ?? true)) commit(clamp(d.raw));
  };
  // A cancelled drag (the browser took the pointer) commits nothing; the live width reverts.
  const onPointerCancel = () => { end(); };
  // Capture lost with no pointerup (window blur, an OS drag): revert like a cancel. After a normal release the drag is already over, so this is a no-op.
  const onLostPointerCapture = () => { end(); };

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const grow = o.edge === 'right' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = o.edge === 'right' ? 'ArrowLeft' : 'ArrowRight';
    if (e.key === 'Enter') { e.preventDefault(); toggle(); return; }
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    // Collapsed, the keys only open it (as Enter does), so opening never overwrites the stored width.
    if (collapsed) { if (e.key === grow) toggle(); return; }
    const next = clamp(start + (e.key === grow ? RESIZE_KEY_STEP : -RESIZE_KEY_STEP));
    // A key a limit stops (the shown width would not move) writes nothing, so it cannot overwrite a stored width the limit is hiding.
    if (next !== start) commit(next);
  };

  return {
    preferred,
    width,
    live,
    handleProps: {
      role: 'separator' as const,
      'aria-orientation': 'vertical' as const,
      'aria-label': o.label,
      'aria-valuenow': Math.round(live ?? start),
      'aria-valuemin': o.collapsible ? 0 : o.min,
      'aria-valuemax': Math.round(ceiling),
      tabIndex: 0 as const,
      onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture, onDoubleClick: toggle, onKeyDown,
      'data-active': active,
    },
  };
}
