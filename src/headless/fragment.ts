// The headless run's prompt texts. The first is prepended to the root conductor's first
// prompt and nowhere else: the role doc is shared by every conductor, section
// leads included, so the root's first turn is the only channel that reaches the
// root alone (docs/features/conduct.md → Headless mode). The question answer and
// the structured-output texts (src/headless/structured.ts) also go to the agents of
// a background program (src/codeMode/runAgents.ts), so they name neither user.

import { SUBMIT_OUTPUT_TOOL } from '../../shared/toolName.ts';

// Under a schema the run's output is the submission, so the last bullet drops what
// the last message would have to carry.
export function headlessFragment(withSchema: boolean): string {
  return `[Headless run] No person is attached to this session, and none will read or answer anything before the run ends.
- Never ask: no AskUserQuestion, no closing question or offer. Where you would ask, choose what best serves the request, state the assumption in one line, and continue.
- Plans and questions from your workers and section leads are yours to decide; nothing escalates past you.
- The run ends once you and every session you own are idle${withSchema ? '.' : ', and your last message is its output: make it the outcome, what changed, and each assumption you made.'}`;
}

// The canned answer sent when a session with no person behind it asks through AskUserQuestion.
export const HEADLESS_QUESTION_ANSWER = 'This is a headless session: no person is present and none will answer. Decide yourself — choose what best serves the original request, state the assumption in your final message, and continue.';

// Appended to the first prompt, after the caller's own text, when a schema is given.
export function structuredOutputFragment(): string {
  return `[Structured output] Submit your result with the \`${SUBMIT_OUTPUT_TOOL}\` tool before you finish. Submit again if the result changes: the last accepted call is used once you and everything you started are idle. Then end with one or two sentences of prose that tell a person how it went, without repeating the JSON.`;
}

// The re-prompt when nothing was accepted; `errors` already capped (capSchemaErrors).
export function schemaRetryPrompt(errors: readonly string[], retry: number, retries: number): string {
  return `[Structured output] No valid result was submitted (retry ${retry} of ${retries}):\n${errors.map((e) => `- ${e}`).join('\n')}\nCall \`${SUBMIT_OUTPUT_TOOL}\` with the result, then end with one or two sentences of prose.`;
}
