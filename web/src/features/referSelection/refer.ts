// Refer to selection's one action: the selected transcript text becomes the session's pending context chip.
import { putContextChip } from '@/features/composer/contextChipStore';
import { toast } from '@/ui/feedback';

/** The chip's title. The model reads it after `Context:`, so it says the passage is quoted from the model's own conversation. */
export const SELECTION_CHIP_TITLE = 'Selected from this conversation';

/** Replaces `sessionId`'s pending chip with `text`; true when stored. A refusal shows the server's own message. */
export async function referSelection(sessionId: string, text: string): Promise<boolean> {
  try {
    await putContextChip(sessionId, { title: SELECTION_CHIP_TITLE, data: text });
    return true;
  } catch (e) {
    toast.error('Could not refer to the selection', e instanceof Error ? e.message : String(e));
    return false;
  }
}
