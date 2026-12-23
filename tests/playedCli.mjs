// The test playing the CLI behind a ControllableLauncher child: what it reads
// from cc and what it writes back.
//
// This module is NOT named `*.test.mjs`, so run.mjs's discover() ignores it.
import readline from 'node:readline';

// Reads what cc writes to the child, and acks every control request.
export function listen(child) {
  child.sent = [];
  readline.createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    child.sent.push(msg);
    if (msg.type === 'control_request') {
      say(child, { type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: null } });
    }
  });
}

export function say(child, ev) {
  if (!child._exited) child.stdout.write(`${JSON.stringify(ev)}\n`);
}

export const textOf = (msg) => (msg.type === 'user' ? msg.message.content.map((c) => c.text ?? '').join(' ') : '');

export const endTurn = (inst) => say(inst.proc, {
  type: 'result', subtype: 'success', stop_reason: 'end_turn', is_error: false, duration_ms: 1, total_cost_usd: 0.0001,
});
