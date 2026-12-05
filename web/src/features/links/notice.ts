// The toast an `#open` link shows when nothing opens it: the link's label is
// copied to the clipboard, and the current view is never touched.
import { copyToClipboard } from '@/components/CopyButton';
import { toast } from '@/ui/feedback';

export async function notifyUnopened(label: string, reason: string): Promise<void> {
  const copied = await copyToClipboard(label).then(() => true, () => false);
  toast.warning(label, `${reason} · ${copied ? 'copied' : 'copy failed'}`);
}
