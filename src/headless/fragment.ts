// The headless run's prompt texts. The first is prepended to the root conductor's first
// prompt and nowhere else: the role doc is shared by every conductor, section
// leads included, so the root's first turn is the only channel that reaches the
// root alone (docs/features/conduct.md → Headless mode). The question answer and
// the structured-output texts (src/headless/structured.ts) also go to the agents of
// a background program (src/codeMode/runAgents.ts), so they name neither user.

import type { JsonSchema } from './structured.ts';

export const HEADLESS_FRAGMENT = `[Headless run] No person is attached to this session, and none will read or answer anything before the run ends.
- Never ask: no AskUserQuestion, no closing question or offer. Where you would ask, choose what best serves the request, state the assumption in one line, and continue.
- Plans and questions from your workers and section leads are yours to decide; nothing escalates past you.
- The run ends once you and every session you own are idle, and your last message is its output: make it the outcome, what changed, and each assumption you made.`;

// The canned answer sent when a session with no person behind it asks through AskUserQuestion.
export const HEADLESS_QUESTION_ANSWER = 'This is a headless session: no person is present and none will answer. Decide yourself — choose what best serves the original request, state the assumption in your final message, and continue.';

const schemaBlock = (schema: JsonSchema) => `JSON Schema:\n${JSON.stringify(schema, null, 2)}`;

// Appended to the first prompt, after the caller's own text, when a schema is given.
export function structuredOutputFragment(schema: JsonSchema): string {
  return `[Structured output] The caller parses your output as JSON. Your last message must be exactly one JSON value matching the JSON Schema below — nothing before or after it, or the value alone in one \`\`\`json fenced block. Only the message that stands when you and everything you started are idle is checked, so end turns while you wait as usual. A last message that does not match is sent back to you with the errors.\n${schemaBlock(schema)}`;
}

// The re-prompt after a mismatch; `errors` already capped (capSchemaErrors). It
// repeats the schema: a compaction or renewal may have dropped the first prompt.
export function schemaRetryPrompt(errors: readonly string[], retry: number, retries: number, schema: JsonSchema): string {
  return `[Structured output] Your last message does not match the JSON Schema (retry ${retry} of ${retries}):\n${errors.map((e) => `- ${e}`).join('\n')}\nReply with only the corrected JSON value — nothing before or after it, or the value alone in one \`\`\`json fenced block.\n${schemaBlock(schema)}`;
}
