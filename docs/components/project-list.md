# Components: the project listing

What the project rows of `GET /api/projects` and MCP `list_projects` are made of: the git facts of each project, the cache in front of them, and the signal that a cc write changed one.

## `src/projectFacts.ts`

measures what one project's tree says about itself, for every listing.

- **One command per project.** `measureProjectFacts(p, {signal})` runs a single `exec` on the project's own System: `probeArgv(dir, worktrees)`, a POSIX `sh` script with the directory and each worktree's (parent path, base branch, branch) as positional arguments, so no path or branch name is ever script text. `local` and provider systems take the same path. It needs only `sh` and `git` on the target.
- **Records.** The script prints `stdout NUL status NUL stderr NUL` per question: `CONVENTIONS.md`'s first line, `rev-parse --git-dir`, and in a repository also the worktree list, whether HEAD resolves, the branch, its upstream, the upstream count and one count per worktree. `parseRecords` accepts only the exact number the answers imply.

| Situation | Facts |
|---|---|
| `rev-parse --git-dir` refused on ownership | `gitRefusal`; `isGitRepo` absent |
| `rev-parse --git-dir` failed otherwise, git is not installed, or the directory is gone | `isGitRepo: false` |
| HEAD does not resolve | `unbornHead: true` |
| Detached HEAD, no upstream | `mergeStatus` all null |
| One worktree's count failed | that worktree's `ahead` and `behind` null, the others measured |
| `CONVENTIONS.md` unreadable, a directory, or a symlink to nothing | `selection: {error}` alone |
| The project does not resolve, its transport died, the shell failed, the output was cut short or passed `GIT_OUTPUT_LIMIT_BYTES` | `systemUnreachable` with the reason; `isGitRepo` absent, never `false` |
| The deadline passed | `{missed: reason}` instead of facts: nothing was established |

- **Shared classification.** `noAnswerRefusal` and `ownershipRefusal` in `src/worktrees.ts` decide what a result means for `runGit` and for the probe alike.
- **The pool.** At most `PROBE_POOL_SIZE` probes run at once, over all projects, systems and callers, first come first served. A slot covers exactly one `exec` and is released however that ends; resolving the project, connecting its system and store reads happen before it is taken, so nothing holding a slot waits for another.
- **The deadline.** `PROBE_DEADLINE_MS` is the probe's `timeoutMs`, which kills the shell and the git under it on the target (only the shell, on a provider without `processGroupSignal`). A command that reports nothing at all gives its slot back after `EXEC_TIMEOUT_SLACK_MS` more. `measureWithinDeadline(p)` bounds the caller's whole wait, queueing and connecting included, by the same deadline, gives the probe up with it, and states a miss as `systemUnreachable`; MCP `list_projects` uses it.
- **Never rejects.** Whatever one project does becomes its own row.
- **`listedWorktrees(p, facts)`** reads the worktree registrations from the store at the time of the request and adds each one's measured divergence. A registration is hidden only when it was measured and git did not list it; one the facts do not know is listed with null `ahead` and `behind`. A registration is identified by name and creation time.

`_setProbeLimitsForTest({deadlineMs, slackMs})` shortens the deadline. Tests: `tests/project-facts.test.mjs`.

## `src/projectsCache.ts`

the last known facts of each project, for `GET /api/projects`: `readProjectFacts(p)` resolves to `{facts, notRefreshed}`. MCP `list_projects` does not use it.

| When a read arrives | Answer |
|---|---|
| Facts known, the last attempt ended less than `PRODUCTION_TTL_MS` ago | the known facts |
| Facts known, older | the known facts at once; one background measurement starts |
| Nothing known, or the project was invalidated | waits for a measurement that starts from there, `PROBE_DEADLINE_MS` at most |
| The last attempt missed its deadline, facts known | the known facts, `notRefreshed` set to the reason |
| The last attempt missed its deadline, nothing known | `systemUnreachable` with the reason, at once; a new attempt starts once the last is older than `PRODUCTION_TTL_MS` |

