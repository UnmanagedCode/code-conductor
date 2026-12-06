import * as React from 'react';

// A second spelling of Tailwind's `md` breakpoint, where App.tsx turns the
// drawer into a sidebar column; it must change with any `--breakpoint-md` override.
export const WIDE_QUERY = '(min-width: 48rem)';

/** A touch-first device: its primary pointer is coarse. The one source of that query. */
export const COARSE_QUERY = '(pointer: coarse)';

/**
 * A touch device by its PRIMARY pointer only: a touchscreen laptop with a
 * trackpad is not touch-primary. The one gate for the topic switcher's bottom
 * sheet and for conductor-row drag.
 */
export const TOUCH_PRIMARY_QUERY = '(hover: none) and (pointer: coarse)';

/** Whether the media query matches; re-renders when it starts or stops matching. */
export function useMediaQuery(query: string): boolean {
  const subscribe = React.useCallback((onChange: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return React.useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}
