// The blocks cc writes beside a prompt's own text on one CLI line: who wrote it
// (src/promptAuthor.ts) and which chat widgets it answers (shared/widget.ts).
// They are bookkeeping, never the person's words: a reader taking a user line's
// text blocks as prose skips them through here, so a new record is one edit.

import { parseWidgetReplyBlock, WIDGET_REPLY_MARKER } from '../shared/widget.ts';
import { parseAuthorMarker, stripAuthorMarker } from './promptAuthor.ts';

export function isPromptRecordBlock(text: unknown): boolean {
  return parseAuthorMarker(text) !== null || parseWidgetReplyBlock(text) !== null;
}

// `text` without its trailing records — for a reader handed a line's blocks
// already joined into one string (the CLI's `last-prompt` record). The CLI cuts
// that string, so a widget record may be incomplete: it goes from its marker on,
// unless nothing stands before it.
export function stripPromptRecords(text: string): string {
  const own = stripAuthorMarker(text);
  const at = own.lastIndexOf(WIDGET_REPLY_MARKER);
  const before = at < 0 ? '' : own.slice(0, at).trimEnd();
  return before || own;
}
