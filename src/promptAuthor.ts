// Prompt authorship: whether a prompt into a CONDUCTED worker came from the human
// (the web UI) or the conductor (an MCP send), and, on every session, whether a
// plugin wrote it. Recorded in-band so it persists in the session's own CLI jsonl
// — and the quoting that reports the human's prompts back to the conductor (the
// wake notice, send-time `humanPrompts`).
//
// A plugin author has two forms, and the entrance alone picks one: `plugin:<id>`
// for its backend (send_prompt's `plugin`), `plugin-page:<id>` for its page. What
// each means is in shared/promptOrigin.ts. The mark is a label, not protection:
// nothing checks that the plugin exists.
//
// The record is a separate trailing text block holding exactly one author
// marker, appended by Instance.prompt. Its
// own block for the reason MID_TURN_NOTE is (the prefix-safety invariant,
// docs/components/platform.md); LAST so a reader taking a line's first text block as
// "the prompt" keeps reading the prompt. consolidateUserContent (src/parser.ts)
// turns it into `user_echo.author` and drops it from the text. A line without
// one is author unknown: nothing falls back to text shape.

import type { PromptAuthor } from '../shared/uiEvent.ts';
import { isPluginPageAuthor, pluginAuthor } from '../shared/promptOrigin.ts';
import { SLUG_RE } from './identifiers.ts';

const SLUG = SLUG_RE.source.replace(/^\^|\$$/g, '');
const MARKER = String.raw`\[\[cc:author:(human|conductor|plugin(?:-page)?:${SLUG}(?:,${SLUG})*)\]\]\s*$`;
const MARKER_BLOCK = new RegExp(String.raw`^\s*${MARKER}`);
const TRAILING_MARKER = new RegExp(String.raw`\s*${MARKER}`);

export function authorMarkerBlock(author: PromptAuthor): { type: 'text'; text: string } {
  return { type: 'text', text: `[[cc:author:${author}]]` };
}

// The author a text block records, or null when it is not a marker block.
export function parseAuthorMarker(text: unknown): PromptAuthor | null {
  return typeof text === 'string' ? (MARKER_BLOCK.exec(text)?.[1] ?? null) as PromptAuthor | null : null;
}

// `text` without a trailing marker — for a reader handed a marked line's blocks
// already joined into one string (the CLI's `last-prompt` record), whatever the
// separator.
export function stripAuthorMarker(text: string): string {
  return text.replace(TRAILING_MARKER, '');
}

// One CLI line carries one marker, so a coalesced delivery (parked steers, the
// overage queue's combined resume) is the human's if any part was: quoted back,
// the conductor still recognises its own words in it. It is a plugin's only when
// every part is; it then names each plugin once, and is a page's when any part is.
export function combineAuthors(authors: ReadonlyArray<PromptAuthor | undefined>): PromptAuthor | undefined {
  if (authors.includes('human')) return 'human';
  if (authors.includes('conductor')) return 'conductor';
  const ids = authors.map(pluginAuthor);
  if (!ids.length || ids.includes(null)) return undefined;
  const all = [...new Set(ids.flatMap(id => id!.split(',')))].join(',');
  return authors.some(isPluginPageAuthor) ? `plugin-page:${all}` : `plugin:${all}`;
}

// Per quoted prompt, in code points; and how many of the most recent are quoted.
export const HUMAN_PROMPT_QUOTE_MAX_CHARS = 500;
export const HUMAN_PROMPT_QUOTE_MAX_COUNT = 3;

const HUMAN_NOTICE = 'The user prompted this worker directly since your last wake — not your brief. '
  + 'Treat their words as the user\'s instruction to it; don\'t re-steer over them without checking '
  + 'with the user. Their message(s), oldest first:';

// The quote cut: per prompt in code points, and how many of the most recent.
export interface HumanPromptQuote { maxChars: number; maxCount: number }
const DEFAULT_QUOTE: HumanPromptQuote = { maxChars: HUMAN_PROMPT_QUOTE_MAX_CHARS, maxCount: HUMAN_PROMPT_QUOTE_MAX_COUNT };

function cutPrompt(text: string, maxChars: number): string {
  const cps = Array.from(text);
  if (cps.length <= maxChars) return text;
  return `${cps.slice(0, maxChars).join('')}… `
    + `[+${cps.length - maxChars} chars — get_transcript has it in full]`;
}

function selectPrompts(texts: readonly string[], { maxChars, maxCount }: HumanPromptQuote = DEFAULT_QUOTE): { omitted: number; kept: string[] } {
  return {
    omitted: Math.max(0, texts.length - maxCount),
    kept: texts.slice(-maxCount).map(t => cutPrompt(t, maxChars)),
  };
}

const omissionLine = (n: number): string =>
  `(${n} earlier user message(s) not shown — get_transcript has them)`;

// The prompts as the send-time `humanPrompts` field carries them: oldest first,
// each cut, led by an omission entry when older ones were dropped. A null
// `quote` (the JSON-format MCP result, src/mcp/limits.ts) quotes every prompt
// whole.
export function quoteHumanPrompts(texts: readonly string[], quote: HumanPromptQuote | null = DEFAULT_QUOTE): string[] {
  if (quote === null) return [...texts];
  const { omitted, kept } = selectPrompts(texts, quote);
  return omitted ? [omissionLine(omitted), ...kept] : kept;
}

// The wake stub's leading notice. Every quoted line is prefixed `> ` (prompts
// separated by a bare `>` line), so no quoted text can forge the stub's
// `\n[[cc:wake-body]]\n` separator.
export function humanPromptsNote(texts: readonly string[]): string {
  const { omitted, kept } = selectPrompts(texts);
  const quoted = kept.map(t => t.split('\n').map(line => `> ${line}`).join('\n')).join('\n>\n');
  return [HUMAN_NOTICE, ...(omitted ? [omissionLine(omitted)] : []), quoted].join('\n');
}
