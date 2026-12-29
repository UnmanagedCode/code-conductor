// Shared (server + client) marker format for the texts cc wakes a conductor
// with: the idle-wake stubs, the report of a background run_code program, and a
// session's own message (notify_conductor). All open with WAKE_CALLBACK_MARKER, so every reader that
// asks only "did cc inject this" (shared/promptOrigin.ts) needs one check.
//
// When a worker finishes a turn while its conductor is idle, the
// orchestrator folds the worker's recent-message content (the SAME payload a
// default get_recent_messages call returns) directly into the injected wake
// prompt so the conductor doesn't need a follow-up MCP round-trip. The stub is
// tagged with an in-band marker so the conductor's UI can render it as a special
// collapsible bubble — summary always visible, folded payload collapsed. Being
// in-band (like the <transcribed> / soft-interrupt markers) means it survives
// resume/replay: the persisted user turn re-emits the same text.
//
// Imported by src/idleSubscriptions.ts (build) and
// web/src/conversation/model.ts (parse), mirroring shared/userQuestionAnswers.ts's cross-boundary sharing.

export const WAKE_CALLBACK_MARKER: string = '[[cc:wake-callback]]';
// Directly after WAKE_CALLBACK_MARKER on a session's own message, and on nothing else.
export const WAKE_MESSAGE_TAG: string = '[[cc:wake-message]]';
// Separates the always-visible summary line from the collapsible folded payload.
export const WAKE_BODY_SEP: string = '\n[[cc:wake-body]]\n';

// Build the folded wake stub sent to (and rendered for) the conductor. The
// summary names the worker + says what happened and that the recent output is
// already inline; the body is the flattened get_recent_messages payload. An
// optional `note` (server-side wording, e.g. a declined renewal request) is
// prefixed into the summary, so it lands in the always-visible line rather than
// the collapsed body. An optional `jobsNote` (the worker's still-running
// background jobs) is appended to the summary on its own lines, for the same
// reason. An optional `outsideNote` (the user or a plugin prompted the worker —
// src/promptAuthor.ts outsidePromptsNote) opens the summary on its own lines,
// ahead of everything else; without one the stub is unchanged.
export function buildWakeStub({ targetSessionId, payloadText, note = null, jobsNote = null, outsideNote = null }: {
  targetSessionId: string;
  payloadText: string;
  note?: string | null;
  jobsNote?: string | null;
  outsideNote?: string | null;
}): string {
  const summary =
    (outsideNote ? `${outsideNote}\n` : '') +
    (note ? `${note} ` : '') +
    `Worker \`${targetSessionId}\` finished its turn. ` +
    `Its recent output is folded in below (equivalent to a default ` +
    `\`mcp__code-conductor__get_recent_messages({sessionId:"${targetSessionId}"})\` call), ` +
    `so you do NOT need to call get_recent_messages again — read it and decide the next step.` +
    (jobsNote ? `\n${jobsNote}` : '');
  return `${WAKE_CALLBACK_MARKER}${summary}${WAKE_BODY_SEP}${payloadText}`;
}

// Wrap a body-less wake stub — the heartbeat pointer, the live mid-turn steering
// pointer, and the force-abort INTERRUPTED pointer — with the marker so the UI
// renders it as a wake bubble WITHOUT a collapsible body: no WAKE_BODY_SEP,
// nothing to fold. For the interrupted stub that is load-bearing rather than
// incidental: the separator's presence is this module's "finished result" signal,
// so folding partial aborted output would make it indistinguishable from a
// completion at a glance. parseWakeCallback
// degrades the separator-less result to { summary, body:'' }, which the client
// uses to pick a plain summary line over a <details>.
export function markPlainStub(summary: string): string {
  return `${WAKE_CALLBACK_MARKER}${summary}`;
}

// How a background run_code program ended, as its wake's summary says it.
export type RunOutcomeKind = 'finished' | 'failed' | 'timed-out' | 'cancelled' | 'stopped-by-user' | 'session-ended';

const RUN_ENDED: Record<RunOutcomeKind, string> = {
  finished: 'finished',
  failed: 'failed',
  'timed-out': 'hit its time limit and was stopped',
  cancelled: 'was cancelled',
  'stopped-by-user': 'was stopped by the user',
  'session-ended': "was cancelled because your session's process ended",
};

// Build the wake that reports a background run_code program to its caller. The
// body is always there: nothing else keeps the result, so no later call could
// fetch it. The summary must not say "did NOT finish", the heartbeat's phrase
// for a worker that is still running.
export function buildRunWake({ runId, title, outcome, payloadText }: {
  runId: string;
  title: string;
  outcome: RunOutcomeKind;
  payloadText: string;
}): string {
  const summary = `Background program \`${runId}\` ("${title}") ${RUN_ENDED[outcome]}. `
    + 'Its result and logs are folded in below, and are kept nowhere else.';
  return `${WAKE_CALLBACK_MARKER}${summary}${WAKE_BODY_SEP}${payloadText}`;
}

// Ends a session message's one-paragraph summary; everything after it is the
// message.
const MESSAGE_BREAK = '\n\n';

// Build the text that carries a session's own message (notify_conductor)
// to its conductor. The message is verbatim and last, and carries no
// WAKE_BODY_SEP: that separator means "finished result". `turnOver` is whether
// the sender was gone or not in a turn when this was sent. The summary promises
// no later wake: a killed or force-interrupted sender may owe none. It must stay
// one paragraph (parseWakeCallback splits at the first blank line) and must not
// use the phrases a conductor tells the other stubs by.
export function buildWakeMessage({ targetSessionId, message, turnOver }: {
  targetSessionId: string;
  message: string;
  turnOver: boolean;
}): string {
  const summary = `Worker \`${targetSessionId}\` sent you this message with notify_conductor. ` + (turnOver
    ? 'It is no longer in a turn.'
    : 'It is still working: this is not its turn end.');
  return `${WAKE_CALLBACK_MARKER}${WAKE_MESSAGE_TAG}${summary}${MESSAGE_BREAK}${message}`;
}

export interface ParsedWake {
  // `report`: cc's own report about a session or a background program. `message`: the session's words.
  kind: 'report' | 'message';
  summary: string;
  body: string;
}

// Parse a user-echo text when cc woke a conductor with it, else null. A text
// without its separator — a body-less stub, or a head cut inside the summary —
// degrades to summary-only.
export function parseWakeCallback(text: unknown): ParsedWake | null {
  if (typeof text !== 'string' || !text.startsWith(WAKE_CALLBACK_MARKER)) return null;
  const rest = text.slice(WAKE_CALLBACK_MARKER.length);
  // A message may itself contain WAKE_BODY_SEP, so that is never its split.
  return rest.startsWith(WAKE_MESSAGE_TAG)
    ? { kind: 'message', ...splitAt(rest.slice(WAKE_MESSAGE_TAG.length), MESSAGE_BREAK) }
    : { kind: 'report', ...splitAt(rest, WAKE_BODY_SEP) };
}

function splitAt(text: string, sep: string): { summary: string; body: string } {
  const idx = text.indexOf(sep);
  if (idx === -1) return { summary: text, body: '' };
  return { summary: text.slice(0, idx), body: text.slice(idx + sep.length) };
}
