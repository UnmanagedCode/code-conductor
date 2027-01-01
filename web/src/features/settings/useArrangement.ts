import * as React from 'react';
import { useSettingsHost } from './settingsHost';
import { placeInDetails, showPlace, type ViewPlace } from './viewPlace';

/** How a plugin's facts and its info page lie: the facts in a column of their own, or stacked with one of the two first. */
export type Arrangement = 'column' | 'facts-first' | 'info-first';

/** The width of the details from which the facts have a column of their own. */
const COLUMN_MIN_PX = 896;

/**
 * The arrangement for the width of `details` and for whether the plugin is installed. The two parts are in the page in
 * the order they show, so a change moves them; what was being read then stays where it was in the view.
 */
export function useArrangement(details: React.RefObject<HTMLElement | null>, installed: boolean): Arrangement {
  const host = useSettingsHost();
  const stacked = installed ? 'facts-first' : 'info-first';
  const [wanted, setWanted] = React.useState<Arrangement>(stacked);
  const [shown, setShown] = React.useState<Arrangement>(stacked);
  const moving = React.useRef<{ scroller: Element; place: ViewPlace } | null>(null);
  // Measured after every render, never in the observer: while the window grows, the details can be wide for the moment
  // before the list takes its place beside them.
  const [, renderAgain] = React.useReducer((n: number) => n + 1, 0);
  React.useLayoutEffect(() => { setWanted(details.current!.clientWidth >= COLUMN_MIN_PX ? 'column' : stacked); });
  React.useLayoutEffect(() => {
    const observer = new ResizeObserver(renderAgain);
    observer.observe(details.current!);
    return () => observer.disconnect();
  }, [details]);
  // A render after the one that asked for it: the page around may have scrolled in that one, to keep the same place.
  React.useLayoutEffect(() => {
    if (wanted === shown) return;
    const scroller = details.current!.closest('[data-plugin-frame]') ?? host.scroller.current;
    moving.current = scroller && { scroller, place: placeInDetails(scroller, details.current!) };
    setShown(wanted);
    // Only a new wish moves the parts.
  }, [wanted]);
  React.useLayoutEffect(() => {
    const { scroller, place } = moving.current ?? {};
    moving.current = null;
    if (scroller && place) showPlace(scroller, place);
  }, [shown]);
  return shown;
}
