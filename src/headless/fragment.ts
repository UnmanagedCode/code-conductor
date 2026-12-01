// The headless run's prompt texts. The first is prepended to the root conductor's first
// prompt and nowhere else: the role doc is shared by every conductor, section
// leads included, so the root's first turn is the only channel that reaches the
// root alone (docs/features/conduct.md → Headless mode). The structured-output texts
// follow the `--json-schema` contract (src/headless/structured.ts).

import type { JsonSchema } from './structured.ts';

export const HEADLESS_FRAGMENT = `[Headless run] No person is attached to this session, and none will read or answer anything before the run ends.
- Never ask: no AskUserQuestion, no closing question or offer. Where you would ask, choose what best serves the request, state the assumption in one line, and continue.
- Plans and questions from your workers and section leads are yours to decide; nothing escalates past you.
- The run ends once you and every session you own are idle, and your last message is its output: make it the outcome, what changed, and each assumption you made.`;

// The canned answer the runner sends when the root asks through AskUserQuestion.
export const HEADLESS_QUESTION_ANSWER = 'This is a headless session: no person is present and none will answer. Decide yourself — choose what best serves the original request, state the assumption in your final message, and continue.';

const schemaBlock = (schema: JsonSchema) => `JSON Schema:\n${JSON.stringify(schema, null, 2)}`;

// Appended to the root's first prompt, after the user's prompt, when --json-schema is given.
export function structuredOutputFragment(schema: JsonSchema): string {
  return `[Structured output] The caller parses this run's output as JSON. This replaces the output instruction above: when the run is done, your last message must be exactly one JSON value matching the JSON Schema below — nothing before or after it, or the value alone in one \`\`\`json fenced block. Only that last message is checked; end turns while you wait on your workers as usual. A last message that does not match is sent back to you with the errors.\n${schemaBlock(schema)}`;
}

// The re-prompt after a mismatch; `errors` already capped (capSchemaErrors). It
// repeats the schema: a compaction or renewal may have dropped the first prompt.
export function schemaRetryPrompt(errors: readonly string[], retry: number, retries: number, schema: JsonSchema): string {
  return `[Structured output] Your last message does not match the run's JSON Schema (retry ${retry} of ${retries}):\n${errors.map((e) => `- ${e}`).join('\n')}\nReply with only the corrected JSON value — nothing before or after it, or the value alone in one \`\`\`json fenced block.\n${schemaBlock(schema)}`;
}
