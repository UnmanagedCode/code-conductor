// The no-person policy: what cc does where a person would act on a session. One
// copy, used for the root of a headless run (src/headless/runner.ts) and of a
// replay that resumes it (src/headless/replayRoot.ts, src/headless/replay.ts),
// and for the agents of a background program (src/codeMode/runAgents.ts).

import { buildApprovePrompt } from '../../shared/planApproval.ts';
import { HEADLESS_QUESTION_ANSWER } from './fragment.ts';
import type { InstanceLike, InstanceSummary } from '../instanceTypes.ts';
import { errMsg } from '../../shared/basics.ts';

// How long a signal waits on the root's forced interrupt before the boot ends anyway.
export const INTERRUPT_WAIT_MS = 5_000;

/** Forces the root's interrupt and resolves once it settles or `waitMs` passes, whichever is first. Never rejects. */
export async function forceInterrupt(root: InstanceLike, waitMs: number = INTERRUPT_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    root.interrupt({ force: true }).catch(() => {}),
    new Promise<void>((res) => { timer = setTimeout(res, waitMs); }),
  ]);
  clearTimeout(timer);
}

type Ask = 'question' | 'plan';

// Answers one tool ask of `session` with no person present: a question gets
// HEADLESS_QUESTION_ANSWER, a plan is approved as the UI's Approve does (out of
// plan mode first). A failed send names itself through `onError`.
export function askAnswerer(session: InstanceLike, author: 'human' | 'conductor', onError: (message: string) => void): (ask: Ask) => void {
  const send = (text: string): Promise<void> => session.promptOrQueueSteer(text, [], { author })
    .catch((e: unknown) => { onError(`answering the session failed: ${errMsg(e)}`); });
  return (ask) => {
    if (ask === 'question') { void send(HEADLESS_QUESTION_ANSWER); return; }
    // The plan the auto-approve rule did not take (code mode, or out of plan
    // mode): approved as the UI's Approve does.
    void (async () => {
      try { if (session.mode === 'plan') await session.setMode('bypassPermissions'); }
      catch (e) { onError(`approving the session's plan failed: ${errMsg(e)}`); return; }
      await send(buildApprovePrompt(undefined));
    })();
  };
}

/**
 * The root's tool asks, each answered once. Feed it the root's status
 * summaries. One answerer per instance: `liveAsks` counts from zero per instance.
 */
export function rootAskAnswerer(root: InstanceLike, onError: (message: string) => void): (s: InstanceSummary) => void {
  const answer = askAnswerer(root, 'human', onError);
  let answeredAsks = 0;
  return (s) => {
    const asks = s.liveAsks ?? 0;
    if (s.awaitingUserSource !== 'tool' || asks <= answeredAsks) return;
    answeredAsks = asks;
    if (s.awaitingUser) answer(s.awaitingUser);
  };
}
