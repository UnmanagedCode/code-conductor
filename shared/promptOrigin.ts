// Who wrote a user turn, judged from the bytes the browser holds. A plugin's
// message says so in its recorded `author` (src/promptAuthor.ts), which decides
// before any text rule. No other echo is judged by its author: outside a
// conducted worker it has none, so the answer is the in-band shape of the text
// plus the parser's event flags — the same evidence src/awaitingUser.ts's
// classifyUserTurn reads, whose rules live here (isInjectedUserTurn).
//
// The two answer different questions, and part on a plugin page's message: it
// ends the user's turn to answer (not injected) and is still not the user's
// prompt (synthetic).
//
// promptOrigin → 'typed' | 'template' | 'synthetic':
//   typed     — reads as something a person (or a conductor's send_prompt, which
//               is byte-identical) wrote;
//   template  — a server-formatted wrapper around a decision or answer a person
//               (or conductor) made: a plan decision carrying feedback, an
//               unstamped question answer, a forward frame's instruction;
//   synthetic — the CLI, the server or a plugin wrote it, or it has nothing to show.
// isPinEligible turns that into "does the sticky prompt header pin it".
//
// Known limits: a composer prompt and a send_prompt brief are indistinguishable,
// so a brief into a non-worker session reads typed; a human prompt opening with
// a template lead reads as that template, and one whose FIRST TOKEN is a single
// `/word` (SLASH_COMMAND: a bare `/tmp`, or `/tmp is full`) reads as a slash
// command. A multi-segment path such as `/etc/hosts` is typed.
//
// DOM-free: src/awaitingUser.ts imports this module directly.

import { WAKE_CALLBACK_MARKER } from './wakeCallback.ts';
import { IDLE_NUDGE_MARKER } from './idleRenewNudge.ts';
import { parseRenewSeed } from './renewSeed.ts';
import { FORWARD_FRAME_HEADER, parseForwardFrame } from './forwardFrame.ts';
import { parsePlanDecision } from './planApproval.ts';
import { isQuestionAnswerShape } from './userQuestionAnswers.ts';
import {
  RENEW_REQUEST_LEAD, RESTART_NOTICE_TRUNK, UNCLEAN_STOP_NOTICE_TRUNK, RESTART_ABORTED_LEAD, REBASE_PROMPT_LEAD,
  AUTO_RESUME_TEXT, IDLE_PARKED_RESUME_TEXT, QUEUED_ONLY_RESUME_TEXT, QUEUED_SECTION_LEAD,
} from './injectedTurns.ts';

// The user_echo fields the classifiers read.
export interface PromptOriginEvent {
  author?: unknown;
  text?: unknown;
  cliInjected?: unknown;
  skillLoad?: unknown;
  compactSummary?: unknown;
  questionAnswer?: unknown;
  widgetReplies?: unknown;
  parentToolUseId?: unknown;
}

export type PromptOrigin = 'typed' | 'template' | 'synthetic';

const OVERAGE_BASES = [AUTO_RESUME_TEXT, IDLE_PARKED_RESUME_TEXT, QUEUED_ONLY_RESUME_TEXT];

// A slash command is a first token of `/` + a letter + word characters (`\w`,
// `:`, `-`), ended by whitespace or the end of the text. That is also true of a
// bare single-segment path like `/tmp`; the CLI's command-name wrapper is
// matched separately in promptOrigin.
const SLASH_COMMAND = /^\/[a-z][\w:-]*(\s|$)/i;

// The user pressed something in a chat widget: a message of theirs whatever its
// text reads like. The CLI takes such a line as prose, never as a command.
const fromWidget = (ev: PromptOriginEvent): boolean => Array.isArray(ev.widgetReplies) && ev.widgetReplies.length > 0;

const PLUGIN_BACKEND = 'plugin:';
const PLUGIN_PAGE = 'plugin-page:';

