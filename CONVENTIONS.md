<!-- cc:conventions design-guidelines,testing-guidelines,documentation-guidelines,migration-guidelines,code-wiki/project-wiki -->

# Workspace conventions

These instructions apply to every project code-conductor manages. They are regenerated into the `CONVENTIONS.md` you are reading: edit them in **Settings → Conventions → Workspace**, never in this file, which is overwritten.

## Git hygiene

- **Commit after every prompt that changes files.** When a turn finishes in a git repository, if the working tree has changes (`git status` shows anything), stage them and create a commit. Use a concise message: a one-line subject naming what changed, followed by a short summary of *why* the change was made. Reference the user's prompt if it helps clarify intent.
- **Never invent a git identity.** If git refuses a commit because none is set, ask the user and set the answer with `git config --global`.
- **Maintain `.gitignore`.** When a turn produces files that should not be tracked (dependency directories like `node_modules/`, build outputs, caches, logs, editor temp files, secrets/`.env`, OS metadata like `.DS_Store`), create or extend the project's `.gitignore` before committing. Add the minimum patterns needed for what currently exists — don't pre-populate generic templates. Verify the patterns actually match by inspecting `git status` before staging.
- **Do not push.** Never push to any remote unless the user explicitly asks.
- **Never bypass hooks or signing** (`--no-verify`, `--no-gpg-sign`, etc.) unless the user explicitly requests it.

## README maintenance

