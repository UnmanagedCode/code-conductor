// The one prompt-send path: the composer's Send, the plugin bridge's
// `sendPrompt` and a chat widget's `sendReply` all go through here, so a prompt a
// plugin delivers is steered and queued as typed text is; `plugin` says that it is
// the plugin's. Always acked: callers learn of a refusal.
import { send } from '@shared/ws';
import type { AckFrame } from '@shared/wsFrames';
import { notePristineSent } from '@/app/pristine';
import type { Instance } from '@/state/types';

export type PromptBody = {
  text: string;
  attachments?: { name: string; mediaType: string; dataBase64: string }[];
  /** The revision of the context chip this send consumes; only the composer's own Send names one. */
  chip?: number;
  /** The tool use id of the call whose chat widget sent this. */
  widgetReply?: string;
  /** The plugin whose page composed this (`ccBridge.sendPrompt`); absent for the user's own. */
  plugin?: string;
};

/** Whether the composer's Send is enabled for `inst`. */
export const promptSendable = (inst: Instance): boolean =>
  ['idle', 'turn'].includes(inst.status) && !inst.modelSwitch && !inst.rewriteBlocksPrompts && !inst.overageStoppedUnarmed;

/** Resolves on the server's ok ack; rejects on its refusal, a closed socket or no reply in time. */
export function sendPrompt(inst: Instance, body: PromptBody): Promise<AckFrame> {
  const payload: Record<string, unknown> = { id: inst.id, text: body.text };
  if (body.attachments?.length) payload.attachments = body.attachments;
  if (body.chip !== undefined) payload.chip = body.chip;
  if (body.widgetReply !== undefined) payload.widgetReply = body.widgetReply;
  if (body.plugin !== undefined) payload.plugin = body.plugin;
  notePristineSent(inst.id);
  return send('prompt', payload, { ack: true });
}
