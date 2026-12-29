// Renders a playbook definition as the conductor role-doc section for the
// PREFERRED playbook (Settings → Conventions → Conductor → Preferred playbook).
// Composed into the role prompt by src/conductorConventions.ts. It is generated
// so the graph never has a hand-maintained copy in prose.
//
// WHAT BELONGS HERE — only facts with NO CHANNEL THAT FIRES ON ITS OWN. A fact
// some refusal or pre-resolved field volunteers unasked stays in that payload.
//   • `tools` allow/deny → TOOL_DENIED_IN_STAGE ships it with legalMoves. OUT.
//   • `spawn_instance` `pin` → ARG_PIN_CONFLICT fires only after the conductor
//                        has chosen the argument, and "Model choice" has it
//                        choose `model` before any call. Only `spawn_instance`'s:
//                        it is the one tool the prompt steers, and no built-in
//                        pins another.                                    IN.
//   • `needs`          → NEEDS_UNSATISFIED names what to pass.           OUT.
//   • spawnability     → STAGE_NOT_SPAWNABLE, list_playbooks'
//                        `spawnableStages`, describe_playbook's `spawnable`. OUT.
//   • stage `description` → nothing volunteers it, and a brief is composed from
//                        it before any call; a bad brief yields a soft review,
//                        never a refusal.                                 IN.
//   • `workers: "many"`  → shapes a fan-out decision made before any call, and
//                        STAGE_AT_CAPACITY refuses only afterwards.       IN.
//   • transitions      → a shape error is expensive and non-local, unlike a
//                        refused call.                                    IN.
//
// Authored text is passed through VERBATIM — never truncated, reflowed or
// summarised: its one home is the definition.
//
// Do not merge with renderPlaybook (src/mcp/readRenderers.ts), which answers
// describe_playbook with the WHOLE graph: that would push every omission above
// into every conductor's prompt.

import { type Playbook, type Stage } from './playbooks.ts';

export function renderPlaybookConvention(pb: Playbook): string {
  // Deliberately NOT repeated here: the playbook's top-level description and a
  // pointer at describe_playbook. The available-playbooks listing sits directly
  // above this section in the same prompt and carries both — echoing them is the
  // duplication this whole surface exists to kill.
  const lines: string[] = [`## Preferred playbook — \`${pb.id}\``, ''];

  for (const [name, stage] of Object.entries(pb.stages)) {
    const flags = stageFlags(stage);
    const head = `- **${name}**${flags ? ` (${flags})` : ''}`;
    lines.push(stage.description === undefined ? head : `${head} — ${stage.description}`);
  }

  if (pb.transitions.length > 0) {
    lines.push('');
    // `via` is derived the same way describe_playbook derives it: an edge with no
    // `on` is driven by send_prompt.
    lines.push(`Transitions: ${pb.transitions.map(t =>
      `\`${t.from} → ${t.to}\` on \`${t.on ?? 'send_prompt'}\``).join('; ')}.`);
    for (const t of pb.transitions) {
      if (t.description !== undefined) lines.push(`- \`${t.from} → ${t.to}\` — ${t.description}`);
    }
  }

  return lines.join('\n');
}

// `workers: "one"` is the default and the common case, so naming it would be
// noise in nearly every stage of every playbook. Pins are read from the exact
// `spawn_instance` entry: the validator refuses a `pin` on the "*" fallback, so
// this equals what resolvePolicy would enforce. JSON keeps `"plan"` distinct
// from `true`, as describe_playbook does.
function stageFlags(stage: Stage): string {
  const flags: string[] = [];
  if (stage.workers === 'many') flags.push('many workers');
  const policy = stage.tools['spawn_instance'];
  if (typeof policy === 'object') {
    flags.push(`pins ${Object.entries(policy.pin)
      .map(([arg, value]) => `${arg}=${JSON.stringify(value)}`).join(', ')}`);
  }
  return flags.join('; ');
}
