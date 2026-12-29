## System-prompt docs

Before editing or approving a change to a `CLAUDE.md`, a file it imports, a convention, a skill or a tool description, invoke `cc-workspace:system-prompt-docs`.

<!-- cc:skill Use when editing or approving a change to a `CLAUDE.md`, a file it imports, a convention, a skill or a tool description. -->

The text you are editing reaches the model in every session it applies to, so each sentence is a recurring cost.

- **Test every claim: would the agent act differently — or read a tool result differently — because it knows this?** If behavior is identical without the sentence, it's color, not instruction: cut it (e.g., implementation detail the agent never acts on).
- **Rationale only where it steers a judgment call.** Absolute rules get no *why*.
- **Each instruction once, in its single best home** — cross-reference rather than restate. Grep a new instruction's key phrase to find a second home.
- **Move, not add.** An edit that emphasizes X removes the sentence it supersedes.
- **Push what nothing volunteers.** Cut a fact some channel delivers unasked at point of use — a tool schema, an error or refusal, a pre-resolved field, a doc the reader is already opening. Keep one whose only channel is the reader thinking to ask, including a fact guarding an action they'd otherwise never attempt.

**Approving a change:** audit it sentence by sentence against these principles before you approve or merge it, and name violations in the rejection feedback rather than fixing them after landing.