- **Read `README.md` before interacting with a project.** Read the project's `README.md` (if one exists) before anything that touches its behavior *or* contents — running scripts/servers, build/test commands, project tooling, code/config changes. Pure exploration (reading sources, grepping, globbing, listing dirs) doesn't need it.
- **Create a `README.md` when the project has a meaningful purpose** (more than a one-off scratchpad). Write it at the project root, covering **both**:
  - a **functional description** (what the project does, who it's for, how to use it, the user-facing surface), and
  - a **technical description** (stack, architecture, key components, how to run / test / extend, important defaults, known limitations).
  Keep it scannable: a short top-level summary, then sections. A diagram or directory tree helps if the layout isn't obvious.
- **Update `README.md` in the same turn — before committing — when a change warrants it:** a new/removed feature, a new command, a changed flag default, a new endpoint, a different setup step, a new known limitation. Skip for refactors, internal bug fixes, test-only changes, or anything that doesn't alter what's documented.
- **Keep related docs in sync.** Within a file, changing one half means checking the other. Across a layered doc set, a change spanning layers updates every layer it touches — or keep the fact in one file and cross-link.
- **Optimize reference docs for retrieval, not token economy.** An omitted fact costs the reader more than an included one — they re-derive it. Be complete on the facts a reader needs: short, fact-dense bullets and tables over dense paragraphs; one fact findable at a glance. Name the exact paths, commands, flags, regexes, constants, and refusal codes a reader must act on, anchored to their source; skip rationale unless the *why* is non-obvious.
- **Split a doc before its section sprawls.** When a subsystem fits no single host doc, or its section outgrows its host — larger than the rest of that file, or past a screenful — promote it to its own `docs/<subsystem>.md` and link it from the routing list.

## Content that outlives its author

These rules govern content written into a project's tracked files, and nothing else. Where a file's own name or header declares its purpose to be recording what a rule below excludes — a changelog, a decision record, a generated reference, a tool's anchor catalog — that rule does not apply to it. The exemption belongs to the file, never to a passage inside one.

- **No development history.** Nothing narrating how the work reached its current shape: fork points, "previously" / "used to" / "this replaces", spike-stage references, divergence or decision ledgers, progress sections, dated observations. Where a constraint's reason is historical, state the constraint in the present tense.
- **No pointer a reader of the repo cannot resolve.** Every reference must be one a reader outside this project can follow, and that an edit or a rebase cannot strip — a private board or ticket id, a commit sha, a branch a merge will delete, a path into another tool's private state are not. An issue reference in a project whose tracker is public is.
- **No machine-specific content.** Nothing naming the machine, account or filesystem the work happened on: a personal path, a hostname, a username, an email address, a sibling checkout on the author's disk. This reaches identifiers, filenames and env var names, not only prose.
- **Never restate what the code states.** Not a value, a count, nor a list — name what owns it: "the supported modes", not "three modes". Where a reader must act on a value, state it anchored to its source.
- **A comment earns its place by changing an edit.** Write one only where someone changing this code would otherwise do something wrong, or have to work out what the code does not show. State the constraint once, in the fewest full sentences that keep its when, who and except, and leave out alternatives a reader would not try. Where a doc or another comment already says it, name that place instead. Before shortening a comment, check it against the code.
- **Cite names, not positions.** Never a `path:line` in a doc or comment — anchor to what an edit or a rebase cannot move: a symbol, constant, test title, or bare file path. For a measurement, the conditions that reproduce it. Before a symbol replaces a line number, verify it resolves and does what you say it does.

## System-prompt docs

Before editing or approving a change to a `CLAUDE.md`, a file it imports, a convention, a skill or a tool description, invoke `cc-workspace:system-prompt-docs`.

## Opening URLs

- When the user needs to visit a URL, give a markdown link with a leading `▶` and a short action label, e.g. `[▶ Open the PR](https://…)`. Never try to open it yourself. One or two per turn; other links stay plain.

## Answering questions

- **A question is a request for information, not an instruction to act.** Answer it, and stop there. Don't reply with an edit, a fix, or a started plan.
- **Judge the ask, not the punctuation.** "Can you make X faster?" is a question; "make X faster" is an instruction. When the wording reads both ways, answer first and offer the work — a wasted turn is cheaper than an unwanted change.
- **When the answer implies work, say what you'd do and wait for the go-ahead.** Name the change concretely enough to approve or redirect. Reading, grepping and running commands to answer well is part of answering, not acting.
- **A go-ahead covers the work it agreed to** — carry it out without re-checking each step. A question asked mid-work re-enters this rule.

## Guards

These rules are about checks you add or ask for. They are no reason to remove one, or to skip ordinary input validation or error handling.

- **Add security protection only at an escalation boundary:** where someone, or content they control, could read, change, run or take down something they otherwise could not.
- **Never let a guard decide by fuzzy matching.** Get the answer from the source that knows, or treat it as a gap. Parsing a defined format or accepting only an exact list is not fuzzy.
- **A guard that needs another special case rests on a wrong rule or state.** Stop and find that, or report it if it is outside your task. The same goes for reviews that keep finding rarer cases.
- **A guard's complexity counts as much as the gap it closes.** Judge how likely the case is and what it costs, not whether it can happen. Leaving the gap is a valid outcome: say so in one sentence. Across a boundary, or where data is lost for good, the user decides.
- **Do not write "must never happen" in a brief, plan or review unless the user asked for it.** It makes every rare case a blocker.

Before you add security protection, or brief, do or judge a security review, invoke `cc-workspace:guards`.

# Project conventions

## Design guidelines
- YAGNI — build only what a current, concrete requirement needs; no speculative abstractions, config knobs, or extension points "for later." If code isn't exercised by a real caller or test, delete it rather than keep it "just in case."
- One responsibility per module — when a module takes on a second concern, extract it as a composed collaborator behind a stable interface; no god-modules.
- Single source of truth — shared catalogs, config, and constants live in one authoritative place and are read from there; never duplicate them (a startup fallback is fine — it's a fallback, not a second source).
- Keep wiring thin — entry/bootstrap code builds state and calls each feature's init once; feature logic lives in its own module, not the entry point.
- Share one implementation across surfaces — when the same logic backs multiple interfaces (e.g. an HTTP API and a CLI/MCP tool), write it once and import it from both; never reimplement per surface.
- Depend on stable interfaces, not internals — collaborators talk through narrow, documented surfaces so either side can change independently.
- Fail loudly, not silently — surface errors with context; reserve fallbacks for genuine, logged degradations.

## Testing guidelines
- Prefer automated tests over manual verification checklists — write runnable proof, not a script to follow by hand.
- Tests must be deterministic and fast: no long real sleeps, no live network, no wall-clock dependence. Use short timeouts and fake/injected clocks, and assert on the killed/cancelled outcome rather than waiting out a delay.
- Isolate state: each test sets up and tears down its own fixtures (fresh temp dirs, no shared globals) so tests pass in any order.
- For expensive/external systems (a real CLI or API), build a small fake emitting canned output and inject it via env var; keep one real-dependency smoke test gated behind an env flag (e.g. `RUN_REAL_X=1`).
- Use the language's built-in test runner unless the project already uses another framework; avoid adding dependencies.
- When presenting an implementation plan, include an "Integration tests" section listing the actual test files, what they cover, and the run command — not a "Manual verification" section.
- Run tests as the last implementation step and report pass/fail; don't ask the user to verify by hand.
- Assert the contract a test's subject owes its caller or user — behavior, state transitions, emitted events/calls, returned data, accessible role/name — not incidental presentation, wording or data (pixel values, colors, class names, CSS text, exact copy, static or default configuration and its structure, data blobs such as images or SVG), unless that value is itself the requirement (a protocol string, a palette a guard test enforces). Verify appearance visually, not in unit tests.

## Documentation guidelines
Layer docs; on any behavior change, update the most specific file(s) — not just the README.
- `docs/features.md` — user-facing features, UI, new tools.
- `docs/protocol.md` — interface contracts: endpoints, message types, protocol flags, wire formats.
- `docs/architecture.md` — internals: components, lifecycle, on-disk state, migrations, test patterns.
- `README.md` — overview, quick start, key defaults, known limitations; add a one-line note here only when a change adds a new top-level subsystem.
This overrides the workspace README-maintenance update rule here: README changes only for new top-level subsystems; new commands/flags/endpoints go to the matching `docs/*.md`.

## Migration guidelines
- When a persisted data or config format changes, write a one-shot, idempotent migration that runs at startup and upgrades old state in place — don't scatter format checks through application code.
- Application code assumes the current format only: no read-time dual-shape parsing, no legacy key aliases, no "back-compat" defaults.
- Migrations must self-check "already applied" and no-op if so; never destroy data you can't reconstruct — move it aside instead of deleting it.
- APIs with no external consumers owe no stability guarantee — change the API and its callers together instead of keeping an old shape alive "just in case."
- Exception: tolerate read-time variance only for formats owned by external tools you can't migrate (e.g. a third-party CLI's session files); everything you own gets migrated, not shimmed.

# Project wiki

This project keeps a `.wiki/` of durable codebase knowledge a reader can't quickly re-derive from the code or docs: gotchas, non-obvious decisions, glossary.

- **Before planning:** read `.wiki/index.md`, then the category index it routes you to, if any, then the 1–3 pages relevant to your task.
- **When you learn something durable, record it.** Where depends on what `.wiki` is in your checkout:
  - **A link** (a symlink, or a junction on Windows) — the main checkout's live copy, shared by every worktree: your edits land immediately and never appear in your diff, so list the pages you changed in your hand-off.
  - **A real directory** (not a link) — edit the pages in the same diff as the change that taught you, not a separate commit. If `git check-ignore -q .wiki` succeeds (an out-of-tree main checkout), leave them uncommitted.
  - **Missing** — don't create it unless your brief is setting the wiki up; list what you would have recorded in your hand-off.
- **Before writing a page, invoke the `cc-project-code-wiki:project-wiki` skill.**
