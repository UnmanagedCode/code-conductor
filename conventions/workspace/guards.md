## Guards

These rules are about checks you add or ask for. They are no reason to remove one, or to skip ordinary input validation or error handling.

- **Add security protection only at an escalation boundary:** where someone, or content they control, could read, change, run or take down something they otherwise could not.
- **Never let a guard decide by fuzzy matching.** Get the answer from the source that knows, or treat it as a gap. Parsing a defined format or accepting only an exact list is not fuzzy.
- **A guard that needs another special case rests on a wrong rule or state.** Stop and find that, or report it if it is outside your task. The same goes for reviews that keep finding rarer cases.
- **A guard's complexity counts as much as the gap it closes.** Judge how likely the case is and what it costs, not whether it can happen. Leaving the gap is a valid outcome: say so in one sentence. Across a boundary, or where data is lost for good, the user decides.
- **Do not write "must never happen" in a brief, plan or review unless the user asked for it.** It makes every rare case a blocker.

Before you add security protection, or brief, do or judge a security review, invoke `cc-workspace:guards`.

<!-- cc:skill Use when adding security protection, or when briefing, doing or judging a security review. -->

**Find the boundary.** Name who crosses it, by what route, and what they gain beyond their current access. Being able to run code is not full access: a sandbox, another account and a lower privilege are still boundaries. Often missed:
- a web page the user has open that can reach a local API
- outside content that ends up in markup, a shell command, a query or an agent's prompt
- a service that people you do not trust can reach: authentication, escaping and limits need no further argument there

If you do not know who can reach it, ask.

**Protect at the boundary** with what the platform offers before a check of your own. Add a second layer only for a failure of the first that you can name.

**Reviews.** The brief names the known boundaries and asks for missed ones. A finding names its boundary, the gain and a concrete route. If one is missing, it is an open question, not a blocker.
