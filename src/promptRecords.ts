// The blocks cc writes beside a prompt's own text on one CLI line: who wrote it
// (src/promptAuthor.ts) and which chat widgets it answers (shared/widget.ts).
// They are bookkeeping, never the person's words: a reader taking a user line's
// text blocks as prose skips them through here, so a new record is one edit.
// Imports nothing of the parser: src/parser.ts reads the records through this module.

import { parseWidgetReplyBlock, WIDGET_REPLY_MARKER, type WidgetReply } from '../shared/widget.ts';
import { parseAuthorMarker, stripAuthorMarker } from './promptAuthor.ts';

// True when a single text block is the mid-turn annotation prepended by
// Instance.prompt() when a message arrives while a worker is in-flight.
// Matched by shape (system-reminder wrapper + 'mid-turn' token), not by
// exact string, so minor wording tweaks don't silently break filtering.
export function isMidTurnNoteContent(text: unknown): boolean {
  return typeof text === 'string'
    && text.startsWith('<system-reminder>')
    && text.includes('mid-turn')
    && text.trimEnd().endsWith('</system-reminder>');
}

const textAt = (blocks: readonly unknown[], i: number): unknown => {
  const b = blocks[i] as { type?: unknown; text?: unknown } | null | undefined;
  return b && typeof b === 'object' && b.type === 'text' ? b.text : undefined;
};

/**
 * The replies the widget-reply record at `blocks[i]` holds, or null. cc writes the record beside the
 * prompt text it names, so one with no text before it (a sub-agent's prompt, a skill's body) is someone's words.
 */
export function widgetRepliesAt(blocks: readonly unknown[], i: number): WidgetReply[] | null {
  return typeof textAt(blocks, i - 1) === 'string' ? parseWidgetReplyBlock(textAt(blocks, i)) : null;
}

/** Whether `blocks[i]` is the prompt text a record right after it names: words as sent, even where they read as one of cc's own markers. */
export function isWidgetReplyText(blocks: readonly unknown[], i: number): boolean {
  return widgetRepliesAt(blocks, i + 1) !== null && (i === 0 || isMidTurnNoteContent(textAt(blocks, i - 1)));
}

export const holdsWidgetReply = (blocks: readonly unknown[]): boolean => blocks.some((_, i) => widgetRepliesAt(blocks, i) !== null);

// Whether `blocks[i]` is such a record. Its neighbours count: a widget's reply may itself read as one.
export function isPromptRecordAt(blocks: readonly unknown[], i: number): boolean {
  if (isWidgetReplyText(blocks, i)) return false;
  return parseAuthorMarker((blocks[i] as { text?: unknown } | null)?.text) !== null || widgetRepliesAt(blocks, i) !== null;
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
