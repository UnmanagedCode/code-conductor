// Focus the prompt box after the user picks a session — never on a passive
// selection (page-load restore, back/forward), on a touch-primary device (the
// keyboard would cover the transcript), behind an open modal, or while the user
// is typing in another text field. A press on Refer to selection focuses it
// under the same rules.

import { isTextEntry, TOUCH_QUERY } from '@/lib/textEntry';

const MODAL_SELECTOR = '[role="dialog"][data-state="open"], [aria-modal="true"]:not([hidden]), dialog[open]';

/** The composer's text box, when one is in the page. */
export const promptBox = () => document.getElementById('composer-input') as HTMLTextAreaElement | null;

/** True when the rules let it focus `prompt` and it now has the focus. */
export function focusPromptAfterSelect(userGesture: unknown, prompt: HTMLTextAreaElement | null, { win = window, doc = document } = {}): boolean {
  if (userGesture !== true || !prompt || prompt.disabled) return false;
  if (win.matchMedia(TOUCH_QUERY).matches) return false;
  if (doc.querySelector(MODAL_SELECTOR)) return false;
  const active = doc.activeElement;
  if (active !== prompt && isTextEntry(active)) return false;
  prompt.focus();
  return doc.activeElement === prompt;
}
