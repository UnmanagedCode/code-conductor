// Prompt authorship: whether a prompt into a CONDUCTED worker came from the human
// (the web UI) or the conductor (an MCP send), and, on every session, whether a
// plugin wrote it. Recorded in-band so it persists in the session's own CLI jsonl
// — and the quoting that reports to a worker's conductor the prompts it did not
// send (the wake notice, send-time `humanPrompts` / `pluginPrompts`).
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
// Beside anyone else's part a page's counts as the human's, so that a conductor is
// told of it.
export function combineAuthors(authors: ReadonlyArray<PromptAuthor | undefined>): PromptAuthor | undefined {
  if (authors.includes('human')) return 'human';
  const ids = authors.map(pluginAuthor);
  const page = authors.some(isPluginPageAuthor);
  if (!ids.length || ids.includes(null)) return page ? 'human' : authors.includes('conductor') ? 'conductor' : undefined;
  const all = [...new Set(ids.flatMap(id => id!.split(',')))].join(',');
  return page ? `plugin-page:${all}` : `plugin:${all}`;
}

// A prompt into a worker that its conductor did not send: the user's (`plugin`
// null), or a plugin's (its author's id part).
export interface OutsidePrompt { text: string; plugin: string | null }

// Per quoted prompt, in code points; and how many of the most recent of each
// kind are quoted.
export const HUMAN_PROMPT_QUOTE_MAX_CHARS = 500;
export const HUMAN_PROMPT_QUOTE_MAX_COUNT = 3;

const HUMAN_NOTICE = 'The user prompted this worker directly since your last wake — not your brief. '
  + 'Treat their words as the user\'s instruction to it; don\'t re-steer over them without checking '
  + 'with the user. Their message(s), oldest first:';
const PLUGIN_NOTICE = 'A plugin messaged this worker since your last wake, outside your own sends. '
  + 'If it carries the user\'s review or decision, treat that as the user\'s instruction: don\'t '
  + 're-steer over it without checking with the user. Message(s), oldest first:';

// The quote cut: per prompt in code points, and how many of the most recent.
export interface HumanPromptQuote { maxChars: number; maxCount: number }
const DEFAULT_QUOTE: HumanPromptQuote = { maxChars: HUMAN_PROMPT_QUOTE_MAX_CHARS, maxCount: HUMAN_PROMPT_QUOTE_MAX_COUNT };

function cutPrompt(text: string, maxChars: number): string {
  const cps = Array.from(text);
  if (cps.length <= maxChars) return text;
  return `${cps.slice(0, maxChars).join('')}… `
    + `[+${cps.length - maxChars} chars — get_transcript has it in full]`;
}

// One kind's prompts, cut, and the line that says older ones were dropped. A null
// `quote` keeps every prompt whole.
function selectPrompts(prompts: readonly OutsidePrompt[], who: 'user' | 'plugin', quote: HumanPromptQuote | null): { omission: string[]; kept: OutsidePrompt[] } {
  const own = prompts.filter(p => (p.plugin === null) === (who === 'user'));
  if (quote === null) return { omission: [], kept: own };
  const omitted = Math.max(0, own.length - quote.maxCount);
  return {
    omission: omitted ? [`(${omitted} earlier ${who} message(s) not shown — get_transcript has them)`] : [],
    kept: own.slice(-quote.maxCount).map(p => ({ ...p, text: cutPrompt(p.text, quote.maxChars) })),
  };
}

// The prompts as a conductor send's result carries them: `humanPrompts` the
// user's, `pluginPrompts` the plugins', each `<id>: <text>`; oldest first, each
// cut, led by an omission entry when older ones were dropped, and absent when
// there are none. The JSON-format result passes a null `quote`
// (src/mcp/limits.ts).
export interface OutsidePromptFields { humanPrompts?: string[]; pluginPrompts?: string[] }
export function outsidePromptFields(prompts: readonly OutsidePrompt[], quote: HumanPromptQuote | null = DEFAULT_QUOTE): OutsidePromptFields {
  const user = selectPrompts(prompts, 'user', quote);
  const plugin = selectPrompts(prompts, 'plugin', quote);
  return {
    ...(user.kept.length ? { humanPrompts: [...user.omission, ...user.kept.map(p => p.text)] } : {}),
    ...(plugin.kept.length ? { pluginPrompts: [...plugin.omission, ...plugin.kept.map(p => `${p.plugin}: ${p.text}`)] } : {}),
  };
}

// The wake stub's leading notice, the user's prompts first; null when there are
// none. Every quoted line is prefixed `> ` (the user's prompts separated by a
// bare `>` line, a plugin's each led by its name), so no quoted text can forge
// the stub's `\n[[cc:wake-body]]\n` separator or another sender's line.
export function outsidePromptsNote(prompts: readonly OutsidePrompt[]): string | null {
  const quoted = (p: OutsidePrompt) => p.text.split('\n').map(line => `> ${line}`).join('\n');
  const user = selectPrompts(prompts, 'user', DEFAULT_QUOTE);
  const plugin = selectPrompts(prompts, 'plugin', DEFAULT_QUOTE);
  const lines = [
    ...(user.kept.length ? [HUMAN_NOTICE, ...user.omission, user.kept.map(quoted).join('\n>\n')] : []),
    ...(plugin.kept.length ? [PLUGIN_NOTICE, ...plugin.omission, ...plugin.kept.map(p => `From ${p.plugin}:\n${quoted(p)}`)] : []),
  ];
  return lines.length ? lines.join('\n') : null;
}