// The id part of a plugin author, either form (several ids joined by `,`), or
// null when no plugin wrote the prompt.
export function pluginAuthor(author: unknown): string | null {
  if (typeof author !== 'string') return null;
  if (author.startsWith(PLUGIN_BACKEND)) return author.slice(PLUGIN_BACKEND.length);
  if (author.startsWith(PLUGIN_PAGE)) return author.slice(PLUGIN_PAGE.length);
  return null;
}
export const isPluginPageAuthor = (author: unknown): boolean => typeof author === 'string' && author.startsWith(PLUGIN_PAGE);

// Whether a user turn leaves a question waiting for the user open. True for a
// plugin backend's message and the server- and CLI-authored turns listed in docs/architecture.md →
// "Ownership and awaitingUser".
export function isInjectedUserTurn(ev: PromptOriginEvent): boolean {
  if (ev.cliInjected === true) return true;
  if (pluginAuthor(ev.author) !== null) return !isPluginPageAuthor(ev.author);
  if (fromWidget(ev)) return false;
  const text = typeof ev.text === 'string' ? ev.text : '';
  if (text.startsWith(WAKE_CALLBACK_MARKER)) return true;
  if (text.startsWith(IDLE_NUDGE_MARKER)) return true;
  if (parseRenewSeed(text) !== null) return true;
  if (text.startsWith(RENEW_REQUEST_LEAD)) return true;
  if (text.startsWith(FORWARD_FRAME_HEADER)) return true;
  if (text.startsWith(RESTART_NOTICE_TRUNK)) return true;
  if (text.startsWith(UNCLEAN_STOP_NOTICE_TRUNK)) return true;
  if (text.startsWith(RESTART_ABORTED_LEAD)) return true;
  // An overage resume is injected only as a bare preamble; one carrying the
  // user's queued messages is how those messages reach the session.
  if (OVERAGE_BASES.some(b => text.startsWith(b)) && !text.includes(`\n\n${QUEUED_SECTION_LEAD} `)) {
    return true;
  }
  // Renew's `/clear`: the queued_command shape replays as the bare text, the
  // type:"user" shape as the CLI's command-name wrapper.
  if (text === '/clear' || text.startsWith('<command-name>/clear</command-name>')) return true;
  if (text.startsWith('/effort ') || text.startsWith('<command-name>/effort</command-name>')) return true;
  if (text.startsWith('<local-command-stdout>')) return true;
  return false;
}

export function promptOrigin(ev: PromptOriginEvent): PromptOrigin {
  // A server-stamped AskUserQuestion answer renders as its own bubble with no
  // user-text block, so there is no prompt text to pin.
  if (ev.parentToolUseId || ev.skillLoad || ev.compactSummary || ev.questionAnswer || ev.cliInjected === true) return 'synthetic';
  const text = typeof ev.text === 'string' ? ev.text : '';
  if (!text.trim() || pluginAuthor(ev.author) !== null) return 'synthetic';
  if (fromWidget(ev)) return 'typed';
  // Before the injected check: a frame carrying an instruction is a template
  // (the pin shows the instruction alone); a payload-only frame never pins.
  const forward = parseForwardFrame(text);
  if (forward) return forward.instruction.trim() ? 'template' : 'synthetic';
  if (isInjectedUserTurn(ev)) return 'synthetic';
  if (SLASH_COMMAND.test(text) || text.startsWith('<command-name>')) return 'synthetic';
  if (text.startsWith(REBASE_PROMPT_LEAD)) return 'synthetic';
  const plan = parsePlanDecision(text);
  if (plan) return plan.feedback ? 'template' : 'synthetic';
  if (isQuestionAnswerShape(text)) return 'template';
  return 'typed';
}

// Whether the sticky prompt header pins a prompt of this origin. `conducted` is
// the session role: a worker's conductor-authored templates count as its
// prompts; anywhere else they are a person's clicks, not prompts.
export function isPinEligible(origin: unknown, { conducted }: { conducted: boolean }): boolean {
  if (origin === 'typed') return true;
  if (origin === 'template') return !!conducted;
  return false;
}
