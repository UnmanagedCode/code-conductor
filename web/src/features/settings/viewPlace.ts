/** What is at the top of a scrolling view, and how far from its edge; null while it shows its start. */
export type ViewPlace = { el: Element; offset: number } | null;

const edgeOf = (scroller: Element) => scroller.getBoundingClientRect().top;

/** Where `scroller` stands among `blocks`, which are in reading order. */
export function placeIn(scroller: Element, blocks: Element[]): ViewPlace {
  const edge = edgeOf(scroller);
  if (!blocks.length || blocks[0].getBoundingClientRect().top >= edge) return null;
  // A block that begins in view keeps its place best: one cut by the edge can change its height.
  const el = blocks.find((b) => b.getBoundingClientRect().top >= edge) ?? blocks[blocks.length - 1];
  return { el, offset: el.getBoundingClientRect().top - edge };
}

// The parts of a plugin's details that can hold the place. The strip sticks to the top, so it cannot.
const BLOCKS = ['h1', 'h2', 'h3', 'h4', 'p', 'li', 'img', 'pre', 'dt', 'button'].map((t) => `${t}:not([data-plugin-strip] *)`).join();
/** Where `scroller` stands in a plugin's details. */
export const placeInDetails = (scroller: Element, details: Element): ViewPlace => placeIn(scroller, Array.from(details.querySelectorAll(BLOCKS)));

/** Scrolls `scroller`, which may be another element than the one the place was read from, to show that place. */
export function showPlace(scroller: Element, place: ViewPlace): void {
  if (!place) scroller.scrollTop = 0;
  else if (place.el.isConnected) scroller.scrollTop += place.el.getBoundingClientRect().top - edgeOf(scroller) - place.offset;
}