- **An established failure replaces the facts** (`systemUnreachable`, `gitRefusal`); a missed deadline never does. `notRefreshed` stays set until a measurement establishes an answer, an established failure included.
- **One entry per project name, holding its placement**: system, target and path. Read at another placement, the project is unknown; a measurement of the old one that is still running answers only the reads already waiting for it.
- **A listing begun before a registration change stays out of the cache.** `GET /api/projects` takes `factsAsOf()` before it reads the records and passes it to `readProjectFacts(p, asOf)`. When the project was re-registered since, that read is measured for itself: nothing is stored and no frame follows. The order in which the old and the new listing read their facts makes no difference.
- **`forget(name)`** is `invalidate` that also drops the facts, so a missed deadline cannot bring them back. `src/wsHub.ts` calls it instead for a project whose registration was written with a `location` or removed: the name may stand for another tree.
- **One attempt per entry.** Concurrent reads share it. It counts as missed once the deadline passes, but the measurement runs on (it may still be queued) and its result still lands.
- **`invalidate(name)`** aborts the running attempt, whose result never lands, and makes the next read wait. Reads already waiting go on to the next attempt within their own bound. The earlier facts are kept only for the missed-deadline answer, where they carry `notRefreshed`. `src/wsHub.ts` calls it for the projects a `projectsChanged` signal names, and nothing else does; an instance starting or ending invalidates nothing.
- **`onFactsOutdated(fn)`** fires when an attempt lands, or counts as missed, and an answer given while it ran no longer matches; `src/wsHub.ts` sends one `projects` frame. Every distinct answer is remembered, since clients reading at different moments can hold different ones. Reasons compare by presence, not wording.
- **It cannot loop.** A frame needs a visible change, and the read it causes falls within `PRODUCTION_TTL_MS` of the attempt's end, so it starts no measurement.

`createFactsCache({measure, ttlMs, boundMs, onOutdated})` is the cache itself, which tests drive with a held measurement and a mocked clock. `_resetForTest(ttlMs, measure)` replaces the server's; with a zero lifetime, its default and what `bootServer` sets, every read waits for a measurement to end, except that while one runs on past its deadline reads get the missed answer at once. Tests: `tests/projects-cache.test.mjs`, `tests/wshub-list-changed.test.mjs`.

## `src/projectsChanged.ts`

the signal that cc changed the project list. `markProjectsChanged(project?)` is called once a change has landed, naming the project whose measured facts no longer hold; `{reregistered: true}` adds that its registration was written or removed. `onProjectsChanged(fn)` hands every signal's names, and the re-registered ones among them, to `fn`. `src/wsHub.ts` subscribes: it forgets the re-registered projects and invalidates the other named ones, then sends one `projects` frame.

| Marked by | Names a project |
|---|---|
| `writeProjectRecord` (`src/projectRegistry.ts`) | only when the write carries a `location`, then as re-registered; a workspace is not a measured fact |
| `updateWorkspaces` (`src/projectRegistry.ts`) | no |
| `removeProjectStoreDir` (`src/projectLifecycle.ts`) | yes, as re-registered |
| the `CONVENTIONS.md` writer (`src/projectClaudeMd.ts`) | yes, unless its caller passes `announce: false` |
| `writeMeta`, `dropWorktreeStoreEntry` (`src/worktrees.ts`) | yes |
| `mergeWorktreeIntoParent` | yes, once the merge landed and the worktree was fast-forwarded, ahead of the post-merge hook |
| `syncWorktree` | yes, once the fast-forward or rebase landed |
| `removeWorktree` | yes, also when git reports the removal failed but no longer lists the worktree |
| `pullPastGeneratedConventions` (`src/conventionsCheckout.ts`: Plugin Library update, self-update) | yes, once, when HEAD, its upstream or the convention selection changed, a refused or interrupted pull included; writing the generated files back is no change of its own |
| `updateSystem` when the provider command changed, `addSystem` (`src/appSettings.ts`) | every project on that system |

- **Lost answers count as changes.** A merge, sync or worktree removal whose git command never answered (`isSystemRefusal`) may have landed, so it is marked.
- **No change, no signal.** A refusal, a no-op, and a git command that answered it moved nothing (a refused merge, a conflicting rebase that was rolled back) mark nothing. `removeSystem` needs no mark: it is refused while a project names the system.
- **`projectsOperation(fn)`** scopes an operation of several changes through `AsyncLocalStorage`: the outermost one signals once when it ends, on a return or a throw, with every name marked in it, if anything was marked. A nested one joins it. A write it starts must be awaited within it, since a detached write's mark is lost. `removeAllWorktreesForProject` and `repairWorktreesAfterProjectMove` run inside their callers' operations, and the `DELETE /api/projects/:name` cascade in `src/routes/projects.ts` is one of its own. `createProject`'s holds its signal until `git init` and the seed files are done.
- The boot seed `ensureSelfProjectWorkspace` runs unscoped before `listenWithRetry` (`server.ts`), so its signals reach no client.

Tests: `tests/projects-changed.test.mjs` (frames and the next read, per surface), `tests/projects-operation.test.mjs` (the scope rules and the names).
